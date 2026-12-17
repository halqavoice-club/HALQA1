// @ts-nocheck
const { v4: uuidv4 } = require('uuid');
const path    = require('path');
const prisma  = require('../utils/prisma');
const { setCache, getCache, deleteCache, isRedisReady } = require('../utils/redis');
const { saveFile, deleteFile } = require('../utils/storage');
// Shared cache helpers — also used by voice-room-sleep.worker.js (avoids circular dep)
const { invalidateRoomCache, getNextStageVersion, getCurrentStageVersion } = require('../utils/voiceRoomCache');

// ── Audit helper — fire-and-forget, never throws ──────────────────────────────
async function voiceAudit(actorId, action, entityId, meta = {}) {
  try {
    await prisma.auditLog.create({
      data: {
        id:       uuidv4(),
        userId:   actorId,
        action:   'UPDATE',
        entity:   'VoiceRoom',
        entityId,
        newValues: { action, ...meta },
      }
    });
  } catch { /* non-fatal */ }
}
const { successResponse, errorResponse, paginatedResponse, getPagination, buildPaginationMeta } = require('../utils/response');
const { getIo } = require('../sockets');
const { upsertDailyStats } = require('./voice-stats.controller');
const { clearQueue, enqueue, getQueue, isInQueue, dequeue } = require('../utils/voiceQueue');
const { autoPromoteNext } = require('../utils/autoPromote');
const { VOICE_ROLES, MODERATOR_ROLES } = require('../middleware/voiceRole.middleware');
const logger = require('../utils/logger');
const { broadcastLiveStart, broadcastLiveEnd, broadcastLiveUpdate } = require('../utils/feedLive');
const { queueBulkNotifications } = require('../services/queue.service');
const { scheduleRoomReminder, cancelRoomReminder } = require('../services/queue.service');
// PH17-001/002/003 FIX: SFU helpers for capability enforcement
const { sfuEvict, sfuRevokePublish, getLivekitRoomService } = require('../utils/livekitService');
const { getVoiceAudioPermission } = require('../utils/voiceAudioPermission');
// INV-001-7C: Shared lifecycle service — authoritative room termination contract
const { terminateVoiceRoom, runSfuCleanup } = require('../services/voiceRoomLifecycle.service');

//  STATUS CONSTANTS 
// Rooms are PERSISTENT  they never auto-delete when empty.
// Lifecycle:
//   createRoom()   SCHEDULED (if scheduledAt set) or IDLE (immediate)
//   joinRoom()     LIVE      (first participant joins)
//   leaveRoom()    IDLE      (last participant leaves  room stays alive)
//   endRoom()      ENDED     (explicit host/admin action only)
//
// State machine:
//   SCHEDULED (first join) LIVE (all leave) IDLE
//                                                       
//                                 (join)
//   Any state (endRoom) ENDED  (terminal, no re-entry)

const STATUS = {
  LIVE:      'LIVE',
  IDLE:      'IDLE',
  ENDED:     'ENDED',
  SCHEDULED: 'SCHEDULED',
};

// INV-001-7C: runSfuCleanup is now provided by voiceRoomLifecycle.service.js (imported above).
// The private implementation has been removed — both endRoom() and deleteRoom() use the service.

// --- CACHE HELPERS ------------------------------------------------------------
// Cache errors are non-fatal for read operations (we fall back to DB).
// Cache errors ARE logged so they are visible in monitoring.
// Write/delete errors are also non-fatal � a stale cache is preferable to
// a failed HTTP response, but the error is always logged.

const ROOM_CACHE_TTL = 60; // seconds (Phase 14: 60s - better for poor networks)

function roomCacheKey(roomId)  { return `voice:room:${roomId}`; }
// AUTH-R9-002: the exact room query used by getRoomWithParticipants, factored out
// so the primary attempt and the single retry provably execute an identical read.
async function fetchRoomWithParticipants(roomId) {
  return prisma.voiceRoom.findUnique({
    where: { id: roomId },
    include: {
      host: { select: { id: true, firstName: true, lastName: true, avatarUrl: true } },
      participants: {
        where: { isActive: true },
        include: {
          user: { select: { id: true, firstName: true, lastName: true, avatarUrl: true } }
        },
        orderBy: [{ role: 'asc' }, { joinedAt: 'asc' }]
      },
      _count: { select: { participants: { where: { isActive: true } } } }
    }
  });
}
// roomListCacheKey is defined below with full signature (BE-008)

async function getRoomWithParticipants(roomId, opts = {}) {
  // Try cache first — on Redis error, fall through to DB.
  // G4: pass { bypassCache: true } to skip the cache (used by the auto-join GET
  // so the participant-presence check always reads current DB state).
  if (!opts.bypassCache) {
    try {
      const cached = await getCache(roomCacheKey(roomId));
      if (cached) return cached;
    } catch (err) {
      logger.error(`[voice] Cache GET failed for room ${roomId}: ${err.message}`);
    }
  }

  // AUTH-R9-002: single guarded read with one retry and stale-cache fallback.
  // Root cause (rerun8/rerun9 evidence): this was the only unguarded Prisma call
  // on the GET /api/v1/voice/:id path — a transient pool hiccup surfaced as
  // HTTP 500 via the Prisma P-code mapping in errorHandler and failed the room
  // load in the audio E2E specs. Stale-cache fallback is the operative defense
  // (pool_timeout can reach 10 s per utils/prisma.js); the short delay only
  // covers independent transient errors.
  let room;
  try {
    room = await fetchRoomWithParticipants(roomId);
  } catch (firstErr) {
    logger.warn(
      `[voice] getRoomWithParticipants primary query failed for ${roomId}: ` +
      `${firstErr.message} — retrying`
    );
    try {
      await new Promise(resolve => setTimeout(resolve, 150));
      // RETRY-COPY: must stay identical to the primary query above.
      room = await fetchRoomWithParticipants(roomId);
    } catch (retryErr) {
      logger.warn(
        `[voice] getRoomWithParticipants retry failed for ${roomId}: ` +
        `${retryErr.message} — checking stale cache`
      );
      let stale;
      try { stale = await getCache(roomCacheKey(roomId)); } catch { /* fall through */ }
      if (stale) {
        logger.warn(`[voice] Serving stale cache for room ${roomId} after two DB failures`);
        return stale;
      }
      // No stale cache — re-throw the original error so errorHandler still maps
      // it to HTTP 500. Auth/privacy checks downstream never run in that case.
      throw firstErr;
    }
  }

  // Augment participants with seatNumber via raw SQL
  // (Prisma client may not be regenerated with the new column yet)
  if (room?.participants?.length > 0) {
    try {
      const rows = await prisma.$queryRaw`
        SELECT userId, seatNumber FROM voice_participants
        WHERE roomId = ${roomId} AND isActive = 1
      `;
      const seatMap = {};
      rows.forEach(r => { seatMap[r.userId] = r.seatNumber != null ? Number(r.seatNumber) : null; });
      room.participants.forEach(p => {
        p.seatNumber = seatMap[p.userId] ?? null;
      });
    } catch {
      // Non-fatal: seatNumber defaults to null if query fails
      room.participants.forEach(p => { p.seatNumber = p.seatNumber ?? null; });
    }
  }

  if (room) {
    try {
      await setCache(roomCacheKey(roomId), room, ROOM_CACHE_TTL);
    } catch (err) {
      logger.error(`[voice] Cache SET failed for room ${roomId}: ${err.message}`);
    }
  }
  return room;
}

// invalidateRoomCache is imported from ../utils/voiceRoomCache

async function safeDeleteCache(key) {
  try {
    await deleteCache(key);
  } catch (err) {
    logger.error(`[voice] Cache DEL failed for key "${key}": ${err.message}`);
  }
}

//  ACTIVE PARTICIPANT COUNT 
// Returns the number of currently active participants in a room.
async function countActive(roomId) {
  return prisma.voiceParticipant.count({ where: { roomId, isActive: true } });
}

//  AUTO-TRANSITION HELPER 
// Called after any join to transition IDLE/SCHEDULED ? LIVE.
// Rooms NEVER go back to IDLE � once LIVE, always LIVE until explicitly ended.
// ENDED rooms are never touched � that state is terminal.
async function syncRoomStatus(roomId, schoolId) {
  const room = await prisma.voiceRoom.findUnique({
    where: { id: roomId },
    select: { status: true }
  });
  if (!room || room.status === STATUS.ENDED || room.status === STATUS.LIVE) return;

  // Only transition IDLE/SCHEDULED ? LIVE when someone joins
  const active = await countActive(roomId);
  if (active > 0) {
    await prisma.voiceRoom.update({
      where: { id: roomId },
      data: {
        status:         STATUS.LIVE,
        startedAt:      room.status === STATUS.SCHEDULED ? new Date() : undefined,
        lastActivityAt: new Date(),
        updatedAt:      new Date()
      }
    });
    await invalidateRoomCache(roomId, schoolId);
    const io = getIo();
    if (io) io.to(`voice:${roomId}`).emit('voice:status_changed', { roomId, status: STATUS.LIVE });

    // Broadcast live card into the social feed (fire-and-forget)
    const liveRoom = await prisma.voiceRoom.findUnique({
      where: { id: roomId },
      select: { title: true, description: true, coverEmoji: true, coverImageUrl: true, hostId: true, privacy: true, schoolId: true }
    });
    if (liveRoom && liveRoom.privacy === 'PUBLIC') {
      broadcastLiveStart({
        refEntityType:    'voice_room',
        refEntityId:      roomId,
        authorId:         liveRoom.hostId,
        title:            liveRoom.title,
        description:      liveRoom.description,
        coverEmoji:       liveRoom.coverEmoji,
        coverImageUrl:    liveRoom.coverImageUrl,
        schoolId:         liveRoom.schoolId,
        participantCount: active,
      });

      // ── Notify followers that the host is now live (fire-and-forget) ────
      // Uses queueBulkNotifications so FCM delivery is handled by the worker,
      // not blocking this HTTP response path.
      _notifyFollowersVoiceLive(liveRoom, roomId).catch(err =>
        logger.warn(`[voice] follower notification failed for room ${roomId}: ${err.message}`)
      );
    }
  }
}

// --- LIST ROOMS ---------------------------------------------------------------
// BE-008: The room list is the most-hit endpoint (every user landing on the
// voice club lobby). Cache the full paginated response for 10 seconds per
// school+filter combination. Invalidated by createRoom / joinRoom / endRoom.
//
// Cache key: voice:rooms:{schoolId}:{status}:{privacy}:{page}:{limit}
// TTL: 10s — short enough that room status changes feel real-time.
const ROOM_LIST_CACHE_TTL = 10; // seconds

function roomListCacheKey(schoolId, status, privacy, page, limit) {
  return `voice:rooms:${schoolId || 'global'}:${status || 'active'}:${privacy || 'all'}:${page}:${limit}`;
}

async function listRooms(req, res, next) {
  try {
    const { status, privacy, limit = 50, page = 1 } = req.query;
    // Voice Club is a global Social feature — all rooms have schoolId = null
    // and are visible to every authenticated user. No school-based filtering.
    const schoolId = null;
    const { skip, ...pagination } = getPagination(page, limit);

    // BE-008: Try list cache first
    const listKey = roomListCacheKey(schoolId, status, privacy, pagination.page, pagination.limit);
    try {
      const cached = await getCache(listKey);
      if (cached) {
        return res.json(cached);
      }
    } catch { /* cache miss — fall through to DB */ }

    // All rooms are global (schoolId = null). Every authenticated user sees them all.
    // PRIVATE/INVITE_ONLY rooms are shown in the list; join is gated separately.
    // PERMANENT ROOMS: include IDLE (offline/sleeping) rooms — they can be rejoined.
    // ENDED and ARCHIVED (archivedAt != null) rooms are excluded from the lobby.
    const where = {
      deletedAt:  null,
      archivedAt: null,  // F-03: exclude archived rooms from lobby
      schoolId:   null,   // Voice Club rooms are always global
      status:     status  ? status  : { not: STATUS.ENDED },
      ...(privacy  && { privacy }),
    };

    const [rooms, total] = await Promise.all([
      prisma.voiceRoom.findMany({
        where,
        skip,
        take: pagination.limit,
        include: {
          host: { select: { id: true, firstName: true, lastName: true, avatarUrl: true } },
          participants: {
            where: { isActive: true },
            include: {
              user: { select: { id: true, firstName: true, lastName: true, avatarUrl: true } }
            },
            orderBy: [{ role: 'asc' }, { joinedAt: 'asc' }],
            take: 100  // raised from 20: audience members visible in lobby preview
          },
          _count: { select: { participants: { where: { isActive: true } } } }
        },
        orderBy: [{ status: 'asc' }, { lastActivityAt: 'desc' }, { createdAt: 'desc' }],
      }),
      prisma.voiceRoom.count({ where })
    ]);

    const response = {
      success: true,
      data: rooms,
      pagination: buildPaginationMeta(total, pagination.page, pagination.limit),
    };

    // BE-008: Store in cache (non-fatal if Redis is down)
    try { await setCache(listKey, response, ROOM_LIST_CACHE_TTL); } catch { /* non-fatal */ }

    return paginatedResponse(res, rooms, buildPaginationMeta(total, pagination.page, pagination.limit));
  } catch (error) { next(error); }
}

// --- GET SINGLE ROOM ----------------------------------------------------------
// SA-FIX-07: PRIVATE and INVITE_ONLY rooms require active participation.
// Removed SUPER_ADMIN bypass — platform admins have no implicit right to read
// private room participant lists. They must join the room like any other user.
// PUBLIC rooms remain readable by any authenticated user.
async function getRoom(req, res, next) {
  try {
    const { id } = req.params;
    // G4 FIX: ?fresh=1 bypasses the 60s Redis cache so the auto-join decision
    // in page.tsx reads the current participant list (not a stale snapshot).
    // Without this, a user who joined ≤60s ago may be absent from the cached
    // roster, causing the page to route through POST /join unnecessarily.
    const bypassCache = req.query.fresh === '1';
    const room = bypassCache
      ? await getRoomWithParticipants(id, { bypassCache: true })
      : await getRoomWithParticipants(id);
    if (!room) return errorResponse(res, 'Room not found', 404);

    // Privacy check for non-public rooms
    if (room.privacy === 'PRIVATE' || room.privacy === 'INVITE_ONLY') {
      const isHost = room.hostId === req.user.id;
      if (!isHost) {
        const participant = await prisma.voiceParticipant.findUnique({
          where: { roomId_userId: { roomId: id, userId: req.user.id } }
        });
        if (!participant || !participant.isActive) {
          return errorResponse(res, 'You do not have access to this room', 403);
        }
      }
    }

    return successResponse(res, room);
  } catch (error) { next(error); }
}

// --- SEARCH ROOMS -------------------------------------------------------------
// PERFORMANCE FIX (L1): Now uses MySQL FULLTEXT MATCH AGAINST via search utility.
async function searchRooms(req, res, next) {
  try {
    const { q, limit = 20 } = req.query;
    if (!q || q.trim().length < 2) return successResponse(res, []);

    const take = Math.min(parseInt(limit), 50);
    const { searchVoiceRooms } = require('../utils/search');
    const rooms = await searchVoiceRooms(prisma, q.trim(), take);

    return successResponse(res, rooms);
  } catch (error) { next(error); }
}

