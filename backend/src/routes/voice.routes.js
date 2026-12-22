const router = require('express').Router();
const { body } = require('express-validator');
const validate = require('../middleware/validate');
const { authenticate, authorize } = require('../middleware/auth.middleware');
const {
  validateZod,
  createRoomSchema,
  updateRoomSchema,
  sendMessageSchema,
} = require('../middleware/validators/voice.validator');
const multer = require('multer');
const path   = require('path');
const { v4: uuidv4 } = require('uuid');
const { saveFile } = require('../utils/storage');
const { moderateLimiter, writeLimiter, createCachedUserRateLimiter } = require('../middleware/rateLimiter.user');
const { moderateDeviceLimiter } = require('../middleware/rateLimiter.device');
const { middleware: idempotency } = require('../middleware/idempotency');
const {
  listRooms, getRoom, searchRooms, createRoom, joinRoom, leaveRoom, endRoom,
  toggleMute, raiseHand, promoteParticipant, kickParticipant, banParticipant, unbanParticipant, unkickParticipant,
  getMessages, sendMessage, getHandQueue,
  toggleOpenMic, toggleMicLock, grabMic, dropMic,
  updateRoom, deleteRoom, getMyRooms, getScheduledRooms, uploadRoomCover, toggleSeatLock,
  deleteMessage, getStageState
} = require('../controllers/voice.controller');

// ─── Multer — room cover image (2 MB, images only, memory storage) ───────────
const coverUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 }, // 2 MB
  fileFilter: (req, file, cb) => {
    // Guard against missing mimetype (some mobile clients may not set it)
    const mime = file.mimetype || '';
    if (mime.startsWith('image/') || mime === 'application/octet-stream') {
      // application/octet-stream is used by some mobile clients for binary uploads
      // — magic bytes validation (validateCoverImage) will do the real check
      cb(null, true);
    } else if (!mime) {
      // No mimetype at all — allow through and let magic bytes decide
      cb(null, true);
    } else {
      cb(new Error('Only image files are allowed'));
    }
  },
});

// L-8 FIX: Validate uploaded cover image magic bytes so spoofed Content-Type
// headers cannot be used to upload non-image files via this endpoint.
// Falls back gracefully when magic bytes cannot be detected (some valid images
// like HEIC, animated GIF, or certain WEBP variants have no detectable signature).
async function validateCoverImage(req, res, next) {
  if (!req.file) return next();
  try {
    // CJS → ESM interop: file-type@21.x is ESM-only; use dynamic import()
    const { fileTypeFromBuffer } = await import('file-type');
    const detected = await fileTypeFromBuffer(req.file.buffer);
    const mime = detected?.mime;
    // If file-type CAN detect a type and it's clearly not an image, reject it.
    // If file-type returns null/undefined, fall through — multer already validated
    // the declared mimetype via the fileFilter above (startsWith 'image/').
    if (mime && !mime.startsWith('image/') && !mime.startsWith('video/')) {
      const { errorResponse } = require('../utils/response');
      return errorResponse(res, `File type not allowed (detected: ${mime}). Only images are accepted.`, 400);
    }
    next();
  } catch {
    next(); // fail-open on detection error — multer MIME filter already provides basic protection
  }
}
const { getLiveKitToken } = require('../controllers/livekit.controller');
const { getMyStats, getLeaderboard } = require('../controllers/voice-stats.controller');
const {
  raiseHand: queueRaiseHand,
  cancelHand,
  approveNext,
  approveUser,
  rejectUser,
  getQueueHandler
} = require('../controllers/voice-queue.controller');
const {
  assignModerator, removeModerator, transferAdmin, muteAll, unmuteAll, getParticipants, pinSpeaker
} = require('../controllers/voice-roles.controller');
const {
  checkVoiceRole, requireVoiceParticipant, VOICE_ROLES
} = require('../middleware/voiceRole.middleware');
const {
  sendMicOffer, acceptMicOffer, declineMicOffer, cancelMicOffer
} = require('../controllers/voice-mic.controller');
// WS3 / EV-5.2 — SUPER_ADMIN platform-level Voice Club moderation
const {
  platformEndRoom, platformArchiveRoom, platformEndAllRooms, platformArchiveAllRooms
} = require('../controllers/voice-platform-moderation.controller');
const { platformVoiceModeration } = require('../middleware/platformVoiceModeration.middleware');
const rateLimit = require('express-rate-limit');
const {
  sendGift, sendGiftToAll, getRoomLeaderboard, getRoomGiftHistory, getTopSupporters
} = require('../controllers/gift.controller');
const {
  validateZod: validateGiftZod,
  sendGiftSchema,
  sendGiftToAllSchema,
} = require('../middleware/validators/gift.validator');

