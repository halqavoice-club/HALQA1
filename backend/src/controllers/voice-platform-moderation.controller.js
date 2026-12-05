'use strict';
// ─────────────────────────────────────────────────────────────────────────────
// voice-platform-moderation.controller.js
// WS3 / EV-5.2 — SUPER_ADMIN platform-level moderation of Voice Club rooms.
//
// AUTHORITATIVE PRODUCT DECISION:
//   SUPER_ADMIN may end or archive ANY HALQA Voice Club room as a distinct
//   platform moderation action. SUPER_ADMIN never becomes HOST and never gains
//   speaker/seat/microphone privileges — these handlers run behind
//   platformVoiceModeration (middleware/platformVoiceModeration.middleware.js),
//   which performs NO VoiceParticipant lookup and grants no room role.
//
// Ordinary room-ending (PATCH /:id/end) remains HOST-authorized via
// checkVoiceRole([HOST]) in voice.routes.js — untouched by this controller.
//
// Every successful platform termination AWAITS an audit_logs record with:
//   administrator identity (userId), room identity (entityId), action
//   (PLATFORM_ROOM_ENDED | PLATFORM_ROOM_ARCHIVED), reason, and timestamp.
// Audit-write failure does NOT fail the moderation action — the operator
// surface reports it via data.auditPersisted = false.
//
// Test-only fault injection: when process.env.HALQA_AUDIT_FAULT_INJECTION === '1'
// the audit create throws a controlled error so the auditPersisted:false path
// can be exercised against the real database (single guarded branch, no mocks).
// ─────────────────────────────────────────────────────────────────────────────
const { v4: uuidv4 } = require('uuid');
const prisma = require('../utils/prisma');
const logger = require('../utils/logger');
const { successResponse, errorResponse } = require('../utils/response');
const { getIo } = require('../sockets');
const { broadcastLiveEnd } = require('../utils/feedLive');
const { invalidateRoomCache } = require('../utils/voiceRoomCache');
const { clearQueue } = require('../utils/voiceQueue');
// INV-001-7C: shared lifecycle service — authoritative room termination
const { terminateVoiceRoom, archiveVoiceRoom, runSfuCleanup } = require('../services/voiceRoomLifecycle.service');

// ── Audit persistence (awaited — part of the operator surface) ────────────────
async function persistPlatformAudit({ userId, roomId, action, reason, meta = {} }) {
  // WS3 test-only fault injection: a single guarded branch, no prisma mocking.
  if (process.env.HALQA_AUDIT_FAULT_INJECTION === '1') {
    throw new Error('HALQA_AUDIT_FAULT_INJECTION: controlled audit-log write failure');
  }
  return prisma.auditLog.create({
    data: {
      id:       uuidv4(),
      userId,                        // administrator identity
      action:   'UPDATE',
      entity:   'VoiceRoom',         // room identity below
      entityId: roomId,
      newValues: {
        action,                      // PLATFORM_ROOM_ENDED | PLATFORM_ROOM_ARCHIVED
        reason,                      // recorded justification
        roomId,
        timestamp: new Date().toISOString(),
        ...meta,
      },
    },
  });
}

/**
 * Shared platform-termination core for platform-end and platform-archive.
 * Action/event/message differ; authorization, lifecycle, cleanup and audit
 * are identical.
 */
