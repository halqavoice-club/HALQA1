/**
 * Direct Message Controller
 * ─────────────────────────────────────────────────────────────────────────────
 * 1-to-1 private chat between users.
 *
 * Friends-only enforcement:
 *   By default only friends can DM each other.
 *   Set ALLOW_DM_NON_FRIENDS=true in .env to allow anyone.
 *
 * Socket events emitted:
 *   dm:message        → receiver's personal room
 *   dm:delivered      → sender's personal room (when receiver is online)
 *   dm:read           → sender's personal room
 *   dm:typing_start   → receiver's personal room
 *   dm:typing_stop    → receiver's personal room
 *
 * Block enforcement policy (DM-BLK-001/002/003 remediation):
 *   checkBlock(userA, userB) performs a bidirectional userBlock lookup.
 *   - null    → no block; caller may proceed
 *   - record  → block confirmed; caller returns 403 / 404
 *   - throws  → DB failure; caller returns 503 — never interpreted as "no block"
 *
 *   This matches the fail-closed pattern already applied in post.controller.js,
 *   community.controller.js, and enforced by feed-block-enforcement.test.js (P1-04).
 */

'use strict';

const { v4: uuidv4 } = require('uuid');
const prisma = require('../utils/prisma');
const { getIo } = require('../sockets');
const { successResponse, errorResponse } = require('../utils/response');
const { sendPush } = require('../utils/push');
const { generateSignedUrl, extractKeyFromUrl, STORAGE_TYPE } = require('../utils/storage');
const logger = require('../utils/logger');

const ALLOW_NON_FRIENDS = process.env.ALLOW_DM_NON_FRIENDS === 'true';
const PAGE_SIZE = 30;

const USER_SELECT = {
  id: true, firstName: true, lastName: true, avatarUrl: true, bio: true
};

// ─── DM-BLK-001/002/003: Centralised fail-closed block verification ───────────
/**
 * Verify whether a block relationship exists between two users.
 *
 * Returns:
 *   null   — no block record found (normal, unblocked pair)
 *   object — a block record exists (either direction)
 *
 * Throws if the database query fails for any reason (connection error, missing
 * table, timeout, etc.). Callers MUST NOT catch and continue — the exception
 * propagates so callers can return HTTP 503, never HTTP 200/201/403.
 *
 * This deliberate non-catch is the core fix for DM-BLK-001/002/003:
 *   The previous code wrapped this query in try/catch with a fail-open comment.
 *   We now let errors propagate to the caller, which returns 503, ensuring that
 *   "unable to verify block status" is never treated as "no block exists".
 *
 * @param {string} userA
 * @param {string} userB
 * @returns {Promise<object|null>}
 */
async function checkBlock(userA, userB) {
  return prisma.userBlock.findFirst({
    where: {
      OR: [
        { blockerId: userA, blockedId: userB },
        { blockerId: userB, blockedId: userA },
      ]
    },
    select: { id: true }  // minimal projection — we only need existence
  });
}

// ─── DM-C-01 FIX: Media URL signing (fail-closed) ─────────────────────────────
// Same pattern as groupChat signGroupMediaUrl (commit 43c6143):
//   3600s TTL, pass-through for local storage, null on any failure.
// Never returns the raw unsigned R2/CDN URL as a fallback.
async function signDmMediaUrl(mediaUrl) {
  if (!mediaUrl) return mediaUrl;
  if (STORAGE_TYPE !== 'r2') return mediaUrl; // local dev — /uploads path, no signing
  try {
    const key = extractKeyFromUrl(mediaUrl);
    if (!key) {
      logger.warn('[dm] Cannot extract R2 key from mediaUrl — omitting from response');
      return null;
    }
    // 5-minute TTL to narrow the window during which a URL remains valid after
    // a block is established; clients refresh message history frequently.
    return await generateSignedUrl(key, 300);
  } catch (err) {
    logger.warn(`[dm] Failed to sign media URL: ${err.message}`);
    return null; // fail-closed: never return unsigned R2 URL
  }
}

/**
 * Sign mediaUrl AND thumbnail fields on every message in an array.
 * Shallow-copies each message — never mutates the DB record or the input.
 */