// --- CREATE ROOM --------------------------------------------------------------
async function createRoom(req, res, next) {
  try {
    const {
      title, description, privacy = 'PUBLIC', topic,
      coverEmoji = '🎙️', maxSpeakers = 12, scheduledAt
    } = req.body;
    const hostId  = req.user.id;
    // Voice Club is a global Social feature — rooms are NOT school-scoped.
    // schoolId is always null so rooms are visible to ALL users regardless of
    // school membership. Removing the school resolution that was incorrectly
    // tagging rooms to the creator's school and hiding them from other schools.
    const schoolId = null;

    // ── GLOBAL ONE-ROOM INVARIANT: FOR UPDATE + READ COMMITTED ────────────────
    // createRoom() previously bypassed the one-active-room invariant that
    // joinRoom() enforces. A host already active in Room A could call
    // POST /voice/rooms and become active in both Room A and Room B.
    //
    // Fix: apply exactly the same serialization primitive as joinRoom():
    //   1. READ COMMITTED isolation — each statement reads latest committed state.
    //   2. SELECT ... FOR UPDATE on the User row — InnoDB exclusive row lock.
    //      Serializes concurrent createRoom + joinRoom calls for the same user.
    //   3. Active-room conflict check after lock acquired.
    //   4. Room + HOST participant creation inside the same transaction if clean.
    //   5. Transaction commits, then row lock releases, then Socket.IO fires.
    //
    // No same-room reconnect exception here — createRoom always creates a NEW room,
    // so any existing active participant in any room is a conflict.

    const roomId = uuidv4();
    let conflictRoom = null; // set if 409 applies

    try {
      await prisma.$transaction(
        async (tx) => {
          // ── 1. Acquire InnoDB exclusive row lock on the User row ────────────
          // Serializes concurrent createRoom / joinRoom calls for the same user.
          // Under READ COMMITTED, a concurrent joinRoom's subsequent reads will
          // see our committed room+participant after we commit, and vice versa.
          await tx.$queryRaw`SELECT id FROM users WHERE id = ${hostId} FOR UPDATE`;

          // ── 2. Check for any existing active room (no same-room exception) ──
          // createRoom always creates a NEW room, so ANY active participant is a conflict.
          const otherActiveRooms = await tx.voiceParticipant.findMany({
            where: {
              userId:   hostId,
              isActive: true,
            },
            include: {
              room: {
                select: { id: true, title: true, coverEmoji: true, topic: true, status: true }
              }
            }
          });

          if (otherActiveRooms.length > 0) {
            conflictRoom = otherActiveRooms[0].room;
            const err = new Error('VOICE_ROOM_ALREADY_ACTIVE');
            err.statusCode = 409;
            throw err;
          }

          // ── 3. Create room + HOST participant atomically ────────────────────
          // Both writes are inside the same transaction under the User row lock,
          // so no second transaction can insert a conflicting participant between
          // the conflict check and the participant creation.
          await tx.voiceRoom.create({
            data: {
              id:          roomId,
              hostId,
              schoolId,
              title,
              description,
              privacy,
              topic,
              coverEmoji,
              maxSpeakers,
              status:         scheduledAt ? STATUS.SCHEDULED : STATUS.LIVE,
              scheduledAt:    scheduledAt ? new Date(scheduledAt) : null,
              lastActivityAt: new Date(),
            }
          });

          await tx.voiceParticipant.create({
            data: {
              id:       uuidv4(),
              roomId,
              userId:   hostId,
              role:     VOICE_ROLES.HOST,
              isMuted:  true,   // HOST starts muted in audience — takes Seat 1 when ready
              isActive: true,
              joinedAt: new Date(),
            }
          });
          // Transaction commits here — User row lock released on COMMIT
        },
        { isolationLevel: require('@prisma/client').Prisma.TransactionIsolationLevel.ReadCommitted }
      );
    } catch (txErr) {
      if (txErr.statusCode === 409 && txErr.message === 'VOICE_ROOM_ALREADY_ACTIVE') {
        return errorResponse(
          res,
          'You are already in an active Voice Club session. Leave that room before creating another.',
          409,
          {
            code:            'VOICE_ROOM_ALREADY_ACTIVE',
            activeRoomId:    conflictRoom.id,
            activeRoomTitle: conflictRoom.title,
            activeRoomEmoji: conflictRoom.coverEmoji ?? '🎙️',
            activeRoomTopic: conflictRoom.topic ?? null,
          }
        );
      }
      throw txErr;
    }

    // Only transition to LIVE immediately if this is not a future scheduled room.
    // A room with scheduledAt in the future should stay SCHEDULED until that time arrives.
    const isFutureScheduled = scheduledAt && new Date(scheduledAt) > new Date();
    if (!isFutureScheduled) {
      await syncRoomStatus(roomId, schoolId);
    }
    const updatedRoom = await getRoomWithParticipants(roomId);

    // Schedule push notification reminder if room is scheduled for the future
    if (scheduledAt) {
      scheduleRoomReminder({
        id:          roomId,
        title:       title,
        hostId,
        schoolId,
        scheduledAt
      }).catch(() => {}); // non-fatal
    }

    const io = getIo();
    if (io) {
      // F-004 FIX: socketsJoin the host into voice:{roomId} immediately after
      // createRoom commits. Without this, the host's socket is not in the room
      // channel and misses all room-wide events until the client emits
      // voice:join_room (which can be rate-limited or silently refused).
      // Same pattern as joinRoom's socketsJoin — awaited for Redis adapter safety.
      await io.in(`user:${hostId}`).socketsJoin(`voice:${roomId}`);

      // Broadcast to all lobby watchers (voice:lobby covers ALL users including
      // MEMBER users with no school). Also send to school room for school-scoped users.
      io.to('voice:lobby').emit('voice:room_created', updatedRoom);
      if (schoolId) {
        io.to(`school:${schoolId}`).emit('voice:room_created', updatedRoom);
      }
    }

    return successResponse(res, updatedRoom, 'Room created', 201);
  } catch (error) { next(error); }
}

// --- JOIN ROOM ----------------------------------------------------------------
async function joinRoom(req, res, next) {
  try {
    const { id: roomId } = req.params;
    const userId  = req.user.id;
    const schoolId = req.user.schoolId;

    const room = await prisma.voiceRoom.findUnique({ where: { id: roomId } });
    if (!room) return errorResponse(res, 'Room not found', 404);
    // PERMANENT ROOMS: deletedAt check first (returns 404), then archived check (returns 400).
    if (room.deletedAt) return errorResponse(res, 'Room not found', 404);
    // ENDED rooms and ARCHIVED rooms (archivedAt != null) cannot be joined.
    if (room.status === STATUS.ENDED) return errorResponse(res, 'This room has been archived and is no longer available', 400);
    if (room.archivedAt) return errorResponse(res, 'This room has been archived and is no longer accessible', 400);

    // --- Audience capacity enforcement (Requirement 17.1, 17.2) ---------------
    // Check whether the room has reached its tier capacity limit before allowing
    // a new participant to join. The host is exempt — they are always allowed in.
    if (room.hostId !== userId) {
      const ROOM_LEVEL_CAPACITY = { 1:500, 2:1000, 3:2000, 4:3500, 5:5000, 6:8000, 7:12000, 8:18000, 9:25000, 10:50000 };
      const maxCapacity = ROOM_LEVEL_CAPACITY[room.roomLevel ?? 1] ?? 500;
      const currentCount = await prisma.voiceParticipant.count({ where: { roomId, isActive: true } });
      if (currentCount >= maxCapacity) {
        return errorResponse(res, `Room is full (${maxCapacity} participants)`, 403);
      }
    }

    // Check privacy
    if ((room.privacy === 'PRIVATE' || room.privacy === 'INVITE_ONLY') && room.hostId !== userId) {
      // Check if they are already an ACTIVE member (invited/approved)
      const memberRecord = await prisma.voiceRoomMember.findUnique({
        where: { roomId_userId: { roomId, userId } },
        select: { status: true, isBanned: true }
      });
      if (!memberRecord || memberRecord.status !== 'ACTIVE') {
        const msg = room.privacy === 'PRIVATE'
          ? 'This is a private room'
          : 'This is an invite-only room — you need an invite to join';
        return errorResponse(res, msg, 403);
      }
    }

    // ── P0-1: Ban check moved inside the serializing transaction (PH24C-002).
    // The authoritative check is now step 2b inside the FOR UPDATE transaction,
    // which prevents the TOCTOU window where a concurrent ban could commit between
    // this pre-check and the transaction commit. The pre-check below is removed.
    // (Host is always exempt — checked implicitly: hostId never has a ban record.)

    // ── ONE-ROOM-AT-A-TIME ENFORCEMENT — InnoDB USER-ROW LOCK + READ COMMITTED ──
    // Product rule: a user can only ACTIVELY PARTICIPATE in one Voice Club room.
    //
    // ARCHITECTURE (replacing the previous GET_LOCK approach):
    //
    //   Previous: GET_LOCK advisory lock + REPEATABLE READ
    //   Problem:  GET_LOCK released before COMMIT; second transaction's
    //             REPEATABLE READ snapshot predates first commit → 3% violation
    //             rate confirmed under real MariaDB 10.4.32 concurrency.
    //
    //   Fix: SELECT ... FOR UPDATE on the User row + READ COMMITTED isolation.
    //
    //   READ COMMITTED: each statement reads the latest committed state.
    //   SELECT ... FOR UPDATE: InnoDB exclusive row lock on User row.
    //
    //   Serialization proof:
    //     Tx A: BEGIN(RC) → SFU(user) [lock granted] → findMany → INSERT → COMMIT
    //     Tx B: BEGIN(RC) → SFU(user) [BLOCKS until A commits] → findMany (reads
    //           A's committed participant) → conflict → 409
    //
    //   SFU(user) blocks Tx B until Tx A commits. Under READ COMMITTED, Tx B's
    //   findMany executes after A commits and reads A's committed participant.
    //   Both cannot commit. Invariant guaranteed at the DB level.
    //
    // Outcomes:
    //   - Different room      → 409 VOICE_ROOM_ALREADY_ACTIVE (Room A metadata)
    //   - Same room reconnect → allowed, participant upserted
    //   - New join            → participant created
    //   - Transaction throws  → rollback, no partial participant state

    // State captured inside the transaction, used for post-transaction work.
    let participant  = null;
    let conflictRoom = null; // set when 409 applies

    try {
      await prisma.$transaction(
        async (tx) => {
          // INV-001: Acquire room lock FIRST to serialize with endRoom().
          await tx.$queryRaw`SELECT id FROM voice_rooms WHERE id = ${roomId} FOR UPDATE`;
          const roomInTx = await tx.voiceRoom.findUnique({
            where: { id: roomId },
            select: { status: true, deletedAt: true, archivedAt: true }
          });
          if (!roomInTx || roomInTx.deletedAt || roomInTx.status === STATUS.ENDED || roomInTx.archivedAt) {
            const err = new Error('Room is no longer available');
            err.statusCode = 400;
            throw err;
          }

          // ── 1. Acquire InnoDB exclusive row lock on the User row ─────────────
          // This is the serialization primitive. Under READ COMMITTED, Tx B is
          // blocked here until Tx A commits. After unblocking, Tx B's subsequent
          // reads see Tx A's committed participant record.
          await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;

          // ── 1b. PH24C-002 FIX (hardened): Authoritative ban check with VRM row lock ──
          // Lock order: Users(FOR UPDATE) → VoiceRoomMember(FOR UPDATE) → VoiceParticipant(write)
          // This canonical ordering eliminates the circular-wait deadlock that would occur if
          // banParticipant() (VRM→VP) and joinRoom (VP→VRM) ran concurrently.
          //
          // The room.hostId bypass is REMOVED. After transferAdmin(), room.hostId may still
          // point to the original creator whose VoiceParticipant.role is no longer HOST —
          // they can be legitimately banned. Skipping the ban check for them would let a
          // banned user rejoin, violating invariant D (isBanned=true → isActive=false).
          // The ban check applies universally to every user, including the room creator.
          //
          // SELECT FOR UPDATE on the VRM row serializes against banParticipant():
          //   JOIN holds VRM lock → BAN blocks at VRM upsert → JOIN commits → BAN proceeds.
          // No circular wait: BAN (reordered to VRM→VP) and JOIN (VRM→VP) use the same order.
          {
            const banRecord = await tx.$queryRaw`
              SELECT id, isBanned FROM voice_room_members
              WHERE roomId = ${roomId} AND userId = ${userId}
              FOR UPDATE
            `;
            // banRecord is an array from $queryRaw; first row is the VRM entry if it exists
            const vrm = banRecord[0] ?? null;
            if (vrm?.isBanned) {
              const err = new Error('BANNED_FROM_ROOM');
              err.statusCode = 403;
              throw err;
            }
          }

          // ── 2. Check for other active rooms (different-room conflict) ────────
          // Under READ COMMITTED, this reads the latest committed state.
          // If Tx A already committed its participant (having held the row lock
          // above), this query will see it and return a conflict.
          const otherActiveRooms = await tx.voiceParticipant.findMany({
            where: {
              userId,
              isActive: true,
              roomId: { not: roomId },  // different room only — same room is reconnect
            },
            include: {
              room: {
                select: { id: true, title: true, coverEmoji: true, topic: true, status: true }
              }
            }
          });

          if (otherActiveRooms.length > 0) {
            conflictRoom = otherActiveRooms[0].room;
            const err = new Error('VOICE_ROOM_ALREADY_ACTIVE');
            err.statusCode = 409;
            throw err;
          }

          // ── 3. Upsert participant (reconnect or new join) ──────────────────
          const existing = await tx.voiceParticipant.findUnique({
            where: { roomId_userId: { roomId, userId } }
          });

          if (existing) {
            // PH24C-003 FIX: Check wasKicked before allowing same-room reconnect.
            // A user who was kicked (wasKicked=true) must not be able to silently
            // re-enter the room via the reconnect path.
            // NOTE: unbanParticipant does NOT reset wasKicked — it only clears
            // VoiceRoomMember.isBanned. A separate dedicated unkick endpoint is
            // required to reset wasKicked=false and permit rejoining.
            if (existing.wasKicked) {
              const err = new Error('KICKED_FROM_ROOM');
              err.statusCode = 403;
              throw err;
            }
            // Reconnect path — restore participant to active state.
            // CRITICAL FIX: preserve seatNumber and isMuted for on-stage roles.
            // The previous code unconditionally set isMuted=true and cleared
            // seatNumber=NULL, which dropped every returning SPEAKER/HOST/MOD
            // from the stage into the audience on navigate-back.
            // Now: on-stage participants (role != AUDIENCE AND seatNumber != null)
            // keep their seat and mute state. Audience participants get the
            // standard reset (muted, no seat).
            const wasOnStage = (
              existing.role === 'HOST' ||
              existing.role === 'MODERATOR' ||
              existing.role === 'SPEAKER'
            );

            // Read existing seatNumber (raw SQL, Prisma client may not have column)
            const [existingSeatRow] = await tx.$queryRaw`
              SELECT seatNumber FROM voice_participants
              WHERE roomId = ${roomId} AND userId = ${userId} LIMIT 1
            `;
            const hadSeat = existingSeatRow?.seatNumber != null;
            const isOnStage = wasOnStage && hadSeat;

            participant = await tx.voiceParticipant.update({
              where: { roomId_userId: { roomId, userId } },
              data: {
                isActive:     true,
                // Preserve joinedAt for stage reconnects so sort order is stable
                ...(isOnStage ? {} : { joinedAt: new Date() }),
                leftAt:       null,
                // Preserve isMuted for on-stage participants — their mute state
                // was set deliberately. Audience reconnects are always muted.
                isMuted:      isOnStage ? existing.isMuted : true,
                handRaised:   false,
                handRaisedAt: null,
              },
              include: {
                user: { select: { id: true, firstName: true, lastName: true, avatarUrl: true } }
              }
            });

            // Only clear seatNumber for AUDIENCE reconnects.
            // On-stage participants keep their seat — it is still reserved in DB.
            if (!isOnStage) {
              await tx.$executeRaw`
                UPDATE voice_participants SET seatNumber = NULL
                WHERE roomId = ${roomId} AND userId = ${userId}
              `;
            }
          } else {
            // New join — create participant
            const role = room.hostId === userId ? VOICE_ROLES.HOST : VOICE_ROLES.AUDIENCE;
            participant = await tx.voiceParticipant.create({
              data: {
                id:       uuidv4(),
                roomId,
                userId,
                role,
                isMuted:  true,
                isActive: true,
                joinedAt: new Date(),
              },
              include: {
                user: { select: { id: true, firstName: true, lastName: true, avatarUrl: true } }
              }
            });
          }

          // ── 4. Auto-create / restore permanent membership ──────────────────
          try {
            const existingMember = await tx.voiceRoomMember.findUnique({
              where: { roomId_userId: { roomId, userId } },
              select: { id: true, status: true, role: true }
            });
            if (!existingMember) {
              const memberCount = await tx.voiceRoomMember.count({ where: { roomId, status: 'ACTIVE' } });
              const caps = { 1:500,2:1000,3:2000,4:3500,5:5000,6:8000,7:12000,8:18000,9:25000,10:50000 };
              const maxMembers = caps[room.roomLevel ?? 1] ?? 500;
              if (memberCount < maxMembers) {
                const memberRole = room.hostId === userId ? 'OWNER' : 'MEMBER';
                await tx.voiceRoomMember.create({
                  data: {
                    id: require('crypto').randomUUID(),
                    roomId, userId,
                    role: memberRole,
                    status: 'ACTIVE',
                    memberLevel: 1,
                    lastActiveAt: new Date(),
                    isBanned: false,
                  }
                });
              }
            } else if (existingMember.status === 'REMOVED') {
              await tx.voiceRoomMember.update({
                where: { roomId_userId: { roomId, userId } },
                data: { status: 'ACTIVE', lastActiveAt: new Date() }
              });
            } else {
              await tx.voiceRoomMember.update({
                where: { roomId_userId: { roomId, userId } },
                data: { lastActiveAt: new Date() }
              });
            }
          } catch (memberErr) {
            // Non-fatal: membership creation failure must not abort the join
            logger.warn(`[voice] Auto-membership creation failed for ${userId} in ${roomId}: ${memberErr.message}`);
          }
          // Transaction commits here — User row lock released on COMMIT
        },
        { isolationLevel: require('@prisma/client').Prisma.TransactionIsolationLevel.ReadCommitted }
      );

    } catch (txErr) {
      // Handle typed errors thrown from inside the transaction
      // PH24C-002: ban check throws BANNED_FROM_ROOM (403) inside tx
      if (txErr.statusCode === 403 && txErr.message === 'BANNED_FROM_ROOM') {
        return errorResponse(res, 'You are banned from this room', 403);
      }
      // PH24C-003: kicked reconnect check throws KICKED_FROM_ROOM (403) inside tx
      if (txErr.statusCode === 403 && txErr.message === 'KICKED_FROM_ROOM') {
        return errorResponse(res, 'You were removed from this room and cannot rejoin', 403);
      }
      if (txErr.statusCode === 409 && txErr.message === 'VOICE_ROOM_ALREADY_ACTIVE') {
        return errorResponse(
          res,
          `You are already in an active Voice Club session. Leave that room before joining another.`,
          409,
          {
            code:            'VOICE_ROOM_ALREADY_ACTIVE',
            activeRoomId:    conflictRoom.id,
            activeRoomTitle: conflictRoom.title,
            activeRoomEmoji: conflictRoom.coverEmoji ?? '🎙️',
            activeRoomTopic: conflictRoom.topic ?? null,
          }
        );
      }
      // Unexpected error — let next() handle it
      throw txErr;
    }

    // ── POST-TRANSACTION: Room status, cache, and Socket.IO ───────────────────
    // These run OUTSIDE the transaction so they do not hold the InnoDB row lock.

    // BE-005: Previously this was 3 separate sequential calls.
    // syncRoomStatus() calls invalidateRoomCache internally, but ONLY when
    // transitioning IDLE/SCHEDULED→LIVE. F-001 FIX: always invalidate so that
    // already-LIVE rooms don't serve a 60s-stale cached roster to new joiners.
    await syncRoomStatus(roomId, schoolId);
    await invalidateRoomCache(roomId, schoolId);

    // Cancel any pending room-sleep job — someone joined during the grace period
    // and the room should stay LIVE. Fire-and-forget, non-fatal.
    const { cancelRoomSleep } = require('../services/queue.service');
    cancelRoomSleep(roomId).catch(() => {});

    const updatedRoom = await getRoomWithParticipants(roomId);

    // Update participant count on the feed live card
    const activeCount = updatedRoom?._count?.participants ?? 0;
    broadcastLiveUpdate('voice_room', roomId, activeCount);

    // RT-FIX-1 / F-003 FIX: Await socketsJoin BEFORE any emit so that the
    // joining user's socket is inside voice:{roomId} before member_joined,
    // user_joined, and stage_state are broadcast. With a Redis adapter,
    // socketsJoin is async; without await the emit can race ahead and the
    // joiner's own socket misses room-wide events fired in the same tick.
    const io = getIo();
    if (io) {
      await io.in(`user:${userId}`).socketsJoin(`voice:${roomId}`);
    }

    // FIX-MEMBER-JOIN: Emit voice:member_joined AFTER socketsJoin so the joining
    // user's socket is already in the room and receives their own member_joined event.
    // Previously this was emitted inside the auto-membership block BEFORE socketsJoin,
    // so User B never received their own voice:member_joined.
    try {
      const memberCountNow = await prisma.voiceRoomMember.count({ where: { roomId, status: 'ACTIVE' } });
      const io3 = getIo();
      if (io3) {
        io3.to(`voice:${roomId}`).emit('voice:member_joined', {
          roomId, userId,
          firstName: participant.user.firstName,
          lastName:  participant.user.lastName,
          avatarUrl: participant.user.avatarUrl,
          memberCount: memberCountNow,
          roomLevel: updatedRoom?.roomLevel ?? 1,
        });
      }
    } catch { /* non-fatal */ }

    // RT-FIX-2: Include seatNumber in the join broadcast. A user who reconnects
    // while still having a seat (or is auto-promoted between join and broadcast)
    // must appear on the correct seat immediately on all clients, without waiting
    // for a separate voice:role_changed or voice:mic_grabbed event.
    let joinSeatNumber = null;
    try {
      const seatRow = await prisma.$queryRaw`
        SELECT seatNumber FROM voice_participants
        WHERE roomId = ${roomId} AND userId = ${userId} LIMIT 1
      `;
      joinSeatNumber = seatRow?.[0]?.seatNumber != null ? Number(seatRow[0].seatNumber) : null;
    } catch { /* non-fatal — defaults to null (audience) */ }

    if (io) {
      io.to(`voice:${roomId}`).emit('voice:user_joined', {
        roomId,
        userId:           participant.userId,
        firstName:        participant.user.firstName,
        lastName:         participant.user.lastName,
        avatarUrl:        participant.user.avatarUrl,
        role:             participant.role,
        isMuted:          participant.isMuted ?? true,
        mutedByModerator: participant.mutedByModerator ?? false,
        handRaised:       participant.handRaised ?? false,
        isActive:         true,
        isPinned:         participant.isPinned ?? false,
        seatNumber:       joinSeatNumber,
        joinedAt:         participant.joinedAt?.toISOString?.() ?? new Date().toISOString(),
        // PHASE 6 / DEF-001: include room-wide mute policy so joining clients
        // know immediately whether allMuted is active without a separate fetch.
        allMuted:         Boolean(updatedRoom?.allMuted ?? false),
      });

      // FIX-JOIN-STAGE: Send the current authoritative room snapshot directly to
      // the joining user. Includes ALL active participants (audience + stage) so
      // the joiner immediately sees the full room — not just on-stage members.
      try {
        const stageRows = await prisma.$queryRaw`
          SELECT vp.userId, vp.role, vp.isMuted, vp.seatNumber, vp.isPinned,
                 vp.handRaised, vp.mutedByModerator, vp.joinedAt,
                 u.firstName, u.lastName, u.avatarUrl
          FROM voice_participants vp
          LEFT JOIN users u ON u.id = vp.userId
          WHERE vp.roomId = ${roomId} AND vp.isActive = 1
          ORDER BY vp.role ASC, vp.joinedAt ASC
        `;
        if (stageRows.length > 0) {
          const mappedStageRows = stageRows.map(r => ({
            userId:           r.userId,
            role:             r.role,
            isMuted:          Boolean(r.isMuted),
            seatNumber:       r.seatNumber != null ? Number(r.seatNumber) : null,
            isPinned:         Boolean(r.isPinned),
            handRaised:       Boolean(r.handRaised),
            mutedByModerator: Boolean(r.mutedByModerator),
            joinedAt:         r.joinedAt,
            firstName:        r.firstName ?? null,
            lastName:         r.lastName ?? null,
            avatarUrl:        r.avatarUrl ?? null,
          }));
          // Personal snapshot for the joining user.
          // STATEVERSION NOTE: Both the personal and room-wide snapshots share the same
          // joinStateVersion. A client with a higher version (from a concurrent mutation)
          // will treat this join snapshot as stale and fall back to the seat-only sweep.
          // This is intentional F-008-safe behavior — the client's existing state from the
          // concurrent mutation is more recent and must not be overwritten by this snapshot.
          const joinStateVersion = await getNextStageVersion(roomId).catch(() => 0);
          io.to(`user:${userId}`).emit('voice:stage_state', {
            roomId,
            stageParticipants: mappedStageRows,
            stageCount: stageRows.length,
            stateVersion: joinStateVersion,
          });
          // FIX-L004: Room-wide stage snapshot broadcast unconditional.
          // The guard that limited this to rooms below a participant threshold was
          // a premature optimisation — removed so all active clients always receive
          // the reconciling snapshot when a new participant joins.
          io.to(`voice:${roomId}`).emit('voice:stage_state', {
            roomId,
            stageParticipants: mappedStageRows,
            stageCount: stageRows.length,
            stateVersion: joinStateVersion,
          });
        }
      } catch { /* non-fatal */ }
    }

    // Phase 6: (Advisory lock removed — transaction commits above.)

    return successResponse(res, updatedRoom, 'Joined room');
  } catch (error) {
    next(error);
  }
}