async function platformTerminate(req, res, next, { action, eventName, message }) {
  try {
    const { id: roomId } = req.params;
    const adminId = req.user.id;               // administrator identity
    const { reason } = req.platformModeration; // validated by middleware
    const sfuRetryParam = req.query.sfuRetry === 'true';

    const room = await prisma.voiceRoom.findUnique({
      where: { id: roomId },
      select: { id: true, title: true, status: true, schoolId: true, deletedAt: true },
    });
    if (!room || room.deletedAt) return errorResponse(res, 'Voice room not found', 404);

    // sfuRetry is only valid on already-ENDED rooms (cleanup-only, no lifecycle change).
    if (sfuRetryParam && room.status !== 'ENDED') {
      return errorResponse(res, 'sfuRetry is only valid for already-archived rooms', 400);
    }

    const endedAt = new Date();

    // INV-001-7C: delegate to the authoritative lifecycle service.
    // terminateVoiceRoom is idempotent — already-ENDED rooms return alreadyEnded=true.
    const { alreadyEnded, participantSnapshot } =
      await terminateVoiceRoom(roomId, { endedAt });
    if (alreadyEnded && !sfuRetryParam) {
      return errorResponse(res, 'Voice room has already been archived', 400);
    }

    // SFU cleanup:
    //   - Normal termination (retryMode=false): delete the whole SFU room atomically.
    //   - sfuRetry=true (already ENDED): per-participant sweep, bounded concurrency.
    let sfuParticipants = participantSnapshot;
    if (sfuRetryParam && alreadyEnded) {
      sfuParticipants = await prisma.voiceParticipant.findMany({
        where: { roomId },
        select: { userId: true },
        distinct: ['userId'],
      });
    }
    const sfuCleanup = await runSfuCleanup(roomId, sfuParticipants, { retryMode: sfuRetryParam });

    // Post-commit side effects (mirrors the ordinary endRoom path).
    try { await clearQueue(roomId); } catch (err) { logger.warn(`[platform-moderation] clearQueue failed: ${err.message}`); }
    await invalidateRoomCache(roomId, room.schoolId);

    const io = getIo();
    if (io) {
      // Distinct platform-moderation event; also keep the standard room-ended
      // signal so connected clients tear down the room UI.
      io.to(`voice:${roomId}`).emit(eventName, { roomId, reason, platformModeration: true });
      io.to(`voice:${roomId}`).emit('voice:room_ended', { roomId, reason, platformModeration: true });
      io.to('voice:lobby').emit('voice:room_deleted', { roomId });
    }
    broadcastLiveEnd('voice_room', roomId);

    // AUDIT — awaited. Failure is surfaced, never swallowed silently.
    let auditPersisted = true;
    try {
      await persistPlatformAudit({ userId: adminId, roomId, action, reason, meta: { sfuCleanup } });
    } catch (err) {
      auditPersisted = false;
      logger.error(
        `[platform-moderation] AUDIT WRITE FAILED for ${action} room=${roomId} admin=${adminId}: ${err.message}`
      );
    }

    logger.info(`[platform-moderation] ${action} room=${roomId} by admin=${adminId} auditPersisted=${auditPersisted}`);

    return successResponse(res, { roomId, status: 'ENDED', auditPersisted, sfuCleanup }, message);
  } catch (error) {
    return next(error);
  }
}

// PATCH /api/v1/voice/:id/platform-end — SUPER_ADMIN platform moderation
async function platformEndRoom(req, res, next) {
  return platformTerminate(req, res, next, {
    action:    'PLATFORM_ROOM_ENDED',
    eventName: 'voice:room_platform_ended',
    message:   'Room ended by platform moderation',
  });
}

// PATCH /api/v1/voice/:id/platform-archive — SUPER_ADMIN platform moderation
async function platformArchiveRoom(req, res, next) {
  // F-03: Use archiveVoiceRoom — sets archivedAt only, never status=ENDED,
  // never endedAt, never deletedAt. Distinct from platformEndRoom.
  try {
    const { id: roomId } = req.params;
    const adminId        = req.user.id;               // administrator identity
    const { reason }     = req.platformModeration;    // validated by middleware

    const room = await prisma.voiceRoom.findUnique({
      where: { id: roomId },
      select: { id: true, title: true, status: true, schoolId: true, deletedAt: true },
    });
    if (!room || room.deletedAt) return errorResponse(res, 'Voice room not found', 404);

    const archivedAt = new Date();

    // F-03: archiveVoiceRoom sets ONLY archivedAt — no status change, no endedAt.
    const { alreadyArchived, participantSnapshot } =
      await archiveVoiceRoom(roomId, { archivedAt });
    if (alreadyArchived) {
      return errorResponse(res, 'Voice room has already been archived', 400);
    }

    // SFU cleanup: best-effort room delete (normal, not retry sweep).
    const sfuCleanup = await runSfuCleanup(roomId, participantSnapshot, { retryMode: false });

    // Post-commit side effects.
    try { await clearQueue(roomId); } catch (err) { logger.warn(`[platform-moderation] clearQueue failed: ${err.message}`); }
    await invalidateRoomCache(roomId, room.schoolId);

    const io = getIo();
    if (io) {
      // voice:room_archived — distinct from voice:room_ended (not an end event).
      io.to(`voice:${roomId}`).emit('voice:room_archived', { roomId, reason, platformModeration: true });
      // Lobby: remove from active room list.
      io.to('voice:lobby').emit('voice:room_deleted', { roomId });
    }
    broadcastLiveEnd('voice_room', roomId);

    // AUDIT — awaited. Failure is surfaced, never swallowed silently.
    let auditPersisted = true;
    try {
      await persistPlatformAudit({
        userId:  adminId,
        roomId,
        action:  'PLATFORM_ROOM_ARCHIVED',
        reason,
        meta:    { sfuCleanup, archivedAt: archivedAt.toISOString() },
      });
    } catch (err) {
      auditPersisted = false;
      logger.error(
        `[platform-moderation] AUDIT WRITE FAILED for PLATFORM_ROOM_ARCHIVED room=${roomId} admin=${adminId}: ${err.message}`
      );
    }

    logger.info(`[platform-moderation] PLATFORM_ROOM_ARCHIVED room=${roomId} by admin=${adminId} auditPersisted=${auditPersisted}`);

    return successResponse(
      res,
      { roomId, archivedAt: archivedAt.toISOString(), auditPersisted, sfuCleanup },
      'Room archived by platform moderation'
    );
  } catch (error) {
    return next(error);
  }
}