async function signDmMessageMediaUrls(messages) {
  return Promise.all(messages.map(async (m) => {
    if (!m.mediaUrl && !m.thumbnail) return m;
    const [signedMediaUrl, signedThumbnail] = await Promise.all([
      m.mediaUrl   ? signDmMediaUrl(m.mediaUrl)   : Promise.resolve(m.mediaUrl),
      m.thumbnail  ? signDmMediaUrl(m.thumbnail)  : Promise.resolve(m.thumbnail),
    ]);
    return { ...m, mediaUrl: signedMediaUrl, thumbnail: signedThumbnail };
  }));
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Canonical conversation key: smaller UUID first */
function convKey(a, b) {
  return a < b ? { userAId: a, userBId: b } : { userAId: b, userBId: a };
}

/** Get or create a conversation between two users */
async function getOrCreateConversation(userAId, userBId) {
  const key = convKey(userAId, userBId);
  return prisma.dmConversation.upsert({
    where:  { userAId_userBId: key },
    create: { id: uuidv4(), ...key },
    update: {}
  });
}

/** Check if two users are friends OR share a school via SchoolMembership (teachers ↔ students) */
async function areFriends(userA, userB) {
  if (ALLOW_NON_FRIENDS) return true;

  // SOC-P1-02 FIX: Use SchoolMembership.role for school-staff DM bypass.
  // The previous code checked User.role for TEACHER/SCHOOL_ADMIN/SUPER_ADMIN,
  // but the current dual-domain architecture stores Education roles exclusively
  // in SchoolMembership.role — User.role only holds MEMBER or SUPER_ADMIN.
  // A user invited as TEACHER has User.role = MEMBER (unchanged) but
  // SchoolMembership.role = TEACHER, so the old User.role check failed for them.
  // SUPER_ADMIN (platform admin) uses User.role = SUPER_ADMIN — kept as-is.
  const [uA, uB] = await Promise.all([
    prisma.user.findUnique({ where: { id: userA }, select: { role: true } }),
    prisma.user.findUnique({ where: { id: userB }, select: { role: true } }),
  ]);

  // ARCHITECTURE FIX (HALQA-ARCH-01):
  // SUPER_ADMIN is a platform-management role, NOT a social identity.
  // Platform admins must NOT have unrestricted DM access to all users.
  // A SUPER_ADMIN who needs to contact a user should use the announcement
  // system or a support channel — not the private DM system.
  //
  // If internal staff need to DM users, they should use their personal MEMBER
  // account (separate from their admin identity) which follows normal social rules.
  //
  // REMOVED: if (uA?.role === 'SUPER_ADMIN' || uB?.role === 'SUPER_ADMIN') return true

  // School-staff bypass via SchoolMembership: check if either user holds a staff
  // role (TEACHER or SCHOOL_ADMIN) in a school that both users share.
  // Both must belong to the same school with ACTIVE status.
  const staffMembershipRoles = ['TEACHER', 'SCHOOL_ADMIN'];
  const sharedStaffAccess = await prisma.schoolMembership.findFirst({
    where: {
      userId:   userA,
      status:   'ACTIVE',
      role:     { in: staffMembershipRoles },
      school: {
        memberships: {
          some: {
            userId: userB,
            status: 'ACTIVE',
          }
        }
      }
    },
    select: { id: true },
  }).catch(() => null);

  // Also check the reverse — userB might be the staff member
  const sharedStaffAccessReverse = sharedStaffAccess ? null : await prisma.schoolMembership.findFirst({
    where: {
      userId:   userB,
      status:   'ACTIVE',
      role:     { in: staffMembershipRoles },
      school: {
        memberships: {
          some: {
            userId: userA,
            status: 'ACTIVE',
          }
        }
      }
    },
    select: { id: true },
  }).catch(() => null);

  if (sharedStaffAccess || sharedStaffAccessReverse) return true;

  // Guardian ↔ their linked students — always allowed
  const isGuardianLink = await prisma.guardianStudent.findFirst({
    where: {
      OR: [
        { guardian: { userId: userA }, student: { userId: userB } },
        { guardian: { userId: userB }, student: { userId: userA } },
      ]
    }
  }).catch(() => null);
  if (isGuardianLink) return true;

  // Fallback: social friend request
  const fr = await prisma.friendRequest.findFirst({
    where: {
      status: 'ACCEPTED',
      OR: [
        { senderId: userA, receiverId: userB },
        { senderId: userB, receiverId: userA }
      ]
    }
  });
  return !!fr;
}

// ─── DM-I-01 FIX: reconcile unread counters on conversations list load ────────
// Derives actual unread count from live DB query and corrects the counter field
// if it has drifted by more than 0. Tolerance > 0 avoids unnecessary writes for
// the common exact case. Updates are non-fatal (counter drift is cosmetic).
async function reconcileUnread(meId, convId, isA) {
  try {
    const actual = await prisma.directMessage.count({
      where: {
        conversationId: convId,
        receiverId:     meId,
        status:         { not: 'READ' },
        deletedByReceiver: false,
      },
    });
    const conv = await prisma.dmConversation.findUnique({
      where:  { id: convId },
      select: { unreadA: true, unreadB: true },
    });
    if (!conv) return actual;
    const stored = isA ? conv.unreadA : conv.unreadB;
    if (stored !== actual) {
      await prisma.dmConversation.update({
        where: { id: convId },
        data:  isA ? { unreadA: actual } : { unreadB: actual },
      });
    }
    return actual;
  } catch (_) {
    return null; // reconcile failures are non-fatal
  }
}

// ─── GET /dm/conversations ────────────────────────────────────────────────────
async function getConversations(req, res, next) {
  try {
    const meId = req.user.id;

    const convs = await prisma.dmConversation.findMany({
      where: { OR: [{ userAId: meId }, { userBId: meId }] },
      include: {
        userA: { select: USER_SELECT },
        userB: { select: USER_SELECT },
      },
      orderBy: { lastMessageAt: 'desc' }
    });

    // DM-BLK-005 FIX: filter out conversations with blocked users.
    // Single batch query — O(1) regardless of conversation count.
    // Fail-closed: a DB error returns 503; we never silently expose blocked conversations.
    let blockRows;
    try {
      blockRows = await prisma.userBlock.findMany({
        where: { OR: [{ blockerId: meId }, { blockedId: meId }] },
        select: { blockerId: true, blockedId: true }
      });
    } catch (blkErr) {
      logger.error('[dm:getConversations] Block query failed — returning 503', {
        code: blkErr.code,
        meta: blkErr.meta,
      });
      return errorResponse(res, 'Service temporarily unavailable', 503);
    }
    const blockedSet = new Set();
    for (const row of blockRows) {
      if (row.blockerId === meId) blockedSet.add(row.blockedId);
      else blockedSet.add(row.blockerId);
    }
    const visibleConvs = convs.filter(c => {
      const otherId = c.userAId === meId ? c.userBId : c.userAId;
      return !blockedSet.has(otherId);
    });

    // DM-I-01: reconcile unread counters in parallel (eventual consistency)
    const reconciledCounts = await Promise.all(
      visibleConvs.map(c => reconcileUnread(meId, c.id, c.userAId === meId))
    );

    const result = visibleConvs.map((c, i) => {
      const other = c.userAId === meId ? c.userB : c.userA;
      // Use reconciled count if available, fall back to stored counter
      const unread = reconciledCounts[i] ?? (c.userAId === meId ? c.unreadA : c.unreadB);
      return {
        id:            c.id,
        other,
        lastMessage:   c.lastMessage,
        lastMessageAt: c.lastMessageAt,
        lastSenderId:  c.lastSenderId,
        unread,
        updatedAt:     c.updatedAt,
      };
    });

    return successResponse(res, result);
  } catch (err) { next(err); }
}

// ─── GET /dm/conversations/:userId/with ──────────────────────────────────────
// Get or create conversation with a specific user.
async function getOrStartConversation(req, res, next) {
  try {
    const meId     = req.user.id;
    const otherId  = req.params.userId;

    if (meId === otherId) return errorResponse(res, 'Cannot message yourself', 400);

    const other = await prisma.user.findUnique({ where: { id: otherId }, select: USER_SELECT });
    if (!other) return errorResponse(res, 'User not found', 404);

    if (!await areFriends(meId, otherId)) {
      return errorResponse(res, 'You can only message friends', 403);
    }

    // ── DM-BLK-001 FIX: fail-closed block check ───────────────────────────
    // checkBlock() propagates DB errors — never swallows them.
    // A lookup failure returns 503; it is never treated as "no block".
    // Previously this was wrapped in try/catch with fail-open behaviour.
    let blockRecord;
    try {
      blockRecord = await checkBlock(meId, otherId);
    } catch (blkErr) {
      logger.error('[dm:getOrStartConversation] Block check failed — returning 503', {
        code: blkErr.code,
        meta: blkErr.meta,
      });
      return errorResponse(res, 'Service temporarily unavailable', 503);
    }
    if (blockRecord) return errorResponse(res, 'Cannot message this user', 403);
    // ── end DM-BLK-001 ────────────────────────────────────────────────────

    const conv = await getOrCreateConversation(meId, otherId);
    return successResponse(res, { ...conv, other });
  } catch (err) { next(err); }
}

// ─── GET /dm/conversations/:convId/messages ───────────────────────────────────
async function getMessages(req, res, next) {
  try {
    const meId   = req.user.id;
    const convId = req.params.convId;
    const { before, limit = PAGE_SIZE } = req.query;

    // Verify membership
    const conv = await prisma.dmConversation.findUnique({ where: { id: convId } });
    if (!conv || (conv.userAId !== meId && conv.userBId !== meId)) {
      return errorResponse(res, 'Conversation not found', 404);
    }

    // ── DM-BLK-003 FIX: fail-closed block check before disclosing history ─
    // A blocked participant must not retrieve private message history.
    // Returns 404 (not 403) to avoid confirming a block relationship exists.
    // A lookup failure returns 503 — never treated as "no block".
    const otherId = conv.userAId === meId ? conv.userBId : conv.userAId;
    let blkRecord;
    try {
      blkRecord = await checkBlock(meId, otherId);
    } catch (blkErr) {
      logger.error('[dm:getMessages] Block check failed — returning 503', {
        code: blkErr.code,
        meta: blkErr.meta,
      });
      return errorResponse(res, 'Service temporarily unavailable', 503);
    }
    if (blkRecord) return errorResponse(res, 'Conversation not found', 404);
    // ── end DM-BLK-003 ────────────────────────────────────────────────────

    const where = {
      conversationId: convId,
      OR: [
        { senderId: meId,   deletedBySender:   false },
        { receiverId: meId, deletedByReceiver: false },
      ],
      ...(before && { createdAt: { lt: new Date(before) } })
    };

    const messages = await prisma.directMessage.findMany({
      where,
      include: {
        sender:    { select: USER_SELECT },
        replyTo:   { include: { sender: { select: USER_SELECT } } },
        reactions: { include: { user: { select: USER_SELECT } } },
      },
      orderBy: { createdAt: 'desc' },
      take: Math.min(parseInt(limit), 100)
    });

    // Mark undelivered messages as DELIVERED
    const undelivered = messages.filter(m => m.receiverId === meId && m.status === 'SENT');
    if (undelivered.length > 0) {
      const ids = undelivered.map(m => m.id);
      await prisma.directMessage.updateMany({
        where: { id: { in: ids } },
        data:  { status: 'DELIVERED', deliveredAt: new Date() }
      });
      const io = getIo();
      if (io) {
        const senderId = undelivered[0].senderId;
        // BUG-2 FIX: Include delivery timestamp so clients can store deliveredAt
        io.to(`user:${senderId}`).emit('dm:delivered', { convId, messageIds: ids, at: new Date().toISOString() });
      }
    }

    // Phase 5: batch-enrich VOICE_ROOM_SHARE messages with authoritative VoiceRoom data.
    // One query for all referenced rooms — no N+1 per message.
    const shareMessages = messages.filter(
      m => m.msgType === 'VOICE_ROOM_SHARE' && m.refEntityId
    );
    let voiceRoomMap = {};
    if (shareMessages.length > 0) {
      const roomIds = [...new Set(shareMessages.map(m => m.refEntityId))];
      const rooms = await prisma.voiceRoom.findMany({
        where: { id: { in: roomIds } },
        select: {
          id: true, title: true, coverEmoji: true, coverImageUrl: true,
          privacy: true, status: true, hostId: true, maxSpeakers: true,
        },
      });
      voiceRoomMap = Object.fromEntries(rooms.map(r => [r.id, r]));
    }

    // Attach voiceRoomData to each share message (null if room is unavailable — safe fallback)
    const enriched = messages.map(m => {
      if (m.msgType === 'VOICE_ROOM_SHARE' && m.refEntityId) {
        return { ...m, voiceRoomData: voiceRoomMap[m.refEntityId] ?? null };
      }
      return m;
    });

    // DM-C-01: sign mediaUrl + thumbnail on the HTTP response (shallow copy — DB record untouched)
    const signed = await signDmMessageMediaUrls(enriched);

    return successResponse(res, signed.reverse());
  } catch (err) { next(err); }
}

// ─── POST /dm/conversations/:convId/messages ──────────────────────────────────
async function sendMessage(req, res, next) {
  try {
    const meId   = req.user.id;
    const convId = req.params.convId;
    const {
      body, storyId, replyToId, clientMsgId,
      // Phase 4 media fields
      msgType = 'TEXT',
      mediaUrl, mimeType, fileSize, fileName, duration, width, height, thumbnail,
      // Phase 5: structured entity reference (VOICE_ROOM_SHARE)
      refEntityType, refEntityId,
    } = req.body;

    // Enforce allowed message types (includes VOICE_ROOM_SHARE and LIVE_CLASS_SHARE)
    const ALLOWED_TYPES = ['TEXT', 'IMAGE', 'VIDEO', 'GIF', 'VOICE', 'AUDIO', 'FILE', 'VOICE_ROOM_SHARE', 'LIVE_CLASS_SHARE'];
    if (!ALLOWED_TYPES.includes(msgType)) {
      return errorResponse(res, `Invalid msgType. Allowed: ${ALLOWED_TYPES.join(', ')}`, 400);
    }

    // ── VOICE_ROOM_SHARE: structured reference validation ─────────────────────
    if (msgType === 'VOICE_ROOM_SHARE') {
      if (!refEntityId || !refEntityId.trim()) {
        return errorResponse(res, 'refEntityId is required for VOICE_ROOM_SHARE messages', 400);
      }
      if (refEntityType !== 'VoiceRoom') {
        return errorResponse(res, 'refEntityType must be "VoiceRoom" for VOICE_ROOM_SHARE messages', 400);
      }
      const voiceRoom = await prisma.voiceRoom.findUnique({
        where: { id: refEntityId.trim() },
        select: { id: true, deletedAt: true },
      });
      if (!voiceRoom || voiceRoom.deletedAt) {
        return errorResponse(res, 'Voice Club room not found', 404);
      }
      // body is optional for VOICE_ROOM_SHARE (the room card is the content)

    // ── LIVE_CLASS_SHARE: live class / live stream reference validation ────────
    } else if (msgType === 'LIVE_CLASS_SHARE') {
      if (!refEntityId || !refEntityId.trim()) {
        return errorResponse(res, 'refEntityId is required for LIVE_CLASS_SHARE messages', 400);
      }
      if (refEntityType !== 'LiveClass') {
        return errorResponse(res, 'refEntityType must be "LiveClass" for LIVE_CLASS_SHARE messages', 400);
      }
      const liveClass = await prisma.$queryRawUnsafe(
        'SELECT id FROM live_classes WHERE id = ? AND deletedAt IS NULL LIMIT 1',
        refEntityId.trim()
      );
      if (!liveClass || liveClass.length === 0) {
        return errorResponse(res, 'Live class not found', 404);
      }
      // body is optional for LIVE_CLASS_SHARE
    } else {
      // Non-share types: existing validation unchanged
      const isMediaMsg = msgType !== 'TEXT';
      if (!isMediaMsg && !body?.trim()) {
        return errorResponse(res, 'Message body required', 400);
      }
      if (isMediaMsg && !mediaUrl) {
        return errorResponse(res, 'mediaUrl required for media messages', 400);
      }
    }

    // Body length limit
    if (body && body.trim().length > 5000) {
      return errorResponse(res, 'Message too long (max 5000 chars)', 400);
    }

    const conv = await prisma.dmConversation.findUnique({ where: { id: convId } });
    if (!conv || (conv.userAId !== meId && conv.userBId !== meId)) {
      return errorResponse(res, 'Conversation not found', 404);
    }

    const receiverId = conv.userAId === meId ? conv.userBId : conv.userAId;

    // ── DM-BLK-002 FIX: fail-closed block check ───────────────────────────────
    // Removed the dangerous `let isBlocked = false` default pattern.
    // The previous code set isBlocked=false before the try{} and kept it false
    // on any exception, allowing a blocked user to send messages when the DB
    // was unreachable.
    //
    // Now: a lookup failure returns 503. Execution never reaches message.create
    // or io.emit after a failed block check.
    let blockRecord;
    try {
      blockRecord = await checkBlock(meId, receiverId);
    } catch (blkErr) {
      logger.error('[dm:sendMessage] Block check failed — returning 503', {
        code: blkErr.code,
        meta: blkErr.meta,
      });
      return errorResponse(res, 'Service temporarily unavailable', 503);
    }
    if (blockRecord) return errorResponse(res, 'Cannot send messages to this user', 403);
    // ── end DM-BLK-002 ────────────────────────────────────────────────────────

    // Friends-only check
    if (!await areFriends(meId, receiverId)) {
      return errorResponse(res, 'You can only message friends', 403);
    }

    // Validate replyToId belongs to this conversation
    if (replyToId) {
      const replyMsg = await prisma.directMessage.findUnique({ where: { id: replyToId } });
      if (!replyMsg || replyMsg.conversationId !== convId) {
        return errorResponse(res, 'Invalid replyToId', 400);
      }
    }

    // DM-I-02: idempotency — if clientMsgId already exists for this sender, return the existing message
    if (clientMsgId) {
      const existing = await prisma.directMessage.findFirst({
        where: { clientMsgId, senderId: meId },
        include: {
          sender:    { select: USER_SELECT },
          replyTo:   { include: { sender: { select: USER_SELECT } } },
          reactions: true,
        },
      });
      if (existing) {
        const signedExisting = (await signDmMessageMediaUrls([existing]))[0];
        return successResponse(res, signedExisting, 'Message sent', 200);
      }
    }

    // REM-H10: wrap message create + conversation snapshot update in a single
    // atomic transaction so a mid-write failure cannot leave the conversation
    // with a stale lastMessageAt or an incremented unread counter but no message.
    // Socket.IO emit fires AFTER the transaction commits (see below).
    const mediaPreview = {
      IMAGE: '📷 Photo', VIDEO: '🎥 Video', GIF: '🎞️ GIF',
      VOICE: '🎤 Voice message', AUDIO: '🎵 Audio', FILE: '📎 File',
      // Phase 5: stable generic preview — never stores room title
      VOICE_ROOM_SHARE: '🎙️ Voice Club',
    };
    const lastMessageText = body ? body.trim().slice(0, 100) : (mediaPreview[msgType] ?? '📎 Media');
    const isA = conv.userAId === meId;

    // WS5 / DM-CNC-01: concurrent sends to the same conversation can deadlock
    // (both transactions hold direct_messages index locks, then contend on the
    // dm_conversations row). Prisma surfaces this as P2034 ("write conflict or
    // a deadlock. Please retry your transaction"). Per Prisma's documented
    // guidance, retry the transaction a bounded number of times with a short
    // backoff. Only P2034 is retried — any other failure (including the
    // rollback scenarios) propagates unchanged.
    const runDmTransaction = async (attempt) => {
      try {
        return await prisma.$transaction(async (tx) => {
      const created = await tx.directMessage.create({
        data: {
          id:             uuidv4(),
          conversationId: convId,
          senderId:       meId,
          receiverId,
          body:           body ? body.trim() : null,
          msgType,
          mediaUrl:       mediaUrl || null,
          mimeType:       mimeType || null,
          fileSize:       fileSize ? parseInt(fileSize) : null,
          fileName:       fileName || null,
          duration:       duration ? parseInt(duration) : null,
          width:          width    ? parseInt(width)    : null,
          height:         height   ? parseInt(height)   : null,
          thumbnail:      thumbnail || null,
          // Phase 5: store the entity reference (null for all non-share types)
          refEntityType:  msgType === 'VOICE_ROOM_SHARE' ? 'VoiceRoom' : null,
          refEntityId:    msgType === 'VOICE_ROOM_SHARE' ? refEntityId.trim() : null,
          status:         'SENT',
          storyId:        storyId || null,
          replyToId:      replyToId || null,
          // DM-I-02: store client-provided idempotency key (null if not supplied)
          clientMsgId:    clientMsgId || null,
        },
        include: {
          sender:    { select: USER_SELECT },
          replyTo:   { include: { sender: { select: USER_SELECT } } },
          reactions: true,
          story:     storyId ? { select: { id: true, type: true, mediaUrl: true, text: true, thumbnail: true, authorId: true } } : false,
        }
      });

      await tx.dmConversation.update({
        where: { id: convId },
        data: {
          lastMessage:   lastMessageText,
          lastMessageAt: created.createdAt,
          lastSenderId:  meId,
          ...(isA ? { unreadB: { increment: 1 } } : { unreadA: { increment: 1 } })
        }
      });

      return created;
      });
      } catch (txErr) {
        if (txErr?.code === 'P2034' && attempt < 2) {
          await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
          return runDmTransaction(attempt + 1);
        }
        throw txErr;
      }
    };

    const message = await runDmTransaction(0);

    // Phase 5: attach authoritative VoiceRoom data for VOICE_ROOM_SHARE messages
    // (runs after transaction commit — read-only, no atomicity requirement)
    let fullMessage = { ...message };
    if (msgType === 'VOICE_ROOM_SHARE' && message.refEntityId) {
      const roomData = await prisma.voiceRoom.findUnique({
        where: { id: message.refEntityId },
        select: {
          id: true, title: true, coverEmoji: true, coverImageUrl: true,
          privacy: true, status: true, hostId: true, maxSpeakers: true,
        },
      });
      fullMessage.voiceRoomData = roomData ?? null;
    }

    // Emit to receiver via existing dm:message event (no new Socket.IO events)
    const io = getIo();
    if (io) {
      // Serialize createdAt to ISO string so clients always receive a string (not a Date object)
      // DM-C-01 (C2 pattern): sign mediaUrl/thumbnail on a SHALLOW COPY before emit —
      // the DB record (fullMessage) keeps the canonical unsigned URL.
      const [signedSocketMsg] = await signDmMessageMediaUrls([fullMessage]);
      const msgPayload = {
        ...fullMessage,
        // Apply signed URLs (may be null on failure — fail-closed)
        mediaUrl:  signedSocketMsg.mediaUrl,
        thumbnail: signedSocketMsg.thumbnail,
        createdAt: fullMessage.createdAt instanceof Date
          ? fullMessage.createdAt.toISOString()
          : fullMessage.createdAt,
        sender: { id: meId, firstName: req.user.firstName, lastName: req.user.lastName, avatarUrl: req.user.avatarUrl }
      };
      io.to(`user:${receiverId}`).emit('dm:message', { convId, message: msgPayload });

      const receiverSockets = await io.in(`user:${receiverId}`).fetchSockets();
      if (receiverSockets.length > 0) {
        await prisma.directMessage.update({
          where: { id: message.id },
          data:  { status: 'DELIVERED', deliveredAt: new Date() }
        });
        io.to(`user:${meId}`).emit('dm:delivered', { convId, messageIds: [message.id], at: new Date().toISOString() });
      } else {
        // Receiver is offline — send FCM push notification
        try {
          const receiver = await prisma.user.findUnique({
            where: { id: receiverId },
            select: { fcmToken: true, firstName: true, lastName: true }
          });
          if (receiver?.fcmToken) {
            const senderName = `${req.user.firstName} ${req.user.lastName}`.trim();
            const mediaPreviewMap = {
              IMAGE: '📷 Photo', VIDEO: '🎥 Video', GIF: '🎞️ GIF',
              VOICE: '🎤 Voice message', AUDIO: '🎵 Audio', FILE: '📎 File',
              VOICE_ROOM_SHARE: '🎙️ Voice Club',
            };
            const msgPreview = body
              ? (body.trim().length > 80 ? body.trim().slice(0, 80) + '…' : body.trim())
              : (mediaPreviewMap[msgType] ?? '📎 Media');
            await sendPush(receiver.fcmToken, {
              title: senderName,
              body:  msgPreview,
              type:  'DM',
              data:  { convId, messageId: message.id, senderId: meId },
            });
          }
        } catch (_) { /* push is non-fatal */ }
      }
    }

    // DM-C-01: sign mediaUrl/thumbnail for the HTTP response (shallow copy — DB record unchanged)
    const [signedHttpMsg] = await signDmMessageMediaUrls([fullMessage]);
    return successResponse(res, signedHttpMsg, 'Message sent', 201);
  } catch (err) { next(err); }
}

// ─── PATCH /dm/conversations/:convId/read ─────────────────────────────────────
async function markRead(req, res, next) {
  try {
    const meId   = req.user.id;
    const convId = req.params.convId;

    const conv = await prisma.dmConversation.findUnique({ where: { id: convId } });
    if (!conv || (conv.userAId !== meId && conv.userBId !== meId)) {
      return errorResponse(res, 'Conversation not found', 404);
    }

    const now = new Date();

    // Mark all unread messages from the other user as READ
    const updated = await prisma.directMessage.updateMany({
      where: {
        conversationId: convId,
        receiverId:     meId,
        status:         { not: 'READ' }
      },
      data: { status: 'READ', readAt: now }
    });

    // Reset unread counter for me — only when it is currently > 0 (DM-I-01:
    // avoids a pointless write on every markRead call; the value is already 0
    // after the first reset).
    const isA = conv.userAId === meId;
    const myUnread = isA ? conv.unreadA : conv.unreadB;
    if (myUnread > 0) {
      await prisma.dmConversation.update({
        where: { id: convId },
        data:  isA ? { unreadA: 0 } : { unreadB: 0 }
      });
    }

    // Notify sender that messages were read
    if (updated.count > 0) {
      const otherId = isA ? conv.userBId : conv.userAId;
      const io = getIo();
      if (io) {
        io.to(`user:${otherId}`).emit('dm:read', { convId, readBy: meId, readAt: now });
      }
    }

    return successResponse(res, { markedRead: updated.count });
  } catch (err) { next(err); }
}

// ─── DELETE /dm/messages/:msgId ───────────────────────────────────────────────
async function deleteMessage(req, res, next) {
  try {
    const meId  = req.user.id;
    const msgId = req.params.msgId;

    const msg = await prisma.directMessage.findUnique({ where: { id: msgId } });
    if (!msg) return errorResponse(res, 'Message not found', 404);
    if (msg.senderId !== meId && msg.receiverId !== meId) {
      return errorResponse(res, 'Not authorized', 403);
    }

    // Delete policy:
    // - Sender deletes own message → "delete for everyone": hidden from BOTH sender and receiver
    // - Receiver deletes a received message → "delete for me only": hidden only from receiver
    const updateData = msg.senderId === meId
      ? { deletedBySender: true, deletedByReceiver: true }  // sender: delete for everyone
      : { deletedByReceiver: true };                         // receiver: delete for me only

    await prisma.directMessage.update({
      where: { id: msgId },
      data: updateData,
    });

    // Emit real-time delete event so all participants' UIs update immediately
    const io = getIo();
    if (io) {
      // Notify the other participant's room
      const otherId = msg.senderId === meId ? msg.receiverId : msg.senderId;
      io.to(`user:${otherId}`).emit('dm:message_deleted', {
        convId: msg.conversationId,
        messageId: msgId,
        deletedBy: meId,
        // If sender deleted, other side should also remove it (delete for everyone)
        forEveryone: msg.senderId === meId,
      });
      // Also notify the deleter's own other sessions (multi-device)
      io.to(`user:${meId}`).emit('dm:message_deleted', {
        convId: msg.conversationId,
        messageId: msgId,
        deletedBy: meId,
        forEveryone: msg.senderId === meId,
      });
    }

    return successResponse(res, null, 'Message deleted');
  } catch (err) { next(err); }
}

// ─── PATCH /dm/messages/:msgId ───────────────────────────────────────────────
// CHAT-GAP-002 FIX: DM message editing.
// Only the sender can edit their own messages.
// Edits are time-limited: messages older than 15 minutes cannot be edited.
// An edited flag + editedAt timestamp is recorded for transparency.
async function editMessage(req, res, next) {
  try {
    const meId  = req.user.id;
    const msgId = req.params.msgId;
    const { body } = req.body;

    if (!body?.trim()) return errorResponse(res, 'Message body required', 400);
    if (body.trim().length > 5000) return errorResponse(res, 'Message too long (max 5000 chars)', 400);

    const msg = await prisma.directMessage.findUnique({ where: { id: msgId } });
    if (!msg) return errorResponse(res, 'Message not found', 404);

    // Only sender can edit
    if (msg.senderId !== meId) {
      return errorResponse(res, 'You can only edit your own messages', 403);
    }

    // Cannot edit deleted messages
    if (msg.deletedBySender) {
      return errorResponse(res, 'Cannot edit a deleted message', 400);
    }

    // 15-minute edit window
    const EDIT_WINDOW_MS = 15 * 60 * 1000;
    if (Date.now() - new Date(msg.createdAt).getTime() > EDIT_WINDOW_MS) {
      return errorResponse(res, 'Messages can only be edited within 15 minutes of sending', 400);
    }

    const updated = await prisma.directMessage.update({
      where: { id: msgId },
      data:  {
        body:     body.trim(),
        isEdited: true,
        editedAt: new Date(),
      },
      include: { sender: { select: USER_SELECT } }
    });

    // Notify receiver via socket so their UI updates in real-time
    const io = getIo();
    if (io) {
      // DM-C-01: sign mediaUrl in the edited message payload if mediaUrl is set
      // (shallow copy — the DB record keeps the canonical unsigned URL)
      const signedUpdated = (await signDmMessageMediaUrls([updated]))[0];
      io.to(`user:${msg.receiverId}`).emit('dm:message_edited', {
        convId:    msg.conversationId,
        messageId: msgId,
        newBody:   body.trim(),
        editedAt:  updated.editedAt,
        ...(signedUpdated?.mediaUrl ? { message: signedUpdated } : {}),
      });
    }

    return successResponse(res, updated, 'Message edited');
  } catch (err) { next(err); }
}

async function getUnreadCount(req, res, next) {
  try {
    const meId = req.user.id;

    const convs = await prisma.dmConversation.findMany({
      where: { OR: [{ userAId: meId }, { userBId: meId }] },
      select: { userAId: true, unreadA: true, unreadB: true }
    });

    const total = convs.reduce((sum, c) => {
      return sum + (c.userAId === meId ? c.unreadA : c.unreadB);
    }, 0);

    return successResponse(res, { total });
  } catch (err) { next(err); }
}

// ─── POST /dm/messages/:msgId/reactions ──────────────────────────────────────
// Toggle emoji reaction on a DM message. If already reacted with same emoji, remove it.
async function reactToMessage(req, res, next) {
  try {
    const meId  = req.user.id;
    const msgId = req.params.msgId;
    const { emoji } = req.body;

    if (!emoji) return errorResponse(res, 'Emoji required', 400);

    const msg = await prisma.directMessage.findUnique({ where: { id: msgId } });
    if (!msg) return errorResponse(res, 'Message not found', 404);

    // Only conversation participants can react
    const conv = await prisma.dmConversation.findUnique({ where: { id: msg.conversationId } });
    if (!conv || (conv.userAId !== meId && conv.userBId !== meId)) {
      return errorResponse(res, 'Not authorized', 403);
    }

    let existing = null;
    let reaction = null;
    let action   = 'added';

    try {
      existing = await prisma.dmReaction.findUnique({
        where: { messageId_userId_emoji: { messageId: msgId, userId: meId, emoji } }
      });

      if (existing) {
        action = 'removed';
        await prisma.dmReaction.delete({ where: { id: existing.id } });
      } else {
        reaction = await prisma.dmReaction.create({
          data: { id: uuidv4(), messageId: msgId, userId: meId, emoji },
          include: { user: { select: USER_SELECT } }
        });
      }
    } catch (dbErr) {
      // dm_reactions table doesn't exist yet — run: npx prisma migrate deploy
      return errorResponse(res, 'Reactions not available yet. Run: npx prisma migrate deploy', 503);
    }

    // Emit to both participants
    const io = getIo();
    if (io) {
      const otherId = conv.userAId === meId ? conv.userBId : conv.userAId;
      const payload = { convId: msg.conversationId, messageId: msgId, emoji, userId: meId, action, reaction };
      io.to(`user:${meId}`).emit('dm:reaction', payload);
      io.to(`user:${otherId}`).emit('dm:reaction', payload);
    }

    return successResponse(res, reaction, existing ? 'Reaction removed' : 'Reaction added');
  } catch (err) { next(err); }
}

// ─── GET /dm/conversations/:convId/search ─────────────────────────────────────
// Search messages within a conversation by text query.
// DM-BLK-003 (search path): same block gate as getMessages — a blocked participant
// must not search private message history. Uses the same fail-closed checkBlock().
async function searchMessages(req, res, next) {
  try {
    const meId   = req.user.id;
    const convId = req.params.convId;
    const { q, limit = 20 } = req.query;

    if (!q || q.trim().length < 1) return errorResponse(res, 'Query required', 400);

    const conv = await prisma.dmConversation.findUnique({ where: { id: convId } });
    if (!conv || (conv.userAId !== meId && conv.userBId !== meId)) {
      return errorResponse(res, 'Conversation not found', 404);
    }

    // ── DM-BLK-003 (search): fail-closed block check ──────────────────────────
    const searchOtherId = conv.userAId === meId ? conv.userBId : conv.userAId;
    let searchBlkRecord;
    try {
      searchBlkRecord = await checkBlock(meId, searchOtherId);
    } catch (blkErr) {
      logger.error('[dm:searchMessages] Block check failed — returning 503', {
        code: blkErr.code,
        meta: blkErr.meta,
      });
      return errorResponse(res, 'Service temporarily unavailable', 503);
    }
    if (searchBlkRecord) return errorResponse(res, 'Conversation not found', 404);
    // ── end DM-BLK-003 (search) ───────────────────────────────────────────────

    const messages = await prisma.directMessage.findMany({
      where: {
        conversationId: convId,
        body: { contains: q.trim() },
        OR: [
          { senderId: meId,   deletedBySender:   false },
          { receiverId: meId, deletedByReceiver: false },
        ],
      },
      include: { sender: { select: USER_SELECT } },
      orderBy: { createdAt: 'desc' },
      take: Math.min(parseInt(limit), 50),
    });

    // DM-C-01: sign mediaUrl + thumbnail on search results
    const signed = await signDmMessageMediaUrls(messages);

    return successResponse(res, signed);
  } catch (err) { next(err); }
}

module.exports = {
  getConversations, getOrStartConversation,
  getMessages, sendMessage, markRead, deleteMessage, editMessage,
  reactToMessage, searchMessages, getUnreadCount
};
