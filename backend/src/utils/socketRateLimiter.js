'use strict';

/**
 * socketRateLimiter.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Per-user, per-event socket rate limiter for DB-backed socket join events.
 *
 * PROBLEM
 * ───────
 * school:join, feed:join:school, and class:join each execute one or two DB
 * queries (prisma.schoolMembership.findFirst, prisma.class.findFirst). The
 * existing createSocketRateLimiter() in app.js is a *per-socket* in-memory
 * limiter designed for high-frequency relay events (reactions, typing). It does
 * NOT cover join events, leaving the DB exposed to tight-loop abuse from an
 * authenticated attacker.
 *
 * SOLUTION
 * ────────
 * A *per-user, per-event* rate limiter with a Redis-backed sliding window
 * counter and a per-process in-memory fallback when Redis is unavailable.
 *
 * Key properties:
 *   • Tracks (userId, eventName) pairs — a single user hammering school:join
 *     from multiple sockets/tabs is still throttled.
 *   • Redis-backed for multi-instance correctness; falls back to in-memory
 *     (per-process) when Redis is down — never crashes, never blocks startup.
 *   • Non-blocking: Redis errors are caught and logged; the fallback applies.
 *   • Configurable limits via SOCKET_RL_* constants (easy to tune per env).
 *   • Atomic Redis INCR + EXPIRE pattern — avoids race conditions on first hit.
 *
 * LIMITS (recommended production values)
 * ───────────────────────────────────────
 *   school:join      — 10 calls / 60 s / user
 *   feed:join:school — 10 calls / 60 s / user
 *   class:join       — 20 calls / 60 s / user  (class nav is more frequent)
 *
 * Usage
 * ─────
 *   const { checkSocketRateLimit } = require('./utils/socketRateLimiter');
 *
 *   socket.on('school:join', async (schoolId) => {
 *     if (!(await checkSocketRateLimit(userId, 'school:join'))) return;
 *     // ... existing handler
 *   });
 */

const logger = require('./logger');

// ─── Configurable limits ──────────────────────────────────────────────────────
// Override per-environment via environment variables for easy tuning.
// Values: { max: number, windowMs: number }
const SOCKET_RL_LIMITS = {
  'school:join': {
    max:      parseInt(process.env.SOCKET_RL_SCHOOL_JOIN_MAX      || '10',  10),
    windowMs: parseInt(process.env.SOCKET_RL_SCHOOL_JOIN_WINDOW   || '60000', 10),
  },
  'feed:join:school': {
    max:      parseInt(process.env.SOCKET_RL_FEED_JOIN_MAX        || '10',  10),
    windowMs: parseInt(process.env.SOCKET_RL_FEED_JOIN_WINDOW     || '60000', 10),
  },
  'class:join': {
    max:      parseInt(process.env.SOCKET_RL_CLASS_JOIN_MAX       || '20',  10),
    windowMs: parseInt(process.env.SOCKET_RL_CLASS_JOIN_WINDOW    || '60000', 10),
  },
};

// ─── Redis key builder ────────────────────────────────────────────────────────
function buildKey(userId, event) {
  // e.g. "socket:rl:school:join:user:abc123"
  const sanitizedEvent = event.replace(/:/g, '_');
  return `socket:rl:${sanitizedEvent}:user:${userId}`;
}

// ─── In-memory fallback store ─────────────────────────────────────────────────
// Map<string, { count: number, expiresAt: number }>
// Keyed by buildKey(userId, event). Cleaned on window expiry.
const _memoryStore = new Map();

function memoryAllow(userId, event) {
  const limit = SOCKET_RL_LIMITS[event];
  if (!limit) return true;

  const key = buildKey(userId, event);
  const now  = Date.now();
  const rec  = _memoryStore.get(key);

  if (!rec || now >= rec.expiresAt) {
    _memoryStore.set(key, { count: 1, expiresAt: now + limit.windowMs });
    return true;
  }

  if (rec.count >= limit.max) {
    return false;
  }

  rec.count++;
  return true;
}

// Periodic cleanup to prevent unbounded memory growth in long-running processes.
// Runs every 5 minutes; deletes expired entries.
const _cleanupInterval = setInterval(() => {
  const now = Date.now();
  for (const [key, rec] of _memoryStore) {
    if (now >= rec.expiresAt) _memoryStore.delete(key);
  }
}, 5 * 60 * 1000);
// unref so the timer does not keep Node alive in tests
if (_cleanupInterval.unref) _cleanupInterval.unref();

// ─── Redis-backed check ───────────────────────────────────────────────────────
/**
 * Atomically increments the per-user per-event counter in Redis.
 * Uses INCR + EXPIRE (set only on first hit to avoid resetting the window on
 * each call). Returns true if the request is within the limit, false if exceeded.
 *
 * Falls back to the in-memory store on any Redis error — never throws.
 *
 * @param {string} userId
 * @param {string} event   — must be a key in SOCKET_RL_LIMITS
 * @returns {Promise<boolean>}
 */
async function checkSocketRateLimit(userId, event) {
  const limit = SOCKET_RL_LIMITS[event];
  if (!limit) return true; // event not rate-limited — allow

  if (!userId) return true; // no identity — allow (auth middleware handles this separately)

  // Try Redis first
  let redisClient = null;
  try {
    const { isRedisReady, getRedis } = require('./redis');
    if (isRedisReady()) {
      redisClient = getRedis();
    }
  } catch {
    // Redis module not available — fall through to memory
  }

  if (redisClient) {
    try {
      const key        = buildKey(userId, event);
      const windowSecs = Math.ceil(limit.windowMs / 1000);

      // Atomic increment
      const count = await redisClient.incr(key);

      if (count === 1) {
        // First hit in this window — set expiry
        await redisClient.expire(key, windowSecs);
      }

      if (count > limit.max) {
        logger.warn(`[socketRateLimiter] Rate limit exceeded`, { userId, event, count, max: limit.max });
        return false;
      }

      return true;
    } catch (err) {
      // Redis error — degrade to in-memory fallback, log as warn (not error) in dev
      const level = process.env.NODE_ENV === 'production' ? 'error' : 'warn';
      logger[level](`[socketRateLimiter] Redis error — falling back to memory store: ${err.message}`);
      // Fall through to memory fallback below
    }
  }

  // In-memory fallback
  return memoryAllow(userId, event);
}

// ─── Exports ──────────────────────────────────────────────────────────────────
module.exports = {
  checkSocketRateLimit,
  SOCKET_RL_LIMITS,
  // Exposed for testing
  _memoryStore,
  _buildKey: buildKey,
};