// --- LEAVE ROOM ---------------------------------------------------------------
async function leaveRoom(req, res, next) {
  try {
    const { id: roomId } = req.params;
    const userId  = req.user.id;
    const schoolId = req.user.schoolId;

    const participant = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId, userId } }
    });

    if (!participant || !participant.isActive) {
      return successResponse(res, null, 'Already left');
    }

    await prisma.voiceParticipant.update({
      where: { roomId_userId: { roomId, userId } },
      data: {
        isActive:    false,
        leftAt:      new Date(),
        handRaised:  false,
        handRaisedAt: null,
        // Clear seatNumber atomically with isActive=false so that
        // seat-count queries never see a stale occupied seat after leave.
        seatNumber:  null,
      }
    });

    // Remove from FIFO queue if they were waiting to speak
    try {
      const { dequeue: dq } = require('../utils/voiceQueue');
      await dq(roomId, userId);
    } catch {}

    // FIX-L005: Wrap autoPromoteNext in try/catch so a promotion failure never
    // prevents voice:user_left from firing. The participant is already inactive
    // in the DB at this point — the leave is committed regardless.
    const wasOnStage = !participant.isMuted && (
      participant.role === VOICE_ROLES.SPEAKER ||
      participant.role === VOICE_ROLES.MODERATOR ||
      participant.role === VOICE_ROLES.HOST
    );
    if (wasOnStage) {
      const io = getIo();
      try { await autoPromoteNext(roomId, io); } catch (promoteErr) {
        logger.warn(`[voice] autoPromoteNext failed for ${userId} in ${roomId}: ${promoteErr.message}`);
      }
    }

    // VCLUB-LB-026 FIX: Evict user from LiveKit SFU on voluntary leave.
    // Without this, a user who leaves voluntarily keeps a valid SFU connection
    // for up to 1 h (token TTL), causing DB/SFU state divergence. Fire-and-forget
    // so the leave HTTP response is never delayed by an SFU call failure.
    sfuEvict(roomId, userId, '[voice:leave]').catch(err => {
      logger.warn(`[voice:leave] sfuEvict failed: ${err?.message || err}`);
    });

    // FIX-L005: invalidateRoomCache and socket emits are in a try/finally so
    // voice:user_left always fires even if invalidateRoomCache or subsequent
    // operations throw.
    try {
      await invalidateRoomCache(roomId, schoolId);
    } finally {
      const io = getIo();
      if (io) {
        io.to(`voice:${roomId}`).emit('voice:user_left', { roomId, userId });
        // VC-GAP-004 FIX: Use socketsLeave() for multi-tab/multi-server eviction.
        io.in(`user:${userId}`).socketsLeave(`voice:${roomId}`);
        // FIX-FMED05: Broadcast authoritative stage snapshot after leave so all
        // clients reconcile the departed participant even if voice:user_left was
        // dropped. Mirrors the FIX-L003 stage_state emit in kickParticipant (same
        // SQL, same payload mapping, same non-fatal try/catch). Kept inside the
        // finally's if(io) so it inherits FIX-L005's "always fires" guarantee.
        try {
          const leaveStageRows = await prisma.$queryRaw`
            SELECT vp.userId, vp.role, vp.isMuted, vp.seatNumber, vp.isPinned,
                   vp.handRaised, vp.mutedByModerator, vp.joinedAt,
                   u.firstName, u.lastName, u.avatarUrl
            FROM voice_participants vp
            LEFT JOIN users u ON u.id = vp.userId
            WHERE vp.roomId = ${roomId} AND vp.isActive = 1
            ORDER BY vp.role ASC, vp.joinedAt ASC
          `;
          const mappedLeaveRows = leaveStageRows.map(r => ({
            userId:           r.userId,
            role:             r.role,
            isMuted:          Boolean(r.isMuted),
            seatNumber:       r.seatNumber != null ? Number(r.seatNumber) : null,
            isPinned:         Boolean(r.isPinned),
            handRaised:       Boolean(r.handRaised),
            mutedByModerator: Boolean(r.mutedByModerator),
            joinedAt:         r.joinedAt,
            firstName:        r.firstName ?? null,
            lastName:         r.lastName ?? null,
            avatarUrl:        r.avatarUrl ?? null,
          }));
          io.to(`voice:${roomId}`).emit('voice:stage_state', {
            roomId,
            stageParticipants: mappedLeaveRows,
            stageCount: leaveStageRows.length,
            stateVersion: await getNextStageVersion(roomId).catch(() => 0),
          });
        } catch { /* non-fatal — voice:user_left already fired */ }
      }
    }

    // Update feed live card participant count
    const remaining = await countActive(roomId);
    broadcastLiveUpdate('voice_room', roomId, remaining);

    // PERMANENT ROOM LIFECYCLE (Option A):
    // All HALQA voice rooms are permanent. When the HOST leaves and no
    // participants remain, the room transitions to IDLE (not ENDED).
    // IDLE rooms are fully joinable — syncRoomStatus() will transition
    // IDLE → LIVE when the next participant joins.
    //
    // The 5-minute grace period is preserved to handle temporary network
    // disconnects before sleeping the room. If someone rejoins during the
    // grace period, the room stays LIVE normally.
    //
    // Explicit endRoom() is the ONLY path to status=ENDED (terminal).
    if (participant.role === VOICE_ROLES.HOST && remaining === 0) {
      // Schedule durable LIVE->IDLE transition via BullMQ (survives process restarts).
      // Replaces the previous in-memory setTimeout which was lost on restart.
      const { scheduleRoomSleep } = require('../services/queue.service');
      scheduleRoomSleep(roomId).catch(err =>
        logger.warn(`[voice] Failed to schedule room sleep for ${roomId}: ${err.message}`)
      );
    }

    // ── L-8 FIX: Track voice listening time in DailyUserStats ──────────────
    // Every user who spends time in a voice room earns voiceMinutes — not just
    // the host. The participant's joinedAt records when they entered; leftAt is
    // now (set above). Fire-and-forget so leave response is never delayed.
    const listenMinutes = Math.round(
      (Date.now() - new Date(participant.joinedAt).getTime()) / 60_000
    );
    if (listenMinutes > 0) {
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      prisma.dailyUserStats.upsert({
        where:  { userId_date: { userId, date: today } },
        create: {
          userId, date: today,
          loginCount: 0, postsCreated: 0, commentsCreated: 0,
          likesGiven: 0, likesReceived: 0, messagesSent: 0,
          voiceMinutes: listenMinutes,
          giftsSent: 0, giftsReceived: 0, coinsSpent: 0, coinsEarned: 0,
        },
        update: { voiceMinutes: { increment: listenMinutes } },
      }).catch(err =>
        logger.warn(`[voice] voiceMinutes upsert failed for ${userId}: ${err.message}`)
      );
    }

    return successResponse(res, null, 'Left room');
  } catch (error) { next(error); }
}

// --- END ROOM -----------------------------------------------------------------
// WS3 / EV-5.2 (authoritative product decision): ordinary room-ending is
// HOST-authorized. The route guard (checkVoiceRole([HOST])) admits only an
// active HOST-role participant; this controller additionally verifies the
// caller is the host of THIS room (room.hostId === req.user.id), so a HOST of
// another room who merely sits here in any role can never end it.
// SUPER_ADMIN platform terminations use the dedicated routes
// PATCH /:id/platform-end and PATCH /:id/platform-archive
// (voice-platform-moderation.controller.js) — including sfuRetry — and are
// never routed through this handler.
async function endRoom(req, res, next) {
  try {
    const { id: roomId } = req.params;
    const userId  = req.user.id;
    const schoolId = req.user.schoolId;

    const room = await prisma.voiceRoom.findUnique({
      where: { id: roomId },
      include: { _count: { select: { participants: { where: { isActive: true } } } } }
    });

    if (!room) return errorResponse(res, 'Room not found', 404);
    if (room.status === STATUS.ENDED) {
      // sfuRetry on an already-ENDED room is a platform moderation action —
      // use PATCH /:id/platform-end?sfuRetry=true (SUPER_ADMIN, audited).
      return errorResponse(res, 'Room already archived', 400);
    }

    // FEAT-001 step 2: Accept the caller when they are the room owner
    // (room.hostId === userId) even if they have already left (no active
    // voiceParticipant row).  Also accept an active HOST participant of THIS
    // exact room (the previous path, kept for callers still in-room).
    // A HOST of a *different* room who is not the owner still gets 403 —
    // the room.hostId !== userId guard ensures that.
    const isOwner = room.hostId === userId;
    const isActiveHostOfThisRoom = (
      req.voiceParticipant &&
      req.voiceParticipant.role === VOICE_ROLES.HOST &&
      room.hostId === userId
    );
    if (!isOwner && !isActiveHostOfThisRoom) {
      return errorResponse(res, 'Only the host of this room can end it', 403);
    }

    const endedAt = new Date();
    const durationMinutes = room.startedAt
      ? Math.round((endedAt.getTime() - new Date(room.startedAt).getTime()) / 60000)
      : 0;

    // INV-001-7C: delegate to the shared lifecycle service.
    // terminateVoiceRoom acquires voice_rooms FOR UPDATE first (same lock order as joinRoom).
    const { alreadyEnded, participantSnapshot: snap } =
      await terminateVoiceRoom(roomId, { endedAt });
    if (alreadyEnded) {
      return errorResponse(res, 'Room already archived', 400);
    }
    const participantSnapshot = snap;

    // INV-001-7E: SFU cleanup MUST run first — before any post-commit side effect
    // that could throw and prevent cleanup from being attempted.
    const sfuCleanup = await runSfuCleanup(roomId, participantSnapshot);

    // Update host stats
    try {
      const peakAudience = await prisma.voiceParticipant.count({
        where: { roomId, role: VOICE_ROLES.AUDIENCE }
      });
      const totalSpeakers = await prisma.voiceParticipant.count({
        where: { roomId, role: { in: [VOICE_ROLES.SPEAKER, VOICE_ROLES.MODERATOR] } }
      });
      const totalMessages = await prisma.voiceMessage.count({ where: { roomId } });

      await upsertDailyStats(room.hostId, {
        durationMinutes,
        peakAudience,
        totalListeners: room._count.participants,
        totalSpeakers,
        totalMessages
      });
    } catch {}

    // ── L-8 FIX: voiceMinutes from the PRE-SNAPSHOT (no extra DB query) ──
    // When the room ends, all participants snapshotted BEFORE deactivation get
    // voiceMinutes credited. Each participant's join time is stored in joinedAt.
    // Fire-and-forget — never blocks the response.
    try {
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      for (const p of participantSnapshot) {
        const mins = Math.round(
          (endedAt.getTime() - new Date(p.joinedAt).getTime()) / 60_000
        );
        if (mins <= 0) continue;
        prisma.dailyUserStats.upsert({
          where:  { userId_date: { userId: p.userId, date: today } },
          create: {
            userId: p.userId, date: today,
            loginCount: 0, postsCreated: 0, commentsCreated: 0,
            likesGiven: 0, likesReceived: 0, messagesSent: 0,
            voiceMinutes: mins,
            giftsSent: 0, giftsReceived: 0, coinsSpent: 0, coinsEarned: 0,
          },
          update: { voiceMinutes: { increment: mins } },
        }).catch(() => {}); // fire-and-forget
      }
    } catch { /* non-fatal */ }

    try { await clearQueue(roomId); } catch (err) { logger.warn(`[voice] clearQueue failed: ${err.message}`); }
    await invalidateRoomCache(roomId, schoolId);

    const io = getIo();
    if (io) {
      io.to(`voice:${roomId}`).emit('voice:room_ended', { roomId });
    }

    // Remove live card from feed
    broadcastLiveEnd('voice_room', roomId);

    // INV-001-7E: SFU cleanup already ran above (before side effects).
    voiceAudit(userId, 'ROOM_ENDED', roomId, { durationMinutes, sfuCleanup });
    return successResponse(res, { sfuCleanup }, 'Room ended');
  } catch (error) { next(error); }
}

