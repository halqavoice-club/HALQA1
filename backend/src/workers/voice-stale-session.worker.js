'use strict';
/**
 * Voice Stale-Session Worker — Read-Only Observability
 * ─────────────────────────────────────────────────────────────────────────────
 * Contract (Phase 6 Change 1):
 *   This worker is read-only. It performs no participant lifecycle mutations of
 *   any kind — no isActive changes, no seatNumber clears, no role changes, no
 *   leftAt writes, no voiceRoomMember writes, and no voice:user_left emissions.
 *
 * Purpose:
 *   Run every 10 minutes and log a count of VoiceParticipant rows that have been
 *   active longer than REPORT_THRESHOLD_MS. These counts give operators visibility
 *   into potential ghost-participant drift without taking any corrective action.
 *
 * Authoritative lifecycle rule:
 *   Only explicit, authorized participant or moderator actions may change
 *   membership or stage authorization (joinRoom, leaveRoom, promoteParticipant,
 *   grabMic, dropMic, kickParticipant, banParticipant, removeModerator,
 *   terminateVoiceRoom). No elapsed-time threshold, socket event, LiveKit event,
 *   heartbeat, or backgrounding event may change participant state.
 *
 * Output:
 *   One logger.info line per sweep:
 *     [voice-stale] Sweep report — candidates=N stage=X audience=Y host=Z
 *   No participant identifiers or names are logged.
 */
const { Worker } = require('bullmq');
const logger = require('../utils/logger');

// Purely bounds the candidate SELECT for observability. Never gates a write.
const REPORT_THRESHOLD_MS = 90 * 60 * 1000; // 90 minutes

async function runStaleSweep() {
  const prisma = require('../utils/prisma');

  const candidates = await prisma.voiceParticipant.findMany({
    where: {
      isActive: true,
      joinedAt: { lt: new Date(Date.now() - REPORT_THRESHOLD_MS) },
    },
    include: {
      room: { select: { id: true, hostId: true, status: true } },
      user: { select: { id: true } },
    },
  });

  let staleStageCandidates  = 0;
  let staleAudienceCandidates = 0;
  let staleHostCandidates   = 0;

  for (const participant of candidates) {
    const role       = participant.role;
    const hasSeats   = participant.seatNumber != null;

    if (role === 'HOST') {
      staleHostCandidates++;
    } else if (role === 'MODERATOR' || role === 'SPEAKER' || hasSeats) {
      staleStageCandidates++;
    } else {
      staleAudienceCandidates++;
    }
  }

  logger.info(
    `[voice-stale] Sweep report — ` +
    `candidates=${candidates.length} ` +
    `stage=${staleStageCandidates} ` +
    `audience=${staleAudienceCandidates} ` +
    `host=${staleHostCandidates}`
  );
}

function createVoiceStaleSessionWorker(connection) {
  const worker = new Worker('voice-stale-session', async (job) => {
    const utcTimestamp = new Date().toUTCString();
    try {
      await runStaleSweep();
    } catch (err) {
      logger.error(
        `[voice-stale] job="${job.name}" error="${err.message}" ` +
        `stack="${err.stack}" utc="${utcTimestamp}"`
      );
      // Do not rethrow — allow the scheduler to retry on next interval
    }
  }, { connection });

  worker.on('failed', (job, err) =>
    logger.error(`[voice-stale] Job ${job?.id} (${job?.name}) failed: ${err.message}`)
  );

  return worker;
}

module.exports = { createVoiceStaleSessionWorker, runStaleSweep };