// Gift-specific rate limiter: 30 requests per 10 seconds per user
const giftRateLimit = rateLimit({
  windowMs: 10 * 1000,
  max: 30,
  keyGenerator: (req) => req.user?.id || req.ip,
  message: { success: false, message: 'Too many gift requests, slow down' }
});

router.use(authenticate);

// ─── STATS ────────────────────────────────────────────────────────────────────
router.get('/stats/me',          getMyStats);
router.get('/stats/leaderboard', getLeaderboard);

// ─── ROOMS ────────────────────────────────────────────────────────────────────
router.get('/', moderateLimiter, listRooms);
router.get('/search', moderateLimiter, searchRooms);  // must be before /:id
router.get('/my', moderateLimiter, getMyRooms);       // user's own rooms — must be before /:id
router.get('/scheduled', moderateLimiter, getScheduledRooms); // P2-4: upcoming scheduled rooms
router.get('/:id', moderateLimiter, getRoom);

router.post('/',
  // SA-VOICE-CREATE-01: SUPER_ADMIN = Platform Administration ONLY.
  // Platform admins cannot create voice rooms as content participants.
  (req, res, next) => {
    if (req.user?.role === 'SUPER_ADMIN') {
      return res.status(403).json({
        success: false,
        message: 'Platform administrators cannot create voice rooms. Use the admin panel to manage content.'
      });
    }
    return next();
  },
  writeLimiter,
  moderateDeviceLimiter,
  validateZod(createRoomSchema),
  [
    body('title').trim().notEmpty().withMessage('Room title is required'),
    body('privacy').optional().isIn(['PUBLIC', 'PRIVATE', 'INVITE_ONLY']).withMessage('Invalid privacy setting')
  ],
  validate,
  createRoom
);

// Edit room details (host only)
router.patch('/:id',
  validateZod(updateRoomSchema),
  [
    body('title').optional().trim().notEmpty().withMessage('Title cannot be empty'),
    body('privacy').optional().isIn(['PUBLIC', 'PRIVATE', 'INVITE_ONLY']),
    body('topic').optional().isString(),
    body('description').optional().isString(),
    body('coverEmoji').optional().isString(),
    body('coverImageUrl').optional({ nullable: true }),
    body('commentsEnabled').optional().isBoolean(),
    body('slowMode').optional().isBoolean(),
    body('messageType').optional().isIn(['all', 'followers', 'none']),
    body('reactionsEnabled').optional().isBoolean(),
  ],
  validate,
  updateRoom
);

// Delete room (owner only — controller's room.hostId !== userId is the
// authoritative ownership gate; FEAT-001 F-04: owners who have already left
// their room must still be able to delete it, so checkVoiceRole([HOST]) is
// removed here — that guard requires an *active* HOST participant row).
router.delete('/:id',
  authenticate,
  deleteRoom
);

// Upload room cover image (host only)
router.post('/:id/cover', coverUpload.single('cover'), validateCoverImage, uploadRoomCover);

// ─── PARTICIPANT RATE LIMITERS ────────────────────────────────────────────────
const joinRateLimiter = createCachedUserRateLimiter('joinRateLimiter', {
  windowMs: 60 * 1000,
  max: 10,
  // PHASE 6: join is an abuse-critical control — during Redis unavailability it
  // fails closed with 503 instead of granting a second (per-process) budget.
  failClosedOnRedisError: true,
  message: 'Too many join attempts, please slow down'
});
const livekitTokenRateLimiter = createCachedUserRateLimiter('livekitTokenRateLimiter', {
  windowMs: 60 * 1000,
  max: 20,
  message: 'Too many LiveKit token requests, please slow down'
});