// --- TOGGLE MUTE --------------------------------------------------------------
async function toggleMute(req, res, next) {
  try {
    const { id: roomId } = req.params;
    const callerId = req.user.id;
    const { isMuted, targetUserId } = req.body;
    const subjectId = targetUserId || callerId;
    const isModeratorAction = subjectId !== callerId;

    if (isModeratorAction) {
      const caller = await prisma.voiceParticipant.findUnique({
        where: { roomId_userId: { roomId, userId: callerId } }
      });
      if (!caller || !caller.isActive || !MODERATOR_ROLES.includes(caller.role)) {
        return errorResponse(res, 'Only hosts and moderators can mute others', 403);
      }
    }

    const participant = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId, userId: subjectId } }
    });

    if (!participant || !participant.isActive) {
      return errorResponse(res, 'User is not in this room', 403);
    }

    const newMuted = isMuted !== undefined ? isMuted : !participant.isMuted;

    if (isModeratorAction && participant.role === VOICE_ROLES.HOST) {
      return errorResponse(res, 'The host cannot be muted by a moderator', 403);
    }

    let updateResult;
    if (!isModeratorAction) {
      // Self actions never write mutedByModerator. The conditional predicate
      // prevents a concurrent moderator mute from being cleared by a stale read.
      if (!newMuted) {
        if (participant.mutedByModerator) {
          return errorResponse(res, 'You were muted by a moderator and cannot unmute yourself', 403);
        }

        const room = await prisma.voiceRoom.findUnique({
          where: { id: roomId },
          select: { micLocked: true, allMuted: true },
        });
        // PHASE 16c: Explicit null guard — missing room data must never authorize microphone publication.
        if (!room) {
          return errorResponse(res, 'Room no longer exists', 404);
        }
        const permission = getVoiceAudioPermission({
          participant: { ...participant, isMuted: false },
          room,
        });
        if (!permission.canPublishAudio) {
          return errorResponse(res, `Microphone unavailable: ${permission.reason}`, 403);
        }
      }

      if (participant.isMuted === newMuted) {
        if (!newMuted) {
          // Participant is already unmuted in DB. Re-affirm SFU publish grant idempotently (DEF-04 / Phase 3A-2).
          // Re-fetch BOTH participant and room authorization state to prevent evaluating permissions
          // against a stale participant object if concurrent changes occurred (demotion to AUDIENCE,
          // seat release, kick/leave, moderator mute, self-mute, etc.).
          const [freshParticipant, freshRoom] = await Promise.all([
            prisma.voiceParticipant.findUnique({
              where: { roomId_userId: { roomId, userId: subjectId } },
              select: {
                role: true,
                isActive: true,
                isMuted: true,
                mutedByModerator: true,
                seatNumber: true,
              },
            }),
            prisma.voiceRoom.findUnique({
              where: { id: roomId },
              select: { micLocked: true, allMuted: true },
            }),
          ]);

          if (!freshParticipant || !freshParticipant.isActive) {
            return errorResponse(res, 'User is not in this room', 403);
          }

          // PHASE 16c: Explicit null guard — idempotent re-grant must not proceed with missing room authorization.
          if (!freshRoom) {
            return errorResponse(res, 'Room no longer exists', 404);
          }

          if (freshParticipant.mutedByModerator) {
            return errorResponse(res, 'You were muted by a moderator and cannot unmute yourself', 403);
          }

          if (freshParticipant.isMuted) {
            return errorResponse(res, 'Mute state changed concurrently; retry with fresh state', 409);
          }

          const perm = getVoiceAudioPermission({ participant: freshParticipant, room: freshRoom });
          if (!perm.canPublishAudio) {
            return errorResponse(res, `Microphone unavailable: ${perm.reason}`, 403);
          }

          // PHASE F2-A: sfuRevokePublish now returns explicit result object
          const sfuResult = await sfuRevokePublish(
            roomId,
            subjectId,
            true,
            '[voice:self-unmute]',
          );

          return successResponse(res, {
            isMuted: freshParticipant.isMuted,
            mutedByModerator: freshParticipant.mutedByModerator,
            canPublishAudio: true,
            audioPermissionReason: perm.reason,
            sfuEnforced: sfuResult.enforced,
            sfuEnforcementReason: sfuResult.reason,
          });
        }
        return successResponse(res, {
          isMuted: participant.isMuted,
          mutedByModerator: participant.mutedByModerator,
        });
      }

      updateResult = await prisma.voiceParticipant.updateMany({
        where: {
          roomId,
          userId: subjectId,
          isActive: true,
          isMuted: participant.isMuted,
          ...(newMuted ? {} : { mutedByModerator: false }),
        },
        // Self-mute: preserve mutedByRoom=false (this is not a room-wide mute)
        data: { isMuted: newMuted, mutedByRoom: false },
      });

      if (updateResult.count !== 1) {
        return errorResponse(res, 'Mute state changed concurrently; retry with fresh state', 409);
      }
    } else {
      if (newMuted) {
        // An individual moderator mute establishes an independent lock.
        updateResult = await prisma.voiceParticipant.updateMany({
          where: { roomId, userId: subjectId, isActive: true },
          data: { isMuted: true, mutedByModerator: true },
        });
        if (updateResult.count !== 1) {
          return errorResponse(res, 'Participant state changed concurrently; retry with fresh state', 409);
        }
      } else {
        // Releasing a moderator lock must not turn on the target's microphone.
        // Keep isMuted=true until that user explicitly unmutes themselves.
        updateResult = await prisma.voiceParticipant.updateMany({
          where: {
            roomId,
            userId: subjectId,
            isActive: true,
            mutedByModerator: true,
          },
          data: { mutedByModerator: false },
        });
      }
    }

    const updated = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId, userId: subjectId } },
      select: {
        role: true,
        isActive: true,
        isMuted: true,
        mutedByModerator: true,
        seatNumber: true,
      },
    });
    if (!updated?.isActive) {
      return errorResponse(res, 'User is no longer active in this room', 409);
    }

    await safeDeleteCache(roomCacheKey(roomId));

    const io = getIo();
    if (io) {
      io.to(`voice:${roomId}`).emit('voice:mute_changed', {
        roomId,
        userId: subjectId,
        isMuted: updated.isMuted,
        mutedByModerator: updated.mutedByModerator,
      });
    }

    if (isModeratorAction) {
      const room = await prisma.voiceRoom.findUnique({
        where: { id: roomId },
        select: { micLocked: true, allMuted: true },
      });
      // PHASE 16c: Explicit null guard — moderator action must not grant SFU publishing with missing room authorization.
      if (!room) {
        return errorResponse(res, 'Room no longer exists', 404);
      }
      const permission = getVoiceAudioPermission({ participant: updated, room });
      const sfuTag = newMuted ? '[voice:mod-mute]' : '[voice:mod-unmute]';
      // PHASE F2-A: sfuRevokePublish now returns explicit result object.
      // F5E: wrap in try/catch so SFU transport errors are non-fatal — the DB mute
      // is already persisted; callers receive sfuEnforced=false to signal degraded enforcement.
      let sfuResult = { enforced: false, reason: 'SFU_ERROR' };
      try {
        sfuResult = await sfuRevokePublish(
          roomId,
          subjectId,
          permission.canPublishAudio,
          sfuTag,
        );
      } catch (sfuErr) {
        logger.warn(`[toggleMute] SFU call failed (non-fatal): ${sfuErr.message}`);
      }
      return successResponse(res, {
        isMuted: updated.isMuted,
        mutedByModerator: updated.mutedByModerator,
        restrictionReleased: !newMuted && updateResult.count === 1,
        canPublishAudio: permission.canPublishAudio,
        audioPermissionReason: permission.reason,
        sfuEnforced: sfuResult.enforced,
        sfuEnforcementReason: sfuResult.reason,
      });
    }
    if (!newMuted) {
      // Self-unmute path (DEF-04):
      // Determine authoritative post-update participant and room state.
      const room = await prisma.voiceRoom.findUnique({
        where: { id: roomId },
        select: { micLocked: true, allMuted: true },
      });
      // PHASE 16c: Explicit null guard — final self-unmute authorization must not grant SFU publishing with missing room data.
      if (!room) {
        return errorResponse(res, 'Room no longer exists', 404);
      }
      const permission = getVoiceAudioPermission({ participant: updated, room });
      // PHASE F2-A: sfuRevokePublish now returns explicit result object
      let sfuResult = { enforced: false, reason: permission.reason };
      if (permission.canPublishAudio) {
        sfuResult = await sfuRevokePublish(
          roomId,
          subjectId,
          true,
          '[voice:self-unmute]',
        );
      }
      return successResponse(res, {
        isMuted: updated.isMuted,
        mutedByModerator: updated.mutedByModerator,
        canPublishAudio: permission.canPublishAudio,
        audioPermissionReason: permission.reason,
        sfuEnforced: sfuResult.enforced,
        sfuEnforcementReason: sfuResult.reason,
      });
    }

    // VC-F-001 FIX: revoke SFU canPublish when the participant self-mutes.
    // The DB write is committed (updateMany above, count-checked); the SFU must
    // reflect isMuted=true immediately instead of waiting for token TTL (10m / web 8m).
    // Fire-and-forget: consistent with dropMic and demotion; TTL remains the backstop.
    sfuRevokePublish(roomId, subjectId, false, '[voice:self-mute]')
      .then(r => {
        if (r && !r.enforced) logger.warn('[voice:self-mute] SFU enforcement gap',
          { roomId, userId: subjectId, reason: r.reason });
      })
      .catch(err => {
        logger.warn(`[voice:self-mute] sfuRevokePublish failed: ${err?.message || err}`);
      });

    return successResponse(res, {
      isMuted: updated.isMuted,
      mutedByModerator: updated.mutedByModerator,
    });
  } catch (error) { next(error); }
}

// M1-B-7K-P8: Check if current user can unmute microphone (backend authorization)
// Returns { canUnmute: boolean, role, mutedByModerator } based on DB state.
// Used by VoiceRoomView before calling enableMic() to validate authorization.
async function getMicStatus(req, res, next) {
  try {
    const { id: roomId } = req.params;
    const userId = req.user.id;

    const participant = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId, userId } },
      select: { role: true, mutedByModerator: true, isActive: true }
    });

    if (!participant) {
      return res.status(404).json({
        error: 'NOT_PARTICIPANT',
        message: 'You are not a participant in this room'
      });
    }

    // Backend authorization logic mirrors getLiveKitToken micEnabled check:
    // Can unmute if: role !== AUDIENCE && !mutedByModerator && isActive
    const canUnmute =
      participant.role !== 'AUDIENCE' &&
      !participant.mutedByModerator &&
      participant.isActive;

    return successResponse(res, {
      canUnmute: !!canUnmute,
      role: participant.role,
      mutedByModerator: participant.mutedByModerator
    });
  } catch (error) {
    next(error);
  }
}

// --- RAISE HAND ---------------------------------------------------------------
// --- RAISE HAND (legacy endpoint — now delegates to FIFO queue) ---------------
// P1-1 FIX: Previously this only updated DB handRaised flag without enqueuing
// in Redis FIFO queue, creating state split between DB and queue. Now it fully
// delegates to the queue system for consistency.
async function raiseHand(req, res, next) {
  try {
    const { id: roomId } = req.params;
    const userId = req.user.id;
    const { raised } = req.body;

    const participant = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId, userId } }
    });

    if (!participant || !participant.isActive) {
      return errorResponse(res, 'You are not in this room', 403);
    }

    // Delegate to the queue controller
    const { raiseHand: queueRaiseHand, cancelHand } = require('./voice-queue.controller');

    // raised === false or undefined toggle: if currently raised → lower, else → raise
    const shouldRaise = raised !== undefined ? raised : !participant.handRaised;

    if (shouldRaise) {
      return queueRaiseHand(req, res, next);
    } else {
      return cancelHand(req, res, next);
    }
  } catch (error) { next(error); }
}

// --- PROMOTE PARTICIPANT ------------------------------------------------------
async function promoteParticipant(req, res, next) {
  try {
    const { id: roomId } = req.params;
    const { targetUserId, role } = req.body;
    const requesterId = req.user.id;

    // Validate requester is host or moderator
    const requester = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId, userId: requesterId } }
    });

    if (!requester || !requester.isActive) {
      return errorResponse(res, 'You are not in this room', 403);
    }

    if (!MODERATOR_ROLES.includes(requester.role)) {
      return errorResponse(res, 'Only hosts and moderators can promote participants', 403);
    }

    const target = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId, userId: targetUserId } },
      include: { user: { select: { firstName: true, lastName: true } } }
    });

    if (!target || !target.isActive) {
      return errorResponse(res, 'Target user is not in this room', 404);
    }

    // P2-1 FIX: micLocked prevents promoting new speakers via direct promote.
    // Only applies when promoting TO SPEAKER — authorized demotion remains available.
    // P2-3 FIX: Wrap in transaction with role re-check to prevent concurrent
    // double-promote race condition (same fix applied to _promoteUser in queue).
    if (role === VOICE_ROLES.SPEAKER) {
      const room = await prisma.voiceRoom.findUnique({
        where: { id: roomId },
        select: { micLocked: true, maxSpeakers: true, allMuted: true }  // DEF-002: include allMuted
      });
      if (room?.micLocked) {
        return errorResponse(res, 'The mic is locked — unlock to promote speakers', 403);
      }
      // Full stage check: use seatNumber IS NOT NULL as the authoritative count.
      // Role-based counting (SPEAKER + unmuted HOST/MOD) can disagree with actual
      // occupied seats when a participant's role and seatNumber updates race each other.
      const speakerCountForPromote = await prisma.$queryRaw`
        SELECT COUNT(*) as cnt FROM voice_participants
        WHERE roomId = ${roomId} AND isActive = 1 AND seatNumber IS NOT NULL
      `.then(rows => Number(rows[0]?.cnt ?? 0));
      if (speakerCountForPromote >= (room?.maxSpeakers || 12)) {
        return errorResponse(res, 'All seats are full', 400);
      }
    }

    // PHASE 3 FIX: Wrap promote-to-SPEAKER in a transaction with a role re-check
    // inside the transaction to prevent the TOCTOU race where two simultaneous
    // calls both pass the count check and both succeed.
    let assignedSeatNumber = null;
    try {
      await prisma.$transaction(async (tx) => {
        // Revalidate the requester at the mutation boundary so a concurrent
        // role/active-state change cannot authorize a stale moderation action.
        const currentRequester = await tx.voiceParticipant.findUnique({
          where: { roomId_userId: { roomId, userId: requesterId } },
          select: { role: true, isActive: true }
        });
        if (!currentRequester?.isActive || !MODERATOR_ROLES.includes(currentRequester.role)) {
          const err = new Error('Only hosts and moderators can promote participants');
          err.statusCode = 403; throw err;
        }

        // Re-read target role inside transaction — serialization point
        const current = await tx.voiceParticipant.findUnique({
          where: { roomId_userId: { roomId, userId: targetUserId } },
          select: { role: true, isActive: true }
        });
        if (!current?.isActive) {
          const err = new Error('Participant is no longer in the room');
          err.statusCode = 400; throw err;
        }
        // DEF-01: Never transition the HOST identity through this endpoint. A
        // MODERATOR also cannot transition a peer MODERATOR; only the current
        // HOST may legitimately demote a MODERATOR to AUDIENCE.
        if (current.role === VOICE_ROLES.HOST) {
          const err = new Error('Cannot change the host role');
          err.statusCode = 403; throw err;
        }
        if (current.role === VOICE_ROLES.MODERATOR && currentRequester.role !== VOICE_ROLES.HOST) {
          const err = new Error('Only the host can change a moderator role');
          err.statusCode = 403; throw err;
        }
        if (role === VOICE_ROLES.SPEAKER) {
          // SEAT 1 RULE: Normal users promoted to SPEAKER must never become Seat 1.
          // canOccupySeat1 is false for SPEAKER role — they go into Seats 2–12.
          // This is enforced at layout level (computeStageLayout) but we also
          // confirm the promotion target role is SPEAKER, never HOST/MODERATOR.
          if (current.role === VOICE_ROLES.HOST || current.role === VOICE_ROLES.MODERATOR) {
            // HOST/MOD being "promoted" stays at their privileged role — no-op or error
            const err = new Error(`User is already ${current.role} — cannot promote to SPEAKER`);
            err.statusCode = 409; throw err;
          }
          if (current.role === VOICE_ROLES.SPEAKER) {
            const err = new Error('User is already a speaker');
            err.statusCode = 409; throw err;
          }
          // Re-check capacity inside the transaction using seatNumber IS NOT NULL (authoritative)
          const stageCnt = await tx.$queryRaw`
            SELECT COUNT(*) as cnt FROM voice_participants
            WHERE roomId = ${roomId} AND isActive = 1 AND seatNumber IS NOT NULL
          `.then(rows => Number(rows[0]?.cnt ?? 0));
          // DEF-002: read allMuted inside transaction so the check is atomic with the write.
          const txRoom = (await tx.voiceRoom.findUnique({ where: { id: roomId }, select: { maxSpeakers: true, allMuted: true, lockedSeats: true } }));
          const maxSpk = txRoom?.maxSpeakers || 12;
          const roomAllMuted = Boolean(txRoom?.allMuted);
          if (stageCnt >= maxSpk) {
            const err = new Error('All seats are full');
            err.statusCode = 400; throw err;
          }
          // Find lowest available seat for the promoted SPEAKER
          const occupied = await tx.$queryRaw`
            SELECT seatNumber FROM voice_participants
            WHERE roomId = ${roomId} AND isActive = 1 AND seatNumber IS NOT NULL
          `;
          const occupiedSet = new Set(occupied.map(r => Number(r.seatNumber)));
          // FIX-001: locked seats block new occupants (lockedSeats stored as 0-based indices → 1-based)
          let _lockedSeats = txRoom?.lockedSeats;
          if (typeof _lockedSeats === 'string') { try { _lockedSeats = JSON.parse(_lockedSeats); } catch { _lockedSeats = []; } }
          const lockedSet = new Set((Array.isArray(_lockedSeats) ? _lockedSeats : []).map(s => s + 1));
          let seat = null;
          for (let s = 2; s <= maxSpk; s++) { // SPEAKER starts at Seat 2
            if (occupiedSet.has(s)) continue;
            if (lockedSet.has(s)) continue; // FIX-001: skip locked seats
            seat = s; break;
          }
          if (seat === null) {
            const err = new Error('All seats are full'); err.statusCode = 400; throw err;
          }
          // Capture the assigned seat INSIDE the transaction so the broadcast always has it
          assignedSeatNumber = seat;
          // DEF-002: SPEAKER promotion respects room-wide mute policy.
          // HOST and MODERATOR are exempt (isMuted stays 0), but this path only
          // ever promotes to SPEAKER so allMuted always applies here.
          const updated = await tx.$executeRaw`
            UPDATE voice_participants
            SET seatNumber = ${seat}, role = 'SPEAKER', isMuted = ${roomAllMuted ? 1 : 0},
                handRaised = 0, handRaisedAt = NULL, updatedAt = NOW()
            WHERE roomId = ${roomId} AND userId = ${targetUserId}
              AND isActive = 1 AND role = ${current.role}
          `;
          if (Number(updated) !== 1) {
            const err = new Error('Participant role changed; retry the moderation action');
            err.statusCode = 409; throw err;
          }
        } else {
          // Authorized demotion to AUDIENCE releases the participant's seat.
          const updated = await tx.$executeRaw`
            UPDATE voice_participants
            SET seatNumber = NULL, role = 'AUDIENCE', isMuted = 1,
                handRaised = 0, handRaisedAt = NULL, updatedAt = NOW()
            WHERE roomId = ${roomId} AND userId = ${targetUserId}
              AND isActive = 1 AND role = ${current.role}
          `;
          if (Number(updated) !== 1) {
            const err = new Error('Participant role changed; retry the moderation action');
            err.statusCode = 409; throw err;
          }
        }
      });
    } catch (txErr) {
      if (txErr.statusCode === 409 && (
        txErr.message === 'User is already a speaker' ||
        txErr.message.includes('already') && txErr.message.includes('stage')
      )) {
        // User is already on stage — clean up any stale queue entry and return success.
        // This happens when auto-promote fires between the host's stage-full check and this call.
        const { dequeue: dqClean, getQueue: gqClean } = require('../utils/voiceQueue');
        const { isRedisReady: irr } = require('../utils/redis');
        try {
          if (irr()) await dqClean(roomId, targetUserId).catch(() => {});
          await prisma.voiceParticipant.update({
            where: { roomId_userId: { roomId, userId: targetUserId } },
            data: { handRaised: false, handRaisedAt: null, updatedAt: new Date() }
          }).catch(() => {});
          await safeDeleteCache(roomCacheKey(roomId));
        } catch { /* non-fatal */ }
        const io = getIo();
        if (io) {
          io.to(`voice:${roomId}`).emit('voice:hand_raised', { roomId, userId: targetUserId, raised: false });
          let q = [];
          try { if (irr()) q = await gqClean(roomId); } catch {}
          io.to(`voice:${roomId}`).emit('voice:queue_updated', { roomId, queue: q, queueLength: q.length });
        }
        return successResponse(res, {
          userId: targetUserId,
          role: VOICE_ROLES.SPEAKER,
          name: `${target.user.firstName} ${target.user.lastName}`,
          alreadyOnStage: true
        }, `${target.user.firstName} is already on stage`);
      }
      if (txErr.statusCode) return errorResponse(res, txErr.message, txErr.statusCode);
      throw txErr;
    }

    await safeDeleteCache(roomCacheKey(roomId));

    // VC-SYNC-005 FIX: Revoke SFU publish capability on SPEAKER → AUDIENCE demotion.
    // A demoted user's existing LiveKit token may still have canPublish:true from
    // when they were promoted to SPEAKER. sfuRevokePublish forces canPublish=false
    // on the live SFU connection immediately — no reconnect needed.
    // Called AFTER the transaction commits so the DB state is already authoritative.
    if (role === VOICE_ROLES.AUDIENCE) {
      sfuRevokePublish(roomId, targetUserId, false, '[voice:demote]')
        .then(r => { if (r && !r.enforced) logger.warn('[voice:demote] SFU enforcement gap', { roomId, userId: targetUserId, reason: r.reason }); })
        .catch(err => { logger.warn('[voice:demote] sfuRevokePublish failed:', err?.message || err); });
    }

    // assignedSeatNumber was captured inside the transaction — always reliable.
    // No need for a separate post-transaction DB read.

    const io = getIo();
    if (io) {
      io.to(`voice:${roomId}`).emit('voice:role_changed', {
        roomId, userId: targetUserId, role,
        // Explicitly include seatNumber: null when demoting to AUDIENCE so clients
        // never have to infer the seat clearance from the role alone.
        ...(assignedSeatNumber != null
          ? { seatNumber: assignedSeatNumber }
          : { seatNumber: null }),
      });
      io.to(`user:${targetUserId}`).emit('voice:your_role_changed', {
        roomId,
        userId: targetUserId,
        role,
        ...(assignedSeatNumber != null
          ? { seatNumber: assignedSeatNumber }
          : { seatNumber: null }),
      });
      if (role === VOICE_ROLES.AUDIENCE) {
        // Auto-promote next queued user if a slot was freed
        try { await autoPromoteNext(roomId, io); } catch {}
      }

      // BUG-2 FIX: Authoritative stage snapshot — emit for ALL role changes
      // (promotion AND demotion), not just SPEAKER promotion. This ensures the
      // stale-seat sweep in onStageState fires on AUDIENCE demotion, clearing
      // the vacated slot on every connected client without requiring a refresh.
      try {
        const stageRows = await prisma.$queryRaw`
          SELECT vp.userId, vp.role, vp.isMuted, vp.seatNumber, vp.isPinned,
                 vp.handRaised, vp.mutedByModerator, vp.joinedAt,
                 u.firstName, u.lastName, u.avatarUrl
          FROM voice_participants vp
          LEFT JOIN users u ON u.id = vp.userId
          WHERE vp.roomId = ${roomId} AND vp.isActive = 1
          ORDER BY vp.role ASC, vp.joinedAt ASC
        `;
        io.to(`voice:${roomId}`).emit('voice:stage_state', {
          roomId,
          stageParticipants: stageRows.map(r => ({
            userId:           r.userId,
            role:             r.role,
            isMuted:          Boolean(r.isMuted),
            seatNumber:       r.seatNumber != null ? Number(r.seatNumber) : null,
            isPinned:         Boolean(r.isPinned),
            handRaised:       Boolean(r.handRaised),
            mutedByModerator: Boolean(r.mutedByModerator),
            joinedAt:         r.joinedAt,
            firstName:        r.firstName ?? null,
            lastName:         r.lastName ?? null,
            avatarUrl:        r.avatarUrl ?? null,
          })),
          stageCount: stageRows.length,
          stateVersion: await getNextStageVersion(roomId).catch(() => 0),
        });
      } catch { /* non-fatal */ }
    }

    // Remove from queue if they were in it (e.g. direct promotion bypassing FIFO)
    if (role === VOICE_ROLES.SPEAKER) {
      try {
        const { dequeue: dq, getQueue } = require('../utils/voiceQueue');
        await dq(roomId, targetUserId);
        // Broadcast updated queue so waiting list refreshes on all clients
        const { isRedisReady } = require('../utils/redis');
        if (io) {
          let q = [];
          if (isRedisReady()) {
            try { q = await getQueue(roomId); } catch { /* ignore */ }
          }
          io.to(`voice:${roomId}`).emit('voice:queue_updated', {
            roomId, queue: q, queueLength: q.length
          });
        }
      } catch { /* non-fatal — Redis may be unavailable */ }
    }

    return successResponse(res, {
      userId: targetUserId,
      role,
      name: `${target.user.firstName} ${target.user.lastName}`
    }, `${target.user.firstName} moved to ${role.toLowerCase()}`);
  } catch (error) { next(error); }
}