// ─── BULK OPERATIONS (F-01, F-02) ────────────────────────────────────────────
// Eligible set for both: deletedAt IS NULL AND archivedAt IS NULL AND
// endedAt IS NULL AND status IN ('LIVE','IDLE','SCHEDULED').
// Processed in batches of 100. ONE audit record per call. Idempotent.

const BULK_ELIGIBLE_STATUSES = ['LIVE', 'IDLE', 'SCHEDULED'];
const BULK_BATCH_SIZE = 100;

/**
 * POST /api/v1/voice/platform/end-all — SUPER_ADMIN bulk end
 * Ends all eligible rooms in bounded batches via terminateVoiceRoom.
 * Returns { affected, skipped, roomIds }.
 */
async function platformEndAllRooms(req, res, next) {
  try {
    const adminId       = req.user.id;
    const { reason }    = req.platformModeration;   // validated by middleware

    // Collect eligible room IDs (snapshot before batching).
    const eligible = await prisma.voiceRoom.findMany({
      where: {
        deletedAt:  null,
        archivedAt: null,
        endedAt:    null,
        status:     { in: BULK_ELIGIBLE_STATUSES },
      },
      select: { id: true, schoolId: true },
    });

    if (eligible.length === 0) {
      return successResponse(res, { affected: 0, skipped: 0, roomIds: [] }, 'No eligible rooms to end');
    }

    const affectedIds = [];
    let skipped = 0;

    for (let i = 0; i < eligible.length; i += BULK_BATCH_SIZE) {
      const batch = eligible.slice(i, i + BULK_BATCH_SIZE);
      await Promise.allSettled(
        batch.map(async ({ id: roomId, schoolId }) => {
          try {
            const { alreadyEnded, participantSnapshot } = await terminateVoiceRoom(roomId, {});
            if (alreadyEnded) { skipped++; return; }
            affectedIds.push(roomId);
            // B-1: SFU cleanup — the LiveKit room delete disconnects everyone.
            // Best-effort per room, matching the single-room platform-end path.
            try {
              await runSfuCleanup(roomId, participantSnapshot, { retryMode: false });
            } catch (err) {
              logger.warn(`[platform-moderation] end-all: SFU cleanup failed for room ${roomId}: ${err.message}`);
            }
            // Post-commit side effects (best-effort, non-blocking per room).
            try { await clearQueue(roomId); } catch { /* non-fatal */ }
            await invalidateRoomCache(roomId, schoolId).catch(() => {});
            const io = getIo();
            if (io) {
              io.to(`voice:${roomId}`).emit('voice:room_platform_ended', { roomId, reason, platformModeration: true });
              io.to(`voice:${roomId}`).emit('voice:room_ended',          { roomId, reason, platformModeration: true });
              io.to('voice:lobby').emit('voice:room_deleted',            { roomId });
            }
            broadcastLiveEnd('voice_room', roomId);
          } catch (err) {
            skipped++;
            logger.warn(`[platform-moderation] end-all: failed to end room ${roomId}: ${err.message}`);
          }
        })
      );
    }

    // ONE audit record for the entire bulk operation.
    let auditPersisted = true;
    try {
      await persistPlatformAudit({
        userId:  adminId,
        roomId:  'BULK',
        action:  'PLATFORM_ROOMS_BULK_ENDED',
        reason,
        meta:    { affected: affectedIds.length, roomIds: affectedIds },
      });
    } catch (err) {
      auditPersisted = false;
      logger.error(`[platform-moderation] AUDIT WRITE FAILED for PLATFORM_ROOMS_BULK_ENDED admin=${adminId}: ${err.message}`);
    }

    logger.info(`[platform-moderation] PLATFORM_ROOMS_BULK_ENDED affected=${affectedIds.length} skipped=${skipped} admin=${adminId} auditPersisted=${auditPersisted}`);

    return successResponse(
      res,
      { affected: affectedIds.length, skipped, roomIds: affectedIds, auditPersisted },
      `Ended ${affectedIds.length} rooms`
    );
  } catch (error) {
    return next(error);
  }
}