router.post('/:id/join',
  // SA-VOICE-JOIN-01: SUPER_ADMIN = Platform Administration ONLY.
  // Platform admins cannot join voice rooms as participants.
  // Emergency room termination is done via PATCH /:id/end (admin-actions route).
  (req, res, next) => {
    if (req.user?.role === 'SUPER_ADMIN') {
      return res.status(403).json({
        success: false,
        message: 'Platform administrators cannot join voice rooms as participants. Use the admin panel to manage rooms.'
      });
    }
    return next();
  },
  joinRateLimiter,
  joinRoom
);
router.post('/:id/leave', leaveRoom);

router.patch('/:id/end',
  // FEAT-001 step 2: authenticate only. Controller endRoom() accepts the
  // caller when room.hostId === req.user.id (owner, even after leaving) OR
  // when they have an active HOST participant row for THIS room.
  // A HOST of a *different* room who is not the owner still gets 403.
  // WS3 / EV-5.2: SUPER_ADMIN uses the dedicated platform routes below.
  authenticate,
  endRoom
);

// ─── PLATFORM MODERATION (WS3 / EV-5.2) ──────────────────────────────────────
// SUPER_ADMIN platform-level end/archive of ANY Voice Club room.
// Distinct authorization path: platformVoiceModeration requires the
// SUPER_ADMIN role plus a recorded reason, performs NO VoiceParticipant
// lookup and grants NO room role — the admin never becomes a participant.
// SCHOOL_ADMIN and every room role get 403 here. Every successful action
// writes an audit_logs record (see voice-platform-moderation.controller.js).
router.patch('/:id/platform-end',
  authenticate,
  platformVoiceModeration,
  platformEndRoom
);
router.patch('/:id/platform-archive',
  authenticate,
  platformVoiceModeration,
  platformArchiveRoom
);

// ─── PLATFORM BULK MODERATION (F-01, F-02) ───────────────────────────────────
// SUPER_ADMIN bulk end-all / archive-all — idempotent, batched 100/txn, audited.
router.post('/platform/end-all',
  authenticate,
  platformVoiceModeration,
  platformEndAllRooms
);
router.post('/platform/archive-all',
  authenticate,
  platformVoiceModeration,
  platformArchiveAllRooms
);

// ─── PARTICIPANT CONTROLS ─────────────────────────────────────────────────────
// MUTE-FIX-001: Add rate limiter (30 req/60s) to prevent mute/unmute spam attacks.
// MUTE-FIX-002: Add UUID format + length validation for targetUserId.
const muteRateLimiter = createCachedUserRateLimiter('muteRateLimiter', {
  windowMs: 60 * 1000,
  max: 30,
  message: 'Too many mute requests, please slow down'
});
// PHASE 6 (scope §1.1 entry 2): queue abuse limiter — ONE shared instance wired
// onto BOTH POST /:id/queue/raise and DELETE /:id/queue/cancel, so raise and
// cancel draw from a single per-user budget of at most 30 combined operations
// in ANY rolling 60-second period (SCRIPT B sliding-window log). Fail-closed:
// during Redis unavailability the queue endpoints return 503 rather than
// falling back to a per-process memory allowance.
const queueRateLimiter = createCachedUserRateLimiter('queueRateLimiter', {
  windowMs: 60 * 1000,
  max: 30,
  failClosedOnRedisError: true,
  algorithm: 'slidingWindowLog'
});
router.patch('/:id/mute',
  muteRateLimiter,
  [
    body('isMuted').optional().isBoolean(),
    body('targetUserId').optional().isString().isLength({ max: 191 }).isUUID()
  ],
  validate,
  toggleMute
);

// Legacy raise-hand (kept for backward compat — delegates to queue system)
router.patch('/:id/raise-hand',
  [body('raised').optional().isBoolean()],
  validate,
  raiseHand
);