// --- KICK PARTICIPANT ---------------------------------------------------------
async function kickParticipant(req, res, next) {
  try {
    const { id: roomId, userId: targetUserId } = req.params;
    const requesterId = req.user.id;

    const requester = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId, userId: requesterId } }
    });
    if (!requester || !requester.isActive || !MODERATOR_ROLES.includes(requester.role)) {
      return errorResponse(res, 'Only hosts and moderators can kick participants', 403);
    }

    const target = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId, userId: targetUserId } },
      include: { user: { select: { firstName: true, lastName: true } } }
    });
    if (!target || !target.isActive) return errorResponse(res, 'User is not in this room', 404);
    if (target.role === VOICE_ROLES.HOST) return errorResponse(res, 'Cannot kick the host', 403);
    if (target.role === VOICE_ROLES.MODERATOR && requester.role !== VOICE_ROLES.HOST) {
      return errorResponse(res, 'Only the host can kick a moderator', 403);
    }

    // PH24C-001 FIX: Set isActive=false, seatNumber=null, and wasKicked=true atomically
    // in a single Prisma update. Previously seatNumber was cleared by a separate
    // fire-and-forget $executeRaw — if that failed, the seat became permanently
    // ghost-occupied (@@unique([roomId, seatNumber]) prevented re-assignment).
    // PH24C-003 FIX: wasKicked=true is set here so the joinRoom() reconnect path
    // can check it and reject the kicked user from immediately rejoining this room.
    await prisma.voiceParticipant.update({
      where: { roomId_userId: { roomId, userId: targetUserId } },
      data: {
        isActive:     false,
        leftAt:       new Date(),
        handRaised:   false,
        handRaisedAt: null,
        seatNumber:   null,    // PH24C-001: atomic seat release (no longer fire-and-forget)
        wasKicked:    true,    // PH24C-003: session-scoped kick flag prevents immediate reconnect
      }
    });
    // PH24C-001: the separate $executeRaw seatNumber clear is removed — it is now
    // part of the Prisma update above.
    try {
      const { dequeue: dq } = require('../utils/voiceQueue');
      await dq(roomId, targetUserId);
    } catch {}

    await safeDeleteCache(roomCacheKey(roomId));

    // PH17-002 FIX: SFU eviction on kick — best-effort, DB kick always persists.
    // Terminates the kicked user's active LiveKit WebRTC connection so their
    // 1h token cannot be used to stay in the SFU room after being kicked at DB level.
    sfuEvict(roomId, targetUserId, '[voice:kick]').catch(() => {});

    const io = getIo();
    if (io) {
      io.to(`user:${targetUserId}`).emit('voice:kicked', { roomId });
      io.to(`voice:${roomId}`).emit('voice:user_left', { roomId, userId: targetUserId });
      io.in(`user:${targetUserId}`).socketsLeave(`voice:${roomId}`);
      // If kicked user was on stage, auto-promote next
      if (!target.isMuted && MODERATOR_ROLES.includes(target.role) || target.role === VOICE_ROLES.SPEAKER) {
        try { await autoPromoteNext(roomId, io); } catch {}
      }
      // FIX-L003: Broadcast authoritative stage snapshot after kick so all clients
      // reconcile the departed participant. Mirrors the FIX-JOIN-STAGE block in joinRoom.
      // stageRows.length guard intentionally absent — kick is a low-frequency moderator
      // action; the snapshot is always needed for correctness.
      try {
        const kickStageRows = await prisma.$queryRaw`
          SELECT vp.userId, vp.role, vp.isMuted, vp.seatNumber, vp.isPinned,
                 vp.handRaised, vp.mutedByModerator, vp.joinedAt,
                 u.firstName, u.lastName, u.avatarUrl
          FROM voice_participants vp
          LEFT JOIN users u ON u.id = vp.userId
          WHERE vp.roomId = ${roomId} AND vp.isActive = 1
          ORDER BY vp.role ASC, vp.joinedAt ASC
        `;
        const mappedKickRows = kickStageRows.map(r => ({
          userId:           r.userId,
          role:             r.role,
          isMuted:          Boolean(r.isMuted),
          seatNumber:       r.seatNumber != null ? Number(r.seatNumber) : null,
          isPinned:         Boolean(r.isPinned),
          handRaised:       Boolean(r.handRaised),
          mutedByModerator: Boolean(r.mutedByModerator),
          joinedAt:         r.joinedAt,
          firstName:        r.firstName ?? null,
          lastName:         r.lastName ?? null,
          avatarUrl:        r.avatarUrl ?? null,
        }));
        io.to(`voice:${roomId}`).emit('voice:stage_state', {
          roomId,
          stageParticipants: mappedKickRows,
          stageCount: kickStageRows.length,
          stateVersion: await getNextStageVersion(roomId).catch(() => 0),
        });
      } catch { /* non-fatal — voice:user_left already fired */ }
    }

    voiceAudit(requesterId, 'PARTICIPANT_KICKED', roomId, { targetUserId });
    return successResponse(res, null, `${target.user.firstName} removed from room`);
  } catch (error) { next(error); }
}

// --- BAN PARTICIPANT ----------------------------------------------------------
async function banParticipant(req, res, next) {
  try {
    const { id: roomId, userId: targetUserId } = req.params;
    const requesterId = req.user.id;
    const { reason } = req.body;

    const requester = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId, userId: requesterId } }
    });
    if (!requester || !requester.isActive || !MODERATOR_ROLES.includes(requester.role)) {
      return errorResponse(res, 'Only hosts and moderators can ban participants', 403);
    }

    const target = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId, userId: targetUserId } },
      include: { user: { select: { firstName: true, lastName: true } } }
    });
    if (!target) return errorResponse(res, 'User not found in this room', 404);
    if (target.role === VOICE_ROLES.HOST) return errorResponse(res, 'Cannot ban the host', 403);
    if (target.role === VOICE_ROLES.MODERATOR && requester.role !== VOICE_ROLES.HOST) {
      return errorResponse(res, 'Only the host can ban a moderator', 403);
    }

    // PH24C-005 FIX: Reorder to VRM→VP to match JOIN's VRM→VP lock order.
    // Previous order (VP→VRM) could deadlock with joinRoom's VRM→VP under concurrent
    // ban+join. Both transactions now acquire VoiceRoomMember before VoiceParticipant,
    // eliminating the circular wait (JOIN waits for VRM; BAN already holds VRM, not VP).
    // Also adds seatNumber: null to fix the ghost-seat bug (@@unique([roomId,seatNumber])).
    await prisma.$transaction([
      prisma.voiceRoomMember.upsert({
        where: { roomId_userId: { roomId, userId: targetUserId } },
        create: {
          id: require('crypto').randomUUID(),
          roomId, userId: targetUserId,
          role: 'MEMBER', status: 'ACTIVE',
          memberLevel: 1, isBanned: true, joinedAt: new Date()
        },
        update: { isBanned: true }
      }),
      prisma.voiceParticipant.update({
        where: { roomId_userId: { roomId, userId: targetUserId } },
        data: {
          isActive: false,
          seatNumber: null,
          leftAt: new Date(),
          handRaised: false,
          handRaisedAt: null,
        }
      }),
    ]);

    // Remove from queue
    try {
      const { dequeue: dq } = require('../utils/voiceQueue');
      await dq(roomId, targetUserId);
    } catch {}

    await safeDeleteCache(roomCacheKey(roomId));

    // PH17-002 FIX: SFU eviction on ban — best-effort, DB ban always persists.
    sfuEvict(roomId, targetUserId, '[voice:ban]').catch(() => {});

    const io = getIo();
    if (io) {
      io.to(`user:${targetUserId}`).emit('voice:banned', { roomId, reason });
      io.to(`voice:${roomId}`).emit('voice:banned', { roomId, userId: targetUserId });
      io.in(`user:${targetUserId}`).socketsLeave(`voice:${roomId}`);
      // FIX-FMED05: Broadcast authoritative stage snapshot after ban so all
      // clients reconcile the departed participant even if voice:banned was
      // dropped. Mirrors the FIX-L003 stage_state emit in kickParticipant (same
      // SQL, same payload mapping, same non-fatal try/catch).
      try {
        const banStageRows = await prisma.$queryRaw`
          SELECT vp.userId, vp.role, vp.isMuted, vp.seatNumber, vp.isPinned,
                 vp.handRaised, vp.mutedByModerator, vp.joinedAt,
                 u.firstName, u.lastName, u.avatarUrl
          FROM voice_participants vp
          LEFT JOIN users u ON u.id = vp.userId
          WHERE vp.roomId = ${roomId} AND vp.isActive = 1
          ORDER BY vp.role ASC, vp.joinedAt ASC
        `;
        const mappedBanRows = banStageRows.map(r => ({
          userId:           r.userId,
          role:             r.role,
          isMuted:          Boolean(r.isMuted),
          seatNumber:       r.seatNumber != null ? Number(r.seatNumber) : null,
          isPinned:         Boolean(r.isPinned),
          handRaised:       Boolean(r.handRaised),
          mutedByModerator: Boolean(r.mutedByModerator),
          joinedAt:         r.joinedAt,
          firstName:        r.firstName ?? null,
          lastName:         r.lastName ?? null,
          avatarUrl:        r.avatarUrl ?? null,
        }));
        io.to(`voice:${roomId}`).emit('voice:stage_state', {
          roomId,
          stageParticipants: mappedBanRows,
          stageCount: banStageRows.length,
          stateVersion: await getNextStageVersion(roomId).catch(() => 0),
        });
      } catch { /* non-fatal — voice:banned already fired */ }
    }

    voiceAudit(requesterId, 'PARTICIPANT_BANNED', roomId, { targetUserId, reason });
    return successResponse(res, null, `${target.user.firstName} banned from room`);
  } catch (error) { next(error); }
}

// --- UNBAN PARTICIPANT --------------------------------------------------------
async function unbanParticipant(req, res, next) {
  try {
    const { id: roomId, userId: targetUserId } = req.params;
    const requesterId = req.user.id;

    const requester = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId, userId: requesterId } }
    });
    if (!requester || !requester.isActive || !MODERATOR_ROLES.includes(requester.role)) {
      return errorResponse(res, 'Only hosts and moderators can unban participants', 403);
    }

    await prisma.voiceRoomMember.updateMany({
      where: { roomId, userId: targetUserId },
      data: { isBanned: false }
    });

    await safeDeleteCache(roomCacheKey(roomId));
    voiceAudit(requesterId, 'PARTICIPANT_UNBANNED', roomId, { targetUserId });
    return successResponse(res, null, 'User unbanned');
  } catch (error) { next(error); }
}