/**
 * POST /api/v1/voice/platform/archive-all — SUPER_ADMIN bulk archive
 * Archives all eligible rooms in bounded batches via archiveVoiceRoom.
 * Sets archivedAt only — never status=ENDED, never endedAt, never deletedAt.
 * Returns { affected, skipped, roomIds }.
 */
async function platformArchiveAllRooms(req, res, next) {
  try {
    const adminId       = req.user.id;
    const { reason }    = req.platformModeration;   // validated by middleware

    // Collect eligible room IDs (snapshot before batching).
    const eligible = await prisma.voiceRoom.findMany({
      where: {
        deletedAt:  null,
        archivedAt: null,
        endedAt:    null,
        status:     { in: BULK_ELIGIBLE_STATUSES },
      },
      select: { id: true, schoolId: true },
    });

    if (eligible.length === 0) {
      return successResponse(res, { affected: 0, skipped: 0, roomIds: [] }, 'No eligible rooms to archive');
    }

    const affectedIds = [];
    let skipped = 0;

    for (let i = 0; i < eligible.length; i += BULK_BATCH_SIZE) {
      const batch = eligible.slice(i, i + BULK_BATCH_SIZE);
      await Promise.allSettled(
        batch.map(async ({ id: roomId, schoolId }) => {
          try {
            const { alreadyArchived, participantSnapshot } = await archiveVoiceRoom(roomId, {});
            if (alreadyArchived) { skipped++; return; }
            affectedIds.push(roomId);
            // B-1: SFU cleanup — the LiveKit room delete disconnects everyone.
            // Best-effort per room, matching the single-room platform-archive path.
            try {
              await runSfuCleanup(roomId, participantSnapshot, { retryMode: false });
            } catch (err) {
              logger.warn(`[platform-moderation] archive-all: SFU cleanup failed for room ${roomId}: ${err.message}`);
            }
            // Post-commit side effects (best-effort, non-blocking per room).
            try { await clearQueue(roomId); } catch { /* non-fatal */ }
            await invalidateRoomCache(roomId, schoolId).catch(() => {});
            const io = getIo();
            if (io) {
              io.to(`voice:${roomId}`).emit('voice:room_archived', { roomId, reason, platformModeration: true });
              io.to('voice:lobby').emit('voice:room_deleted',      { roomId });
            }
            broadcastLiveEnd('voice_room', roomId);
          } catch (err) {
            skipped++;
            logger.warn(`[platform-moderation] archive-all: failed to archive room ${roomId}: ${err.message}`);
          }
        })
      );
    }

    // ONE audit record for the entire bulk operation.
    let auditPersisted = true;
    try {
      await persistPlatformAudit({
        userId:  adminId,
        roomId:  'BULK',
        action:  'PLATFORM_ROOMS_BULK_ARCHIVED',
        reason,
        meta:    { affected: affectedIds.length, roomIds: affectedIds },
      });
    } catch (err) {
      auditPersisted = false;
      logger.error(`[platform-moderation] AUDIT WRITE FAILED for PLATFORM_ROOMS_BULK_ARCHIVED admin=${adminId}: ${err.message}`);
    }

    logger.info(`[platform-moderation] PLATFORM_ROOMS_BULK_ARCHIVED affected=${affectedIds.length} skipped=${skipped} admin=${adminId} auditPersisted=${auditPersisted}`);

    return successResponse(
      res,
      { affected: affectedIds.length, skipped, roomIds: affectedIds, auditPersisted },
      `Archived ${affectedIds.length} rooms`
    );
  } catch (error) {
    return next(error);
  }
}

module.exports = { platformEndRoom, platformArchiveRoom, platformEndAllRooms, platformArchiveAllRooms };