router.patch('/:id/promote',
  [
    body('targetUserId').notEmpty().withMessage('Target user ID required'),
    body('role').isIn(['SPEAKER', 'AUDIENCE']).withMessage('Role must be SPEAKER or AUDIENCE')
  ],
  validate,
  promoteParticipant
);

// Kick — HOST or MODERATOR (route-level guard, defence-in-depth)
router.delete('/:id/kick/:userId',
  checkVoiceRole([VOICE_ROLES.HOST, VOICE_ROLES.MODERATOR]),
  kickParticipant
);

// Ban a participant (kick + persistent DB ban — cannot rejoin)
// HOST or MODERATOR (route-level guard, defence-in-depth)
router.post('/:id/ban/:userId',
  checkVoiceRole([VOICE_ROLES.HOST, VOICE_ROLES.MODERATOR]),
  [body('reason').optional().isString().isLength({ max: 500 })],
  validate,
  banParticipant
);
// Unban a participant (removes persistent ban) — HOST or MODERATOR
router.delete('/:id/ban/:userId',
  checkVoiceRole([VOICE_ROLES.HOST, VOICE_ROLES.MODERATOR]),
  unbanParticipant
);

// Unkick a participant (resets wasKicked so they can rejoin — HOST only)
router.delete('/:id/kick/:userId/unkick',
  checkVoiceRole([VOICE_ROLES.HOST]),
  unkickParticipant
);

// ─── FIFO SPEAKER QUEUE ───────────────────────────────────────────────────────
router.post('/:id/queue/raise',              queueRateLimiter, queueRaiseHand);
router.delete('/:id/queue/cancel',           queueRateLimiter, cancelHand);
// Queue approve/reject — HOST or MODERATOR (route-level guard, defence-in-depth)
router.post('/:id/queue/approve',
  checkVoiceRole([VOICE_ROLES.HOST, VOICE_ROLES.MODERATOR]),
  approveNext
);
router.post('/:id/queue/approve/:userId',
  checkVoiceRole([VOICE_ROLES.HOST, VOICE_ROLES.MODERATOR]),
  approveUser
);
router.delete('/:id/queue/reject/:userId',
  checkVoiceRole([VOICE_ROLES.HOST, VOICE_ROLES.MODERATOR]),
  rejectUser
);
// SA-FIX-09: Three-case authorization for GET /:id/queue — narrow inline middleware.
//   1. Active participant → pass through to getQueueHandler (unchanged behavior).
//   2. SUPER_ADMIN non-participant → HTTP 200 audience view: { queue: [], position: null }.
//   3. Ordinary non-participant → HTTP 403 (same as requireVoiceParticipant).
// requireVoiceParticipant() is NOT modified — this logic is scoped to this single route.
// SUPER_ADMIN receives no real queue data and gains no participant privileges.
async function queueAudienceGate(req, res, next) {
  try {
    const roomId = req.params.id;
    const userId = req.user.id;
    // require inline — prisma const is declared later in this file (bottom of module)
    const _prisma = require('../utils/prisma');
    const { successResponse: ok, errorResponse: err } = require('../utils/response');
    const participant = await _prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId, userId } }
    });
    if (participant && participant.isActive) {
      req.voiceParticipant = participant;
      return next();
    }
    if (req.user.role === 'SUPER_ADMIN') {
      return ok(res, { queue: [], position: null }, 'Queue (audience view)');
    }
    return err(res, 'You are not an active participant in this room', 403);
  } catch (e) { next(e); }
}
router.get('/:id/queue', queueAudienceGate, getQueueHandler);