// --- UNKICK PARTICIPANT -------------------------------------------------------
// Resets wasKicked=false so a previously-kicked user can rejoin the room.
// Only the HOST can unkick (mirrors the kick permission model for non-moderators).
async function unkickParticipant(req, res, next) {
  try {
    const { id: roomId, userId: targetUserId } = req.params;
    const requesterId = req.user.id;

    const requester = await prisma.voiceParticipant.findFirst({
      where: { roomId, userId: requesterId }
    });
    if (!requester || !requester.isActive || requester.role !== VOICE_ROLES.HOST) {
      return errorResponse(res, 'Only the host can unkick participants', 403);
    }

    // Reset wasKicked on the session participant record (covers current session).
    // If the user has already left the room the record still exists with isActive=false —
    // clearing wasKicked there is harmless and lets them rejoin.
    const updated = await prisma.voiceParticipant.updateMany({
      where: { roomId, userId: targetUserId, wasKicked: true },
      data: { wasKicked: false }
    });

    if (updated.count === 0) {
      return errorResponse(res, 'User was not kicked from this room', 404);
    }

    await safeDeleteCache(roomCacheKey(roomId));
    voiceAudit(requesterId, 'PARTICIPANT_UNKICKED', roomId, { targetUserId });
    return successResponse(res, null, 'User unkicked — they may now rejoin');
  } catch (error) { next(error); }
}

// --- GET MESSAGES -------------------------------------------------------------
async function getMessages(req, res, next) {
  try {
    const { id: roomId } = req.params;
    const { before, limit = 50 } = req.query;
    const take = Math.min(100, parseInt(limit));
    const userId = req.user.id;

    // SA-FIX-08: Privacy check — PRIVATE/INVITE_ONLY rooms require active participation
    const room = await prisma.voiceRoom.findUnique({
      where: { id: roomId },
      select: { privacy: true, hostId: true, deletedAt: true }
    });
    if (!room || room.deletedAt) return errorResponse(res, 'Room not found', 404);

    if (room.privacy === 'PRIVATE' || room.privacy === 'INVITE_ONLY') {
      const isHost = room.hostId === userId;
      if (!isHost) {
        const participant = await prisma.voiceParticipant.findUnique({
          where: { roomId_userId: { roomId, userId } }
        });
        if (!participant || !participant.isActive) {
          return errorResponse(res, 'You must be an active participant to read messages in this room', 403);
        }
      }
    }

    const where = {
      roomId,
      deletedAt: null,
      ...(before && { createdAt: { lt: new Date(before) } })
    };

    const messages = await prisma.voiceMessage.findMany({
      where,
      include: { user: { select: { id: true, firstName: true, lastName: true, avatarUrl: true } } },
      orderBy: { createdAt: 'desc' },
      take
    });

    return successResponse(res, messages.reverse());
  } catch (error) { next(error); }
}

// --- SEND MESSAGE -------------------------------------------------------------
async function sendMessage(req, res, next) {
  try {
    const { id: roomId } = req.params;
    const userId = req.user.id;
    const { body } = req.body;

    const room = await prisma.voiceRoom.findUnique({ where: { id: roomId }, select: { status: true, deletedAt: true, commentsEnabled: true, slowMode: true, messageType: true } });
    if (!room || room.deletedAt) return errorResponse(res, 'Room not found', 404);
    if (room.status === 'ENDED') return errorResponse(res, 'Room has ended', 400);
    if (!room.commentsEnabled) return errorResponse(res, 'Chat is disabled in this room', 403);

    const participant = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId, userId } }
    });
    if (!participant || !participant.isActive) return errorResponse(res, 'You are not in this room', 403);

    const msg = await prisma.voiceMessage.create({
      data: {
        id: uuidv4(),
        roomId, userId,
        body: body.trim(),
      },
      include: { user: { select: { id: true, firstName: true, lastName: true, avatarUrl: true } } }
    });

    const io = getIo();
    if (io) {
      io.to(`voice:${roomId}`).emit('voice:message', { roomId, message: msg });
    }

    return successResponse(res, msg, 'Message sent', 201);
  } catch (error) { next(error); }
}

// --- DELETE MESSAGE -----------------------------------------------------------
async function deleteMessage(req, res, next) {
  try {
    const { id: roomId, msgId } = req.params;
    const userId = req.user.id;

    const msg = await prisma.voiceMessage.findUnique({ where: { id: msgId } });
    if (!msg || msg.deletedAt) return errorResponse(res, 'Message not found', 404);

    // VC-30 FIX: Validate the message belongs to this room (prevent cross-room IDOR).
    // Without this check, a user who is a participant in Room A can delete messages
    // from Room B by calling DELETE /voice/:roomA/messages/:msgIdFromRoomB.
    if (msg.roomId !== roomId) {
      return errorResponse(res, 'Not authorized to delete this message', 403);
    }

    // Author or HOST/MOD can delete
    const participant = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId, userId } }
    });
    const isAuthor = msg.userId === userId;
    const isMod = participant && participant.isActive && MODERATOR_ROLES.includes(participant.role);
    if (!isAuthor && !isMod) return errorResponse(res, 'Not authorized to delete this message', 403);

    await prisma.voiceMessage.update({
      where: { id: msgId },
      data: { deletedAt: new Date() }
    });

    const io = getIo();
    if (io) io.to(`voice:${roomId}`).emit('voice:message_deleted', { roomId, msgId });

    return successResponse(res, null, 'Message deleted');
  } catch (error) { next(error); }
}

// --- GET HAND QUEUE (legacy) -------------------------------------------------
async function getHandQueue(req, res, next) {
  try {
    const { id: roomId } = req.params;
    const queue = await prisma.voiceParticipant.findMany({
      where: { roomId, isActive: true, handRaised: true },
      include: { user: { select: { id: true, firstName: true, lastName: true, avatarUrl: true } } },
      orderBy: { handRaisedAt: 'asc' }
    });
    return successResponse(res, queue);
  } catch (error) { next(error); }
}

// --- TOGGLE OPEN MIC ---------------------------------------------------------
// PHASE 8: Authorization is by ROLE only — stage position is irrelevant.
// HOST/MOD in audience can still toggle open-mic.
async function toggleOpenMic(req, res, next) {
  try {
    const { id: roomId } = req.params;
    const userId = req.user.id;
    // Note: checkVoiceRole middleware already verified HOST/MOD before this runs
    const { enabled } = req.body;

    const room = await prisma.voiceRoom.findUnique({ where: { id: roomId }, select: { isOpenMic: true } });
    if (!room) return errorResponse(res, 'Room not found', 404);

    const newState = enabled !== undefined ? Boolean(enabled) : !room.isOpenMic;
    await prisma.voiceRoom.update({
      where: { id: roomId },
      data: { isOpenMic: newState, updatedAt: new Date() }
    });

    await safeDeleteCache(roomCacheKey(roomId));

    const io = getIo();
    if (io) {
      io.to(`voice:${roomId}`).emit('voice:open_mic_changed', {
        roomId, isOpenMic: newState, changedBy: userId
      });
    }

    return successResponse(res, { isOpenMic: newState });
  } catch (error) { next(error); }
}

// --- TOGGLE MIC LOCK ---------------------------------------------------------
// PHASE 8: Authorization is by ROLE only — stage position is irrelevant.
async function toggleMicLock(req, res, next) {
  try {
    const { id: roomId } = req.params;
    const userId = req.user.id;
    const { locked } = req.body;

    const room = await prisma.voiceRoom.findUnique({
      where: { id: roomId },
      select: { micLocked: true, allMuted: true },
    });
    if (!room) return errorResponse(res, 'Room not found', 404);

    const newState = locked !== undefined ? Boolean(locked) : !room.micLocked;
    await prisma.voiceRoom.update({
      where: { id: roomId },
      data: { micLocked: newState, updatedAt: new Date() }
    });

    await safeDeleteCache(roomCacheKey(roomId));

    const io = getIo();
    if (io) {
      io.to(`voice:${roomId}`).emit('voice:mic_lock_changed', {
        roomId, micLocked: newState, changedBy: userId
      });
    }

    // PH22-003 FIX: Enforce mic-lock at the SFU level so connected participants
    // cannot bypass the lock by keeping their existing WebRTC publish track.
    //
    // LOCK (newState = true):
    //   Query all active SPEAKERs (HOST and MODERATOR are excluded — privileged).
    //   Call updateParticipant(canPublish:false) for each SPEAKER.
    //   Best-effort per participant — one failure does not abort others.
    //
    // UNLOCK (newState = false):
    //   Query all active participants with seatNumber != null (on stage):
    //   HOST, MODERATOR, and seated SPEAKERs.
    //   Call updateParticipant(canPublish:true) for each.
    //   Unseated SPEAKERs and AUDIENCE remain canPublish:false.
    //
    // Missing LiveKit configuration is reported as incomplete enforcement.
    // Reconcile every active stage-role participant through the shared decision.
    // On unlock this preserves allMuted, moderator locks, self mute, and seat state.
    const participants = await prisma.voiceParticipant.findMany({
      where: {
        roomId,
        isActive: true,
        role: { in: ['HOST', 'MODERATOR', 'SPEAKER'] },
      },
      select: {
        userId: true,
        role: true,
        seatNumber: true,
        isActive: true,
        isMuted: true,
        mutedByModerator: true,
      },
    });
    const effectiveRoom = { ...room, micLocked: newState };
    // PHASE F2-A: sfuRevokePublish now returns explicit enforcement status
    await Promise.all(participants.map(async participant => {
      const permission = getVoiceAudioPermission({ participant, room: effectiveRoom });
      const result = await sfuRevokePublish(
        roomId,
        participant.userId,
        permission.canPublishAudio,
        newState ? '[voice:mic-lock]' : '[voice:mic-unlock]',
      );
      if (!result.enforced) {
        logger.warn('[voice:mic-lock] SFU reconciliation incomplete', {
          roomId,
          userId: participant.userId,
          reason: result.reason,
          permissionReason: permission.reason,
        });
      }
    }));

    return successResponse(res, { micLocked: newState });
  } catch (error) { next(error); }
}

// --- TOGGLE SEAT LOCK --------------------------------------------------------
// PHASE 7 FIX: Authorization enforced server-side — only HOST/MOD.
// The route was missing checkVoiceRole middleware; this function enforces it.
async function toggleSeatLock(req, res, next) {
  try {
    const { id: roomId } = req.params;
    const userId = req.user.id;
    const { seatIndex } = req.body;

    // PHASE 7: Server-side authorization — role check mandatory
    const participant = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId, userId } }
    });
    if (!participant || !participant.isActive) {
      return errorResponse(res, 'You are not an active participant in this room', 403);
    }
    if (!MODERATOR_ROLES.includes(participant.role)) {
      return errorResponse(res, 'Only hosts and moderators can lock/unlock seats', 403);
    }

    const room = await prisma.voiceRoom.findUnique({
      where: { id: roomId },
      select: { lockedSeats: true }
    });
    if (!room) return errorResponse(res, 'Room not found', 404);

    const currentLocked = Array.isArray(room.lockedSeats) ? room.lockedSeats : [];
    let newLocked;
    const idx = currentLocked.indexOf(seatIndex);
    let locked;
    if (idx >= 0) {
      // Already locked — unlock it
      newLocked = currentLocked.filter(s => s !== seatIndex);
      locked = false;
    } else {
      // Not locked — lock it
      newLocked = [...currentLocked, seatIndex].sort((a, b) => a - b);
      locked = true;
    }

    await prisma.voiceRoom.update({
      where: { id: roomId },
      data: { lockedSeats: newLocked, updatedAt: new Date() }
    });

    await safeDeleteCache(roomCacheKey(roomId));

    const io = getIo();
    if (io) {
      io.to(`voice:${roomId}`).emit('voice:seat_lock_changed', {
        roomId, seatIndex, locked, lockedSeats: newLocked, changedBy: userId
      });
    }

    return successResponse(res, { seatIndex, locked, lockedSeats: newLocked });
  } catch (error) { next(error); }
}

