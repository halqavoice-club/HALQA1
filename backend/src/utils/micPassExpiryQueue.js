'use strict';
/**
 * Mic-Pass Expiry Queue
 * ─────────────────────────────────────────────────────────────────────────────
 * BullMQ Queue for mic-pass offer expiry notifications.
 * When a mic-pass offer is created, a delayed job is enqueued here (30s delay).
 * The worker (micPassExpiry.worker.js) checks whether the offer is still in
 * Redis; if not (accepted, rejected, or Redis restarted), it emits
 * voice:mic_offer_expired to both parties.
 *
 * Queue name: 'mic-pass-expiry'
 * Pattern: identical to the voice-room-sleep and live-class-autoend patterns.
 * ─────────────────────────────────────────────────────────────────────────────
 */

const { Queue } = require('bullmq');
const { getBullMQConnection } = require('./redis');
const logger = require('./logger');

const QUEUE_NAME = 'mic-pass-expiry';

let _queue = null;

/**
 * Returns the singleton BullMQ Queue for mic-pass expiry jobs.
 * Returns null (and logs a warning) if Redis is not configured.
 */
function getMicPassExpiryQueue() {
  if (_queue) return _queue;

  try {
    const connection = getBullMQConnection();
    _queue = new Queue(QUEUE_NAME, {
      connection,
      defaultJobOptions: {
        attempts:         1,           // No retry — expiry notification is best-effort
        removeOnComplete: { count: 50 },
        removeOnFail:     { count: 20 },
      },
    });
    logger.info(`[micPassExpiryQueue] Queue '${QUEUE_NAME}' created`);
    return _queue;
  } catch (err) {
    logger.warn(`[micPassExpiryQueue] Failed to create queue: ${err.message}`);
    return null;
  }
}

module.exports = { getMicPassExpiryQueue, QUEUE_NAME };