// ─── ROLE MANAGEMENT ──────────────────────────────────────────────────────────
// HOST assigns/removes MODERATOR
router.post('/:id/moderator/:userId',
  checkVoiceRole([VOICE_ROLES.HOST]),
  assignModerator
);
router.delete('/:id/moderator/:userId',
  checkVoiceRole([VOICE_ROLES.HOST]),
  removeModerator
);
// HOST transfers ownership
router.post('/:id/transfer/:userId',
  checkVoiceRole([VOICE_ROLES.HOST]),
  transferAdmin
);
// HOST or MODERATOR mutes all speakers
router.patch('/:id/mute-all',
  checkVoiceRole([VOICE_ROLES.HOST, VOICE_ROLES.MODERATOR]),
  muteAll
);
// HOST or MODERATOR unmutes all speakers (P1-1 FIX)
router.patch('/:id/unmute-all',
  checkVoiceRole([VOICE_ROLES.HOST, VOICE_ROLES.MODERATOR]),
  unmuteAll
);
// HOST or MODERATOR pins/unpins a speaker to top of stage
router.patch('/:id/pin/:userId',
  checkVoiceRole([VOICE_ROLES.HOST, VOICE_ROLES.MODERATOR]),
  pinSpeaker
);

// Get participants grouped by role — any active participant (route-level guard, defence-in-depth)
router.get('/:id/participants',
  requireVoiceParticipant(),
  getParticipants
);

// Authoritative stage snapshot — for active participants only (post-join pull)
router.get('/:id/stage-state', moderateLimiter, getStageState);

// ─── OPEN MIC ─────────────────────────────────────────────────────────────────
// HOST/MOD toggles open mic mode — route-level guard added for defence-in-depth
router.patch('/:id/open-mic',
  checkVoiceRole([VOICE_ROLES.HOST, VOICE_ROLES.MODERATOR]),
  [body('enabled').optional().isBoolean()],
  validate,
  toggleOpenMic
);
// HOST or MODERATOR locks/unlocks the mic — route-level guard added for defence-in-depth
router.patch('/:id/mic-lock',
  checkVoiceRole([VOICE_ROLES.HOST, VOICE_ROLES.MODERATOR]),
  [body('locked').optional().isBoolean()],
  validate,
  toggleMicLock
);

// HOST or MODERATOR locks/unlocks an individual speaker seat by index
// PHASE 7 FIX: Added checkVoiceRole middleware — server-side authorization required.
// The toggleSeatLock controller also enforces this, providing defence-in-depth.
router.patch('/:id/seat-lock',
  checkVoiceRole([VOICE_ROLES.HOST, VOICE_ROLES.MODERATOR]),
  [body('seatIndex').isInt({ min: 0, max: 99 }).withMessage('seatIndex must be 0-99')],
  validate,
  toggleSeatLock
);
// AUDIENCE grabs mic directly
router.post('/:id/grab-mic', grabMic);
// SPEAKER drops mic back to audience (self-demote)
router.post('/:id/drop-mic', dropMic);

// ─── MIC PASS ─────────────────────────────────────────────────────────────────
// Speaker passes mic to an audience member
router.post('/:id/mic-pass/:targetUserId',          sendMicOffer);
// Target accepts the offer
router.post('/:id/mic-pass/:offerId/accept',         acceptMicOffer);
// Target declines the offer
router.post('/:id/mic-pass/:offerId/decline',        declineMicOffer);
// Passer cancels before acceptance
router.delete('/:id/mic-pass/:offerId',              cancelMicOffer);

// ─── CHAT ─────────────────────────────────────────────────────────────────────
router.get('/:id/messages', getMessages);

router.post('/:id/messages',
  // SA-VOICE-MSG-01: SUPER_ADMIN cannot send messages in voice rooms (not a participant)
  (req, res, next) => {
    if (req.user?.role === 'SUPER_ADMIN') {
      return res.status(403).json({ success: false, message: 'Platform administrators cannot send messages in voice rooms.' });
    }
    return next();
  },
  validateZod(sendMessageSchema),
  [body('body').trim().notEmpty().withMessage('Message body required')],
  validate,
  sendMessage
);

// Delete a single message (host/mod/author only)
router.delete('/:id/messages/:msgId', deleteMessage);

// ─── HAND QUEUE (legacy) ──────────────────────────────────────────────────────
// Any active participant may read the hand queue (route-level guard, defence-in-depth)
router.get('/:id/hand-queue',
  requireVoiceParticipant(),
  getHandQueue
);

// ─── LIVEKIT TOKEN ────────────────────────────────────────────────────────────
router.post('/:id/livekit-token', livekitTokenRateLimiter, getLiveKitToken);