// --- GRAB MIC ----------------------------------------------------------------
// AUTHORITATIVE SEAT ASSIGNMENT:
//   seatNumber is now the single source of truth for a participant's stage seat.
//   grabMic assigns a seatNumber atomically; clients render directly from it.
//
// HOST RULES:
//   - HOST can grab any available seat (lowest available, prefers Seat 1 if free)
//   - HOST MUST WAIT when stage is full — no automatic eviction of any participant
//   - When stage is full, HOST is placed in the queue like everyone else
//
// MODERATOR RULES:
//   - MOD follows the same queue rules as normal users when open-mic is OFF
//   - When open-mic is ON, MOD can grab any available seat (lowest available)
//   - MOD does NOT automatically get Seat 1 — they get the lowest free seat
//   - To get Seat 1, MOD must: drop current seat → request Seat 1 explicitly
//     (future: add a dedicated "claim seat 1" endpoint; for now MOD drops + re-grabs)
//
// SEAT STABILITY:
//   No participant is auto-moved or evicted when another joins.
//   Seats remain where they are until explicitly changed.
async function grabMic(req, res, next) {
  try {
    const { id: roomId } = req.params;
    const userId = req.user.id;
    const { findAvailableSeat, assignSeat, countOnStage } = require('../utils/voiceSeat');

    // ── 1. Validate room ──────────────────────────────────────────────────
    const room = await prisma.voiceRoom.findUnique({
      where: { id: roomId },
      select: { status: true, deletedAt: true, isOpenMic: true, micLocked: true, maxSpeakers: true, hostId: true, allMuted: true }  // DEF-002: include allMuted
    });
    if (!room || room.deletedAt) return errorResponse(res, 'Room not found', 404);
    if (room.status === 'ENDED') return errorResponse(res, 'This room has been archived', 400);

    // ── 2. Validate participant ───────────────────────────────────────────
    // PH24C-006 FIX: Add wasKicked and isBanned (via VRM) to the raw SQL SELECT.
    // Defense-in-depth: a kicked or banned user must not be able to grab the mic
    // even if they somehow remain active (e.g. race between kick and grabMic).
    const rawParticipant = await prisma.$queryRaw`
      SELECT vp.id, vp.roomId, vp.userId, vp.role, vp.isMuted, vp.mutedByModerator,
             vp.handRaised, vp.handRaisedAt, vp.seatNumber, vp.isPinned, vp.isActive,
             vp.wasKicked,
             COALESCE(vrm.isBanned, 0) AS isBanned
      FROM voice_participants vp
      LEFT JOIN voice_room_members vrm
        ON vrm.roomId = vp.roomId AND vrm.userId = vp.userId
      WHERE vp.roomId = ${roomId} AND vp.userId = ${userId}
      LIMIT 1
    `;
    const participant = rawParticipant[0] ?? null;
    if (!participant || !participant.isActive) {
      return errorResponse(res, 'You are not in this room', 400);
    }

    // Convert MySQL tinyint booleans
    participant.isMuted        = Boolean(participant.isMuted);
    participant.handRaised     = Boolean(participant.handRaised);
    participant.isActive       = Boolean(participant.isActive);
    participant.wasKicked      = Boolean(participant.wasKicked);
    participant.isBanned       = Boolean(participant.isBanned);

    // PH24C-006: Defense-in-depth checks — kicked/banned users cannot take the stage.
    if (participant.wasKicked) {
      return errorResponse(res, 'You have been removed from this room', 403);
    }
    if (participant.isBanned) {
      return errorResponse(res, 'You are banned from this room', 403);
    }

    const isPrivileged = MODERATOR_ROLES.includes(participant.role); // HOST or MOD
    const isHost = participant.role === VOICE_ROLES.HOST;

    // ── 3. Check micLocked ────────────────────────────────────────────────
    if (room.micLocked && !isPrivileged) {
      return errorResponse(res, 'The mic is locked — no new speakers can join the stage', 403);
    }

    // ── 4. Already on stage? (has a seatNumber) ────────────────────────────
    if (participant.seatNumber != null) {
      return successResponse(res, {
        role: participant.role,
        isMuted: participant.isMuted,
        seatNumber: Number(participant.seatNumber)
      }, 'Already on stage');
    }

    // ── 5. Open-mic OFF path (non-HOST/MOD participants must queue) ──────────
    // FIX-002: MODERATOR is privileged — they bypass the open-mic gate like HOST.
    // A MOD should be able to take a seat regardless of isOpenMic state.
    if (!isPrivileged && !room.isOpenMic) {
      if (participant.handRaised) {
        return successResponse(res, { queued: true, role: participant.role, queueReason: 'OPEN_MIC_OFF' }, 'Already in the queue');
      }
      // Enqueue the user
      const { enqueue: enq } = require('../utils/voiceQueue');
      const { isRedisReady } = require('../utils/redis');
      let position = 1;
      if (isRedisReady()) {
        try {
          position = await enq(roomId, {
            id: userId,
            firstName: req.user.firstName,
            lastName:  req.user.lastName,
            avatarUrl: req.user.avatarUrl,
          });
        } catch (enqErr) {
          logger.warn(`[grabMic] Redis enqueue failed: ${enqErr.message}`);
        }
      }
      await prisma.$executeRaw`
        UPDATE voice_participants
        SET handRaised = 1, handRaisedAt = NOW(), updatedAt = NOW()
        WHERE roomId = ${roomId} AND userId = ${userId}
      `;
      await safeDeleteCache(roomCacheKey(roomId));
      const io0 = getIo();
      if (io0) {
        io0.to(`voice:${roomId}`).emit('voice:hand_raised', {
          roomId, userId, raised: true,
          firstName: req.user.firstName,
          lastName:  req.user.lastName,
          avatarUrl: req.user.avatarUrl,
          position,
          handRaisedAt: new Date().toISOString(), // FIX: server timestamp for FIFO order
        });
        io0.to(`user:${userId}`).emit('voice:queue_position', { roomId, position });
      }
      // FIX: broadcastQueue was missing from grabMic's open-mic-OFF path.
      // Without it, voice:queue_updated is never emitted when users join the
      // queue via grabMic, so speakerQueue store is never updated.
      const { broadcastQueue: bq } = require('../controllers/voice-queue.controller');
      await bq(roomId).catch(err => logger.warn(`[grabMic] broadcastQueue failed: ${err.message}`));
      return successResponse(res, { queued: true, role: 'AUDIENCE', position, queueReason: 'OPEN_MIC_OFF' }, `You are #${position} in the queue`);
    }

    // ── 6. Atomic seat assignment ──────────────────────────────────────────
    // Find an available seat BEFORE the transaction so we can fail early.
    // Seat assignment for HOST/MOD: prefers Seat 1 if available.
    // Seat assignment for SPEAKER: lowest available seat (skips Seat 1).
    const preferredSeatRole = isHost ? 'HOST' : (participant.role === 'MODERATOR' ? 'MODERATOR' : 'SPEAKER');
    const cap = room.maxSpeakers || 12;

    let assignedSeat = null;
    let grabAllMuted = false; // GAP-E2 FIX: declared in outer scope so it's accessible after the transaction
    let updatedRole = participant.role;
    let lastQueueDetail = null; // NO_ELIGIBLE_SEAT diagnostics for client toast

    try {
      await prisma.$transaction(async (tx) => {
        // Re-read state inside transaction (TOCTOU protection)
        const [curr] = await tx.$queryRaw`
          SELECT role, isMuted, seatNumber, isActive
          FROM voice_participants
          WHERE roomId = ${roomId} AND userId = ${userId}
          LIMIT 1
        `;
        if (!curr || !curr.isActive) {
          const e = new Error('No longer in the room'); e.statusCode = 400; throw e;
        }
        if (curr.seatNumber != null) {
          // Already seated — idempotent
          assignedSeat = Number(curr.seatNumber);
          updatedRole = curr.role;
          return;
        }

        // Re-check micLocked, isOpenMic, and allMuted inside tx (DEF-002 + open-mic race)
        const [rm] = await tx.$queryRaw`
          SELECT micLocked, isOpenMic, maxSpeakers, allMuted, lockedSeats FROM voice_rooms WHERE id = ${roomId} LIMIT 1
        `;
        if (rm?.micLocked && !isPrivileged) {
          const e = new Error('The mic is locked'); e.statusCode = 403; throw e;
        }
        // Host may have turned Free Stage OFF after the outer read — re-queue as OPEN_MIC_OFF.
        // Only enforce when the column is present (MySQL tinyint 0/1 or boolean). Missing
        // field must not force-queue (outer gate already passed; keeps mocks/compat safe).
        if (!isPrivileged && rm != null && rm.isOpenMic != null && !Number(rm.isOpenMic)) {
          const e = new Error('OPEN_MIC_OFF'); e.statusCode = 0; throw e;
        }

        // Find lowest available seat inside transaction (authoritative)
        const occupiedRows = await tx.$queryRaw`
          SELECT seatNumber FROM voice_participants
          WHERE roomId = ${roomId} AND isActive = 1 AND seatNumber IS NOT NULL
        `;
        const occupiedSet = new Set(occupiedRows.map(r => Number(r.seatNumber)));
        const maxSp = Number(rm?.maxSpeakers ?? cap);

        // FIX-001: locked seats block new occupants (lockedSeats stored as 0-based indices → 1-based)
        let _lockedSeats = rm?.lockedSeats;
        if (typeof _lockedSeats === 'string') { try { _lockedSeats = JSON.parse(_lockedSeats); } catch { _lockedSeats = []; } }
        const lockedArr = Array.isArray(_lockedSeats) ? _lockedSeats : [];
        const lockedSet = new Set(lockedArr.map(s => s + 1));

        // Find lowest free seat respecting Seat 1 eligibility
        let seat = null;
        const canTakeSeat1 = MODERATOR_ROLES.includes(curr.role) || curr.role === 'HOST';
        for (let s = 1; s <= maxSp; s++) {
          if (occupiedSet.has(s)) continue;
          if (lockedSet.has(s)) continue; // FIX-001: skip locked seats
          if (s === 1 && !canTakeSeat1) continue; // Seat 1 = HOST/MOD only
          seat = s;
          break;
        }

        if (seat === null) {
          // No SPEAKER-eligible unlocked seat (may still look "empty" if only Seat 1 is free).
          lastQueueDetail = {
            lockedSeats: lockedArr,
            occupiedSeats: [...occupiedSet],
            seat1Reserved: !canTakeSeat1 && !occupiedSet.has(1),
          };
          const e = new Error('NO_ELIGIBLE_SEAT'); e.statusCode = 0; throw e;
        }

        // Determine final role
        const newRole = MODERATOR_ROLES.includes(curr.role) ? curr.role : 'SPEAKER';
        updatedRole = newRole;
        assignedSeat = seat;

        // DEF-002: HOST/MOD are exempt from allMuted (isPrivileged=true means isMuted stays 0).
        // AUDIENCE→SPEAKER promotion respects the room-wide mute policy.
        grabAllMuted = Boolean(rm?.allMuted); // GAP-E2: assign to outer-scope var (accessible after tx)
        // SFU-01-SQL FIX: seat allocation must NEVER write mutedByModerator.
        // A disciplinary lock may only be cleared by the authorized moderator unmute
        // (toggleMute mod path, WHERE mutedByModerator: true). isMuted is forced to 1
        // whenever a moderator lock is present so the seated state is consistent with it.
        if (MODERATOR_ROLES.includes(curr.role)) {
          // HOST/MOD: stay same role, go on stage.
          // A HOST can never carry a lock (mod mute 403s on HOST, voice.controller.js:1259),
          // but a MODERATOR can — seat them muted in that case.
          await tx.$executeRaw`
            UPDATE voice_participants
            SET seatNumber = ${seat},
                isMuted = IF(mutedByModerator, 1, 0),
                handRaised = 0, handRaisedAt = NULL, updatedAt = NOW()
            WHERE roomId = ${roomId} AND userId = ${userId}
          `;
        } else {
          // AUDIENCE → SPEAKER: respect allMuted policy AND any pre-existing moderator lock
          await tx.$executeRaw`
            UPDATE voice_participants
            SET seatNumber = ${seat},
                role = 'SPEAKER',
                isMuted = IF(mutedByModerator, 1, ${grabAllMuted ? 1 : 0}),
                handRaised = 0, handRaisedAt = NULL, updatedAt = NOW()
            WHERE roomId = ${roomId} AND userId = ${userId}
          `;
        }
      });
    } catch (txErr) {
      if (txErr.statusCode === 0) {
        // OPEN_MIC_OFF (in-tx) or NO_ELIGIBLE_SEAT — enqueue (HTTP 200 contract)
        const queueReason = txErr.message === 'OPEN_MIC_OFF' ? 'OPEN_MIC_OFF' : 'NO_ELIGIBLE_SEAT';
        const { enqueue: enq } = require('../utils/voiceQueue');
        const { isRedisReady } = require('../utils/redis');
        let position = 1;
        if (isRedisReady()) {
          try {
            position = await enq(roomId, { id: userId, firstName: req.user.firstName, lastName: req.user.lastName, avatarUrl: req.user.avatarUrl });
          } catch {}
        }
        await prisma.$executeRaw`
          UPDATE voice_participants
          SET handRaised = 1, handRaisedAt = NOW(), updatedAt = NOW()
          WHERE roomId = ${roomId} AND userId = ${userId}
        `;
        await safeDeleteCache(roomCacheKey(roomId));
        const io = getIo();
        if (io) {
          io.to(`voice:${roomId}`).emit('voice:hand_raised', {
            roomId, userId, raised: true,
            firstName: req.user.firstName, lastName: req.user.lastName, avatarUrl: req.user.avatarUrl,
            handRaisedAt: new Date().toISOString(), // FIX: server timestamp for FIFO order
          });
        }
        // FIX: broadcastQueue was missing from grabMic's stage-full path.
        // Without it, voice:queue_updated is never emitted when users are queued
        // because the stage is full, so speakerQueue store is never updated.
        try {
          const { broadcastQueue: bq2 } = require('../controllers/voice-queue.controller');
          await bq2(roomId);
        } catch (bqErr) {
          logger.warn(`[grabMic:stage-full] broadcastQueue failed: ${bqErr.message}`);
        }
        const msg = queueReason === 'OPEN_MIC_OFF'
          ? 'Free Stage is off — you have been added to the queue'
          : 'No eligible speaker seat — you have been added to the queue';
        return successResponse(res, {
          queued: true,
          role: participant.role,
          position,
          queueReason,
          ...(lastQueueDetail ? { queueDetail: lastQueueDetail } : {}),
        }, msg);
      }
      if (txErr.statusCode) return errorResponse(res, txErr.message, txErr.statusCode);

      // SEAT RACE PROTECTION: MySQL unique constraint violation (P2002 / ER_DUP_ENTRY error code 1062)
      // means two concurrent requests tried to assign the same seatNumber.
      // The DB constraint prevented the duplicate — this user lost the race.
      // Treat it as a transient "seat taken" and enqueue them instead of returning 500.
      const isDupSeat = txErr.code === 'P2002' ||
        (txErr.message && (txErr.message.includes('Duplicate entry') || txErr.message.includes('ER_DUP_ENTRY') || txErr.message.includes('voice_participants_roomId_seatNumber_key')));
      if (isDupSeat) {
        logger.warn(`[grabMic] Seat race detected for userId=${userId} in room=${roomId} — seat was taken concurrently. Queuing user.`);
        try {
          const { enqueue: enq2 } = require('../utils/voiceQueue');
          const { isRedisReady: irr } = require('../utils/redis');
          if (irr()) await enq2(roomId, { id: userId, firstName: req.user.firstName, lastName: req.user.lastName, avatarUrl: req.user.avatarUrl }).catch(() => {});
          await prisma.$executeRaw`
            UPDATE voice_participants
            SET handRaised = 1, handRaisedAt = NOW(), updatedAt = NOW()
            WHERE roomId = ${roomId} AND userId = ${userId}
          `;
          await safeDeleteCache(roomCacheKey(roomId));
        } catch { /* non-fatal */ }
        return successResponse(res, { queued: true, role: participant.role, queueReason: 'SEAT_RACE' }, 'Stage seat was just taken — added to queue');
      }

      throw txErr;
    }

    await safeDeleteCache(roomCacheKey(roomId));

    // SFU-01-B FIX: grant publishing only when the post-commit DB state authorizes it.
    // Reads are OUTSIDE the (already committed) transaction — fresh state, no locks held.
    let grabSfuCanPublish = false;   // conservative default: no grant
    let grabSeatedIsMuted = true;    // actual seated mute state for broadcasts/response
    try {
      const [freshParticipant, freshRoom] = await Promise.all([
        prisma.voiceParticipant.findUnique({
          where: { roomId_userId: { roomId, userId } },
          select: { role: true, isActive: true, isMuted: true,
                    mutedByModerator: true, seatNumber: true },
        }),
        prisma.voiceRoom.findUnique({
          where: { id: roomId },
          select: { micLocked: true, allMuted: true },
        }),
      ]);
      if (freshParticipant && freshRoom) {
        grabSeatedIsMuted = Boolean(freshParticipant.isMuted);
        const grabPerm = getVoiceAudioPermission({
          participant: {
            role: freshParticipant.role,
            isActive: freshParticipant.isActive,
            isMuted: freshParticipant.isMuted,
            mutedByModerator: freshParticipant.mutedByModerator,
            seatNumber: freshParticipant.seatNumber,
          },
          room: freshRoom,
        });
        grabSfuCanPublish = grabPerm.canPublishAudio;
      }
    } catch (permErr) {
      // Read failure → conservative no-grant. Participant recovers capability
      // via Turn On Mic (PATCH self-unmute), which re-runs the full gate.
      logger.warn(`[voice:grab-mic] post-commit permission read failed: ${permErr?.message}`);
    }

    if (grabSfuCanPublish) {
      // Only the legitimate case fires: seated, unmuted, no moderator lock,
      // not micLocked (or privileged), not allMuted (or privileged).
      sfuRevokePublish(roomId, userId, true, '[voice:grab-mic]')
        .then(r => { if (r && !r.enforced) logger.warn('[voice:grab-mic] SFU enforcement gap', { roomId, userId, reason: r.reason }); })
        .catch(err => { logger.warn(`[voice:grab-mic] sfuRevokePublish failed: ${err?.message || err}`); });
    } else {
      // Defensive: if any stale SFU state exists (e.g. re-grab after lock), force it false.
      sfuRevokePublish(roomId, userId, false, '[voice:grab-mic]')
        .then(r => { if (r && !r.enforced) logger.warn('[voice:grab-mic] SFU enforcement gap', { roomId, userId, reason: r.reason }); })
        .catch(err => { logger.warn(`[voice:grab-mic] sfuRevokePublish failed: ${err?.message || err}`); });
    }

    // ── 7. Broadcast ──────────────────────────────────────────────────────
    const io = getIo();
    if (io) {
      // Broadcast role + seat assignment to all room participants
      io.to(`voice:${roomId}`).emit('voice:mic_grabbed', {
        roomId, userId,
        firstName: req.user.firstName,
        lastName:  req.user.lastName,
        avatarUrl: req.user.avatarUrl,
        seatNumber: assignedSeat,
      });
      io.to(`voice:${roomId}`).emit('voice:role_changed', {
        roomId, userId, role: updatedRole, seatNumber: assignedSeat
      });
      io.to(`voice:${roomId}`).emit('voice:mute_changed', {
        // SFU-01-SQL FIX: emit the ACTUAL post-commit isMuted (accounts for both
        // allMuted policy and a preserved moderator lock), not the grabAllMuted shorthand.
        roomId, userId, isMuted: grabSeatedIsMuted
      });

      // Authoritative stage state broadcast — clients reconcile from this
      try {
        const stageRows = await prisma.$queryRaw`
          SELECT vp.userId, vp.role, vp.isMuted, vp.seatNumber, vp.isPinned,
                 vp.handRaised, vp.mutedByModerator, vp.joinedAt,
                 u.firstName, u.lastName, u.avatarUrl
          FROM voice_participants vp
          LEFT JOIN users u ON u.id = vp.userId
          WHERE vp.roomId = ${roomId} AND vp.isActive = 1
          ORDER BY vp.role ASC, vp.joinedAt ASC
        `;
        io.to(`voice:${roomId}`).emit('voice:stage_state', {
          roomId,
          stageParticipants: stageRows.map(r => ({
            userId:           r.userId,
            role:             r.role,
            isMuted:          Boolean(r.isMuted),
            seatNumber:       r.seatNumber != null ? Number(r.seatNumber) : null,
            isPinned:         Boolean(r.isPinned),
            handRaised:       Boolean(r.handRaised),
            mutedByModerator: Boolean(r.mutedByModerator),
            joinedAt:         r.joinedAt,
            firstName:        r.firstName ?? null,
            lastName:         r.lastName ?? null,
            avatarUrl:        r.avatarUrl ?? null,
          })),
          stageCount: stageRows.length,
          stateVersion: await getNextStageVersion(roomId).catch(() => 0),
        });
      } catch (stageErr) {
        logger.warn(`[grabMic] voice:stage_state broadcast failed: ${stageErr.message}`);
      }
    }

    return successResponse(res, { role: updatedRole, isMuted: grabSeatedIsMuted, seatNumber: assignedSeat }, 'You are now on stage');
  } catch (error) { next(error); }
}

// --- DROP MIC ----------------------------------------------------------------
// SPEAKER or HOST/MOD voluntarily leaves the stage (releases their seatNumber).
// HOST/MOD: seatNumber=null, isMuted=true (stays in room, retains moderation authority).
// SPEAKER: seatNumber=null, role=AUDIENCE.
// A freed seat triggers autoPromoteNext to fill it from the queue.
async function dropMic(req, res, next) {
  try {
    const { id: roomId } = req.params;
    const userId = req.user.id;

    const participant = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId, userId } }
    });
    if (!participant || !participant.isActive) {
      return errorResponse(res, 'You are not in this room', 400);
    }

    const isPrivileged = MODERATOR_ROLES.includes(participant.role);
    const isSpeaker = participant.role === VOICE_ROLES.SPEAKER;

    // SEAT-BASED GUARD FIX: also allow drop-mic when seatNumber IS NOT NULL.
    // The role-only check fails if role was transiently set to AUDIENCE (e.g.
    // during the non-atomic window of a concurrent removeModerator call) while
    // the participant still holds a seat. Anyone with a seat is "on stage" and
    // must be able to voluntarily release it.
    // participant.seatNumber is already available from the findUnique above —
    // no second DB round-trip needed.
    const hasSeat = participant.seatNumber != null;

    if (!isPrivileged && !isSpeaker && !hasSeat) {
      return errorResponse(res, 'You are not currently on stage', 400);
    }

    if (isPrivileged) {
      // HOST/MOD: release seat → go to audience, keep role
      // They retain full moderation authority while in audience.
      await prisma.$executeRaw`
        UPDATE voice_participants
        SET seatNumber = NULL, isMuted = 1, updatedAt = NOW()
        WHERE roomId = ${roomId} AND userId = ${userId}
      `;
    } else {
      // SPEAKER: release seat → demote to AUDIENCE
      await prisma.$executeRaw`
        UPDATE voice_participants
        SET seatNumber = NULL, role = 'AUDIENCE', isMuted = 1, updatedAt = NOW()
        WHERE roomId = ${roomId} AND userId = ${userId}
      `;
    }

    await safeDeleteCache(roomCacheKey(roomId));

    // MUTE-FIX-003: Revoke SFU canPublish on dropMic so the participant cannot
    // continue publishing audio with their existing token after dropping from stage.
    // Best-effort — DB state change (seatNumber=NULL, isMuted=true) always persists.
    sfuRevokePublish(roomId, userId, false, '[voice:drop-mic]')
      .then(r => { if (r && !r.enforced) logger.warn('[voice:drop-mic] SFU enforcement gap', { roomId, userId, reason: r.reason }); })
      .catch(err => { logger.warn(`[voice:drop-mic] sfuRevokePublish failed: ${err?.message || err}`); });

    const io = getIo();
    if (io) {
      // RT-FIX-7: HOST/MOD drop-mic must emit voice:role_changed (with seatNumber: null)
      // in addition to voice:mute_changed. Previously HOST drop-mic only emitted
      // voice:mute_changed, so clients watching onRoleChanged never cleared the seat.
      // voice:mute_changed carries seatNumber: null for both HOST and SPEAKER paths,
      // which is correct — but web/RN onRoleChanged also checks role transition,
      // so emitting role_changed for the privileged case ensures both handlers fire.
      if (isPrivileged) {
        // HOST/MOD: role stays the same but seat is released — emit role_changed
        // so all clients' onRoleChanged fires and clears seatNumber via the
        // existing null-aware merge. seatNumber: null is explicit (authoritative).
        io.to(`voice:${roomId}`).emit('voice:role_changed', {
          roomId, userId, role: participant.role, seatNumber: null
        });
        io.to(`user:${userId}`).emit('voice:your_role_changed', {
          roomId, userId, role: participant.role, seatNumber: null
        });
      } else {
        // Broadcast seat release with explicit seatNumber=null
        io.to(`voice:${roomId}`).emit('voice:role_changed', {
          roomId, userId, role: VOICE_ROLES.AUDIENCE, seatNumber: null
        });
        io.to(`user:${userId}`).emit('voice:your_role_changed', {
          roomId, userId, role: VOICE_ROLES.AUDIENCE, seatNumber: null
        });
      }
      io.to(`voice:${roomId}`).emit('voice:mute_changed', {
        roomId, userId, isMuted: true, seatNumber: null
      });

      // RT-FIX-9: Broadcast authoritative stage snapshot after drop-mic so all
      // clients fully reconcile the seat grid. This is the same reconciliation
      // used by grabMic and _promoteUser — it eliminates the race where
      // voice:role_changed and voice:mute_changed arrive out of order.
      try {
        const stageRows = await prisma.$queryRaw`
          SELECT vp.userId, vp.role, vp.isMuted, vp.seatNumber, vp.isPinned,
                 vp.handRaised, vp.mutedByModerator, vp.joinedAt,
                 u.firstName, u.lastName, u.avatarUrl
          FROM voice_participants vp
          LEFT JOIN users u ON u.id = vp.userId
          WHERE vp.roomId = ${roomId} AND vp.isActive = 1
          ORDER BY vp.role ASC, vp.joinedAt ASC
        `;
        io.to(`voice:${roomId}`).emit('voice:stage_state', {
          roomId,
          stageParticipants: stageRows.map(r => ({
            userId:           r.userId,
            role:             r.role,
            isMuted:          Boolean(r.isMuted),
            seatNumber:       r.seatNumber != null ? Number(r.seatNumber) : null,
            isPinned:         Boolean(r.isPinned),
            handRaised:       Boolean(r.handRaised),
            mutedByModerator: Boolean(r.mutedByModerator),
            joinedAt:         r.joinedAt,
            firstName:        r.firstName ?? null,
            lastName:         r.lastName ?? null,
            avatarUrl:        r.avatarUrl ?? null,
          })),
          stageCount: stageRows.length,
          stateVersion: await getNextStageVersion(roomId).catch(() => 0),
        });
      } catch { /* non-fatal */ }

      // Auto-promote next queued user since a seat was freed
      try { await autoPromoteNext(roomId, io); } catch {}
    }

    return successResponse(res, {
      role: isPrivileged ? participant.role : VOICE_ROLES.AUDIENCE,
      isMuted: true,
      seatNumber: null,
    }, 'Mic dropped');
  } catch (error) { next(error); }
}

