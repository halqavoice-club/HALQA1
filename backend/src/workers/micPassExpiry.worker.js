'use strict';
/**
 * Mic-Pass Expiry Worker
 * ─────────────────────────────────────────────────────────────────────────────
 * Processes jobs from the 'mic-pass-expiry' BullMQ queue.
 *
 * Purpose: when a mic-pass offer is created, a delayed job fires 30 seconds
 * later. If the offer was accepted or rejected normally during those 30 seconds,
 * the Redis key was deleted by acceptMicOffer / declineMicOffer and the job
 * was cancelled. If neither happened — because Redis restarted and the key
 * vanished silently — the job fires and emits voice:mic_offer_expired to both
 * the passer and the target so their UIs dismiss the pending offer.
 *
 * Safety check: before emitting, the worker calls redis.exists(offerKey) to
 * verify the offer is truly gone. If the offer still exists in Redis (the job
 * fired but the TTL hasn't elapsed yet — a race condition), no event is
 * emitted; the normal TTL path will handle expiry.
 *
 * Queue name: 'mic-pass-expiry' (matches micPassExpiryQueue.js QUEUE_NAME)
 * ─────────────────────────────────────────────────────────────────────────────
 */

const { Worker } = require('bullmq');
const logger     = require('../utils/logger');

function offerKey(offerId) { return `voice:mic_offer:${offerId}`; }

/**
 * Process a single mic-pass expiry job.
 * @param {import('bullmq').Job} job
 */
async function processMicPassExpiry(job) {
  const { offerId, roomId, fromUserId, toUserId } = job.data || {};

  if (!offerId || !roomId || !fromUserId || !toUserId) {
    logger.warn(`[micPassExpiry] Job ${job.id} missing required fields — skipping`);
    return;
  }

  // Lazy-load to avoid circular requires at module load time
  const { getRedis } = require('../utils/redis');
  const { getIo }    = require('../sockets');

  const redisClient = getRedis();
  if (!redisClient) {
    logger.warn(`[micPassExpiry] Job ${job.id}: Redis unavailable — cannot check offer ${offerId}`);
    return;
  }

  // If the offer key still exists, the offer hasn't expired yet.
  // This is a no-op — the normal TTL flow will handle it.
  const stillExists = await redisClient.exists(offerKey(offerId));
  if (stillExists) {
    logger.debug(`[micPassExpiry] Offer ${offerId} still in Redis — no-op`);
    return;
  }

  // Offer is gone (accepted, rejected, cancelled, or Redis restarted).
  // Emit voice:mic_offer_expired to both parties and the room so UIs dismiss.
  const io = getIo();
  if (!io) {
    logger.warn(`[micPassExpiry] Job ${job.id}: Socket.IO not available — cannot emit for offer ${offerId}`);
    return;
  }

  const payload = { roomId, offerId };
  io.to(`user:${fromUserId}`).emit('voice:mic_offer_expired', payload);
  io.to(`user:${toUserId}`).emit('voice:mic_offer_expired', payload);
  // Also emit to the voice room channel for reliability
  io.to(`voice:${roomId}`).emit('voice:mic_offer_expired', payload);

  logger.info(`[micPassExpiry] Emitted voice:mic_offer_expired for offer ${offerId} (room ${roomId})`);
}

/**
 * BullMQ worker factory. Called from workers/index.js with a live Redis connection.
 * @param {object} connection  BullMQ-compatible ioredis connection options
 */
function createMicPassExpiryWorker(connection) {
  const worker = new Worker('mic-pass-expiry', async (job) => {
    try {
      await processMicPassExpiry(job);
    } catch (err) {
      logger.error(`[micPassExpiry] Job ${job.id} failed: ${err.message}`);
      throw err; // Let BullMQ mark the job failed (attempts: 1 so no retry)
    }
  }, { connection });

  worker.on('failed', (job, err) =>
    logger.error(`[micPassExpiry] Job ${job?.id} (${job?.name}) failed: ${err.message}`)
  );

  return worker;
}

module.exports = { createMicPassExpiryWorker, processMicPassExpiry };