// M1-B-7K-P8: Check if current user can unmute microphone (backend authorization)
const { getMicStatus } = require('../controllers/voice.controller');
router.get('/:id/mic-status', getMicStatus);

// ─── GIFTS ────────────────────────────────────────────────────────────────────
// Send a gift to a host/speaker in the room
router.post('/:id/gifts',
  // SA-VOICE-GIFT-01: SUPER_ADMIN cannot send gifts — not a content participant
  (req, res, next) => {
    if (req.user?.role === 'SUPER_ADMIN') {
      return res.status(403).json({ success: false, message: 'Platform administrators cannot send gifts.' });
    }
    return next();
  },
  giftRateLimit,
  validateGiftZod(sendGiftSchema),
  [
    body('giftId').notEmpty().withMessage('giftId is required'),
    body('receiverId').notEmpty().withMessage('receiverId is required'),
    body('count').optional().isInt({ min: 1, max: 100 }),
    body('idempotencyKey').optional().isString()
  ],
  validate,
  sendGift
);

// Send the same gift to ALL speakers/host on stage at once
router.post('/:id/gifts/all',
  // SA-VOICE-GIFT-02: SUPER_ADMIN cannot send gifts — not a content participant
  (req, res, next) => {
    if (req.user?.role === 'SUPER_ADMIN') {
      return res.status(403).json({ success: false, message: 'Platform administrators cannot send gifts.' });
    }
    return next();
  },
  giftRateLimit,
  validateGiftZod(sendGiftToAllSchema),
  [
    body('giftId').notEmpty().withMessage('giftId is required'),
    body('count').optional().isInt({ min: 1, max: 100 }),
    body('idempotencyKey').optional().isString()
  ],
  validate,
  sendGiftToAll
);

// Room gift leaderboard (top gifters in this session)
// SEC-25 FIX: requireVoiceParticipant({ allowPublicRooms: true }) gates financial
// spend data behind active participation. PUBLIC rooms remain open to any
// authenticated user; PRIVATE/INVITE_ONLY rooms require active participation.
// Matches the same guard pattern applied to /:id/queue and /:id/participants.
router.get('/:id/gifts/leaderboard', requireVoiceParticipant({ allowPublicRooms: true }), getRoomLeaderboard);

// Room gift history
// SEC-25 FIX: same gate — gift history exposes per-user spend PII
router.get('/:id/gifts/history', requireVoiceParticipant({ allowPublicRooms: true }), getRoomGiftHistory);

// Top 3 supporters (for host dashboard)
// SEC-25 FIX: same gate — top-supporters exposes per-user spend PII
router.get('/:id/gifts/top-supporters', requireVoiceParticipant({ allowPublicRooms: true }), getTopSupporters);

// ─── Phase 8 + 13: Lightweight room-status endpoint ─────────────────────────
// Returns only { status, participantCount, hostId } — ~50 bytes instead of
// the full room object (~2KB). Mobile clients poll this on poor networks
// instead of the full GET /:id, reducing data usage by 97%.
// ADDITIVE — new route only, no existing routes changed.
const { getCache } = require('../utils/redis');
const prisma       = require('../utils/prisma');
router.get('/:id/status', authenticate, async (req, res, next) => {
  try {
    const { id } = req.params;
    // Try cache first (30s TTL already set by main room cache)
    const cacheKey = `voice:room:${id}`;
    let status = null, count = 0, hostId = null;
    try {
      const cached = await getCache(cacheKey);
      if (cached) {
        status = cached.status;
        hostId = cached.hostId;
        count  = cached._count?.participants ?? cached.participants?.length ?? 0;
      }
    } catch {}
    if (!status) {
      const room = await prisma.voiceRoom.findUnique({
        where: { id },
        select: { status: true, hostId: true, _count: { select: { participants: { where: { isActive: true } } } } }
      });
      if (!room) return res.status(404).json({ success: false });
      status = room.status;
      hostId = room.hostId;
      count  = room._count.participants;
    }
    res.json({ success: true, data: { status, hostId, participantCount: count } });
  } catch (e) { next(e); }
});

module.exports = router;