// --- UPDATE ROOM -------------------------------------------------------------
// SA-FIX-02: SUPER_ADMIN cannot edit room without being host/moderator participant.
// Only HOST can edit all fields. MODERATOR can only edit chat/reaction settings.
async function updateRoom(req, res, next) {
  try {
    const { id: roomId } = req.params;
    const userId = req.user.id;
    const updates = req.body;

    const room = await prisma.voiceRoom.findUnique({ where: { id: roomId } });
    if (!room || room.deletedAt) return errorResponse(res, 'Room not found', 404);

    // SA-FIX-02: Check participant role — no SUPER_ADMIN bypass
    const participant = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId, userId } }
    });

    const isHost = room.hostId === userId && participant?.isActive;
    const isMod  = participant?.isActive && participant?.role === 'MODERATOR';

    if (!isHost && !isMod) {
      return errorResponse(res, 'Only the host or moderator can update room settings', 403);
    }

    // HOST can edit all allowed fields; MODERATOR can only edit chat/reaction settings
    // maxSpeakers is host-only: stage capacity is a room design decision, not a moderation setting
    const hostOnlyFields    = ['title', 'description', 'privacy', 'topic', 'coverEmoji', 'coverImageUrl', 'maxSpeakers'];
    const modAllowedFields  = ['commentsEnabled', 'slowMode', 'messageType', 'reactionsEnabled'];

    const data = {};
    for (const key of modAllowedFields) {
      if (updates[key] !== undefined) data[key] = updates[key];
    }
    if (isHost) {
      for (const key of hostOnlyFields) {
        if (updates[key] !== undefined) data[key] = updates[key];
      }
    } else {
      // MODERATOR trying to edit host-only field
      const attemptedHostOnly = hostOnlyFields.some(k => updates[k] !== undefined);
      if (attemptedHostOnly) {
        return errorResponse(res, 'Moderators can only edit chat and reaction settings', 403);
      }
    }

    if (Object.keys(data).length === 0) {
      return errorResponse(res, 'No valid fields to update', 400);
    }
    // Coerce maxSpeakers to integer — Zod already guarantees it, but explicit cast
    // guards against edge cases if middleware order ever changes.
    if (data.maxSpeakers !== undefined) {
      data.maxSpeakers = parseInt(data.maxSpeakers, 10);
    }
    data.updatedAt = new Date();

    let updated;
    if (data.maxSpeakers !== undefined) {
      // maxSpeakers change: acquire a row lock to guard against concurrent seat
      // assignments racing the capacity check (TOCTOU — same pattern as grabMic).
      try {
        updated = await prisma.$transaction(async (tx) => {
          const [txRoom] = await tx.$queryRaw`
            SELECT id, maxSpeakers, lockedSeats FROM voice_rooms
            WHERE id = ${roomId} FOR UPDATE LIMIT 1
          `;
          if (!txRoom) {
            const e = new Error('Room not found'); e.statusCode = 404; throw e;
          }

          const newMax = data.maxSpeakers;

          // Rule 2: reject if new capacity is below the occupied-seat count
          const [{ cnt }] = await tx.$queryRaw`
            SELECT COUNT(*) as cnt FROM voice_participants
            WHERE roomId = ${roomId} AND isActive = 1 AND seatNumber IS NOT NULL
          `;
          const occupiedCount = Number(cnt ?? 0);
          if (newMax < occupiedCount) {
            const e = new Error(
              `Cannot reduce capacity to ${newMax} — ${occupiedCount} seat${occupiedCount !== 1 ? 's are' : ' is'} currently occupied`
            );
            e.statusCode = 400; throw e;
          }

          // Rule 3: reject if any locked seat's 0-based index falls outside the new range
          let lockedArr = txRoom.lockedSeats;
          if (typeof lockedArr === 'string') {
            try { lockedArr = JSON.parse(lockedArr); } catch { lockedArr = []; }
          }
          if (!Array.isArray(lockedArr)) lockedArr = [];
          const outOfRange = lockedArr.filter(i => i >= newMax);
          if (outOfRange.length > 0) {
            const seatLabels = outOfRange.map(i => `Seat ${i + 1}`).join(', ');
            const e = new Error(
              `Cannot reduce capacity to ${newMax} — ${seatLabels} ${outOfRange.length === 1 ? 'is' : 'are'} locked. Unlock ${outOfRange.length === 1 ? 'it' : 'them'} first.`
            );
            e.statusCode = 400; throw e;
          }

          // All guards passed — perform the update atomically within the transaction
          return await tx.voiceRoom.update({ where: { id: roomId }, data });
        });
      } catch (txErr) {
        if (txErr.statusCode) return errorResponse(res, txErr.message, txErr.statusCode);
        throw txErr;
      }
    } else {
      // No maxSpeakers change — no row lock needed; use a plain ORM update
      updated = await prisma.voiceRoom.update({ where: { id: roomId }, data });
    }

    await invalidateRoomCache(roomId, null);

    const io = getIo();
    if (io) {
      io.to(`voice:${roomId}`).emit('voice:room_updated', {
        roomId,
        title:            updated.title,
        description:      updated.description,
        topic:            updated.topic,
        privacy:          updated.privacy,
        coverEmoji:       updated.coverEmoji,
        coverImageUrl:    updated.coverImageUrl,
        commentsEnabled:  updated.commentsEnabled,
        slowMode:         updated.slowMode,
        messageType:      updated.messageType,
        reactionsEnabled: updated.reactionsEnabled,
        maxSpeakers:      updated.maxSpeakers,
      });
    }

    return successResponse(res, updated, 'Room updated');
  } catch (error) { next(error); }
}

// --- DELETE ROOM (soft-delete) -----------------------------------------------
// SA-FIX-03: SUPER_ADMIN cannot delete a room they don't own.
// Only the HOST (room creator) can soft-delete their own room.
async function deleteRoom(req, res, next) {
  try {
    const { id: roomId } = req.params;
    const userId = req.user.id;

    const room = await prisma.voiceRoom.findUnique({ where: { id: roomId } });
    if (!room || room.deletedAt) return errorResponse(res, 'Room not found', 404);
    // SA-FIX-03: Only the HOST of the room can delete it — no SUPER_ADMIN bypass
    if (room.hostId !== userId) {
      return errorResponse(res, 'Only the host can delete this room', 403);
    }

    // FEAT-001 step 3: snapshot active participants BEFORE the transaction so
    // runSfuCleanup has their identities even after they are deactivated inside
    // the tx.  Mirror the endRoom/terminateVoiceRoom pattern.
    const participantSnapshot = await prisma.voiceParticipant.findMany({
      where: { roomId, isActive: true },
      select: { userId: true, joinedAt: true },
    });

    // INV-001-7C: wrap participant deactivation + soft-delete in a transaction with a row lock.
    // Lock order: voice_rooms FOR UPDATE → voice_participants (write) — matches joinRoom/endRoom.
    const deleteNow = new Date();
    let skipEvents = false;
    try {
      const txResult = await prisma.$transaction(
        async (tx) => {
          // 1. Acquire room row lock — serialize with concurrent join/end.
          await tx.$queryRaw`SELECT id FROM voice_rooms WHERE id = ${roomId} FOR UPDATE`;
          // 2. Recheck inside lock — concurrent endRoom may have already ENDED/deleted this room.
          const recheckRoom = await tx.voiceRoom.findUnique({
            where: { id: roomId },
            select: { deletedAt: true, status: true },
          });
          if (!recheckRoom || recheckRoom.deletedAt) {
            // Already soft-deleted — idempotent, nothing to do.
            return { skipEvents: true };
          }
          // 3. Deactivate participants — clear seatNumber to avoid stale @@unique constraint
          //    violations (mirrors terminateVoiceRoom in voiceRoomLifecycle.service.js).
          await tx.voiceParticipant.updateMany({
            where: { roomId, isActive: true },
            data: { isActive: false, leftAt: deleteNow, seatNumber: null },
          });
          // 4. Soft-delete and end room atomically.
          const wasAlreadyEnded = recheckRoom.status === STATUS.ENDED;
          await tx.voiceRoom.update({
            where: { id: roomId },
            data: { deletedAt: deleteNow, status: STATUS.ENDED, updatedAt: deleteNow },
          });
          return { skipEvents: wasAlreadyEnded };
        },
        { isolationLevel: require('@prisma/client').Prisma.TransactionIsolationLevel.ReadCommitted }
      );
      skipEvents = txResult?.skipEvents ?? false;
    } catch (txErr) {
      throw txErr;
    }

    // FEAT-001 step 3: post-commit SFU cleanup — best-effort, same pattern as endRoom.
    // Run regardless of skipEvents so a re-delete attempt also retries SFU cleanup.
    runSfuCleanup(roomId, participantSnapshot).catch((err) => {
      logger.warn(`[voice:deleteRoom] runSfuCleanup failed: ${err?.message || err}`);
    });

    if (!skipEvents) {
      try { await clearQueue(roomId); } catch {}
      await invalidateRoomCache(roomId, null);

      const io = getIo();
      if (io) io.to(`voice:${roomId}`).emit('voice:room_deleted', { roomId });

      broadcastLiveEnd('voice_room', roomId);
      voiceAudit(userId, 'ROOM_DELETED', roomId, {});
    } else {
      // Room was already ENDED or soft-deleted by a concurrent operation.
      // Only invalidate cache — do not emit duplicate events or duplicate audit.
      try { await clearQueue(roomId); } catch {}
      await invalidateRoomCache(roomId, null);
    }
    return successResponse(res, null, 'Room deleted');
  } catch (error) { next(error); }
}

// --- UPLOAD ROOM COVER -------------------------------------------------------
async function uploadRoomCover(req, res, next) {
  try {
    const { id: roomId } = req.params;
    const userId = req.user.id;

    const room = await prisma.voiceRoom.findUnique({ where: { id: roomId } });
    if (!room || room.deletedAt) return errorResponse(res, 'Room not found', 404);
    if (room.hostId !== userId) return errorResponse(res, 'Only the host can change the room cover', 403);

    if (!req.file) return errorResponse(res, 'No file uploaded', 400);

    // Build a unique filename and save to the 'covers' bucket folder
    const ext = (req.file.originalname || '').split('.').pop()?.toLowerCase() || 'jpg';
    const safeExt = ['jpg','jpeg','png','webp','gif'].includes(ext) ? ext : 'jpg';
    const filename = `${roomId}-${Date.now()}.${safeExt}`;
    const { url: filePath } = await saveFile(req.file.buffer, filename, req.file.mimetype, 'covers');

    await prisma.voiceRoom.update({
      where: { id: roomId },
      data: { coverImageUrl: filePath, updatedAt: new Date() }
    });

    await safeDeleteCache(roomCacheKey(roomId));

    const io = getIo();
    if (io) {
      io.to(`voice:${roomId}`).emit('voice:room_updated', { roomId, coverImageUrl: filePath });
    }

    return successResponse(res, { coverImageUrl: filePath }, 'Cover updated');
  } catch (error) { next(error); }
}

// --- GET MY ROOMS ------------------------------------------------------------
async function getMyRooms(req, res, next) {
  try {
    const userId = req.user.id;
    const rooms = await prisma.voiceRoom.findMany({
      where: { hostId: userId, deletedAt: null },
      include: {
        host: { select: { id: true, firstName: true, lastName: true, avatarUrl: true } },
        _count: { select: { participants: { where: { isActive: true } } } }
      },
      orderBy: { lastActivityAt: 'desc' },
      take: 20
    });
    return successResponse(res, rooms);
  } catch (error) { next(error); }
}

// --- GET SCHEDULED ROOMS -----------------------------------------------------
async function getScheduledRooms(req, res, next) {
  try {
    const rooms = await prisma.voiceRoom.findMany({
      where: { status: STATUS.SCHEDULED, deletedAt: null },
      include: {
        host: { select: { id: true, firstName: true, lastName: true, avatarUrl: true } },
        _count: { select: { participants: { where: { isActive: true } } } }
      },
      orderBy: { scheduledAt: 'asc' },
      take: 50
    });
    return successResponse(res, rooms);
  } catch (error) { next(error); }
}

// --- NOTIFY FOLLOWERS (private helper) ---------------------------------------
async function _notifyFollowersVoiceLive(room, roomId) {
  try {
    const followers = await prisma.follow.findMany({
      where: { followingId: room.hostId },
      select: { followerId: true },
      take: 500
    });
    if (followers.length === 0) return;
    await queueBulkNotifications(followers.map(f => ({
      userId:    f.followerId,
      type:      'VOICE_ROOM_LIVE',
      title:     `${room.title} is now live`,
      body:      'A host you follow started a voice room',
      data:      { roomId, type: 'voice_room_live' }
    })));
  } catch {}
}

// --- GET STAGE STATE ---------------------------------------------------------
// Returns the current authoritative stage snapshot for an active participant.
// Used by clients to pull state after a successful join or reconnect, providing
// a guaranteed-delivery alternative to the socket event that may be missed
// during the join race window.
async function getStageState(req, res, next) {
  try {
    const { id: roomId } = req.params;
    const userId = req.user.id;

    // Only active participants may fetch the stage state — prevents unauthorized
    // users from reading another room's participant data.
    const participant = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId, userId } },
    });
    if (!participant || !participant.isActive) {
      return errorResponse(res, 'You are not an active participant in this room', 403);
    }

    const stageRows = await prisma.$queryRaw`
      SELECT vp.userId, vp.role, vp.isMuted, vp.seatNumber, vp.isPinned,
             vp.handRaised, vp.mutedByModerator, vp.joinedAt,
             u.firstName, u.lastName, u.avatarUrl
      FROM voice_participants vp
      LEFT JOIN users u ON u.id = vp.userId
      WHERE vp.roomId = ${roomId} AND vp.isActive = 1
      ORDER BY vp.role ASC, vp.joinedAt ASC
    `;

    const stateVersion = await getCurrentStageVersion(roomId);

    return successResponse(res, {
      roomId,
      stageParticipants: stageRows.map(r => ({
        userId:           r.userId,
        role:             r.role,
        isMuted:          Boolean(r.isMuted),
        seatNumber:       r.seatNumber != null ? Number(r.seatNumber) : null,
        isPinned:         Boolean(r.isPinned),
        handRaised:       Boolean(r.handRaised),
        mutedByModerator: Boolean(r.mutedByModerator),
        joinedAt:         r.joinedAt,
        firstName:        r.firstName ?? null,
        lastName:         r.lastName ?? null,
        avatarUrl:        r.avatarUrl ?? null,
      })),
      stageCount: stageRows.length,
      stateVersion,
    }, 'Stage state');
  } catch (error) {
    next(error);
  }
}

// ─── MODULE EXPORTS ──────────────────────────────────────────────────────────
module.exports = {
  getRoomWithParticipants,
  listRooms,
  getRoom,
  searchRooms,
  createRoom,
  joinRoom,
  leaveRoom,
  endRoom,
  toggleMute,
  getMicStatus,
  raiseHand,
  promoteParticipant,
  kickParticipant,
  banParticipant,
  unbanParticipant,
  unkickParticipant,
  getMessages,
  sendMessage,
  deleteMessage,
  getHandQueue,
  toggleOpenMic,
  toggleMicLock,
  toggleSeatLock,
  grabMic,
  dropMic,
  updateRoom,
  deleteRoom,
  getMyRooms,
  getScheduledRooms,
  uploadRoomCover,
  getStageState,
};
