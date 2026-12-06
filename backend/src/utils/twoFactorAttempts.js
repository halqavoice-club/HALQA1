'use strict';
/**
 * Two-Factor Attempt Lockout (AUTH-022)
 * ─────────────────────────────────────────────────────────────────────────────
 * Tracks consecutive failed 2FA recovery attempts per userId in Redis.
 * After MAX_ATTEMPTS failures within the lockout window: further attempts
 * are rejected with 429 until the counter expires.
 *
 * Key format : auth:2fa_{type}:fail:{userId}  → integer count (TTL = 15 min)
 *              e.g. type 'backup' → auth:2fa_backup:fail:{userId}
 * Cleared on : successful recovery
 *
 * Follows the same pattern as the per-account login/OTP lockout in
 * auth.controller.js (SEC-004 / VULN-004).
 *
 * Fail-safe: if Redis is unavailable, checkFailedAttempts fails OPEN
 * (user is never blocked by a Redis outage); record/clear fail silently
 * with a warn log. IP-level rate limiting still applies in that case.
 */

const logger = require('./logger');

const MAX_ATTEMPTS      = 5;
const LOCKOUT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const LOCKOUT_TTL_S     = LOCKOUT_WINDOW_MS / 1000;

function keyFor(userId, type) {
  const t = type || 'backup';
  return `auth:2fa_${t}:fail:${userId}`;
}

async function checkFailedAttempts(userId, type) {
  try {
    const { isRedisReady, getRedis } = require('./redis');
    if (!isRedisReady()) return { blocked: false }; // fail open
    const count = await getRedis().get(keyFor(userId, type));
    const attempts = count !== null ? parseInt(count, 10) : 0;
    return { blocked: attempts >= MAX_ATTEMPTS, attempts };
  } catch {
    return { blocked: false }; // Redis unavailable — fail open
  }
}

async function recordFailedAttempt(userId, type) {
  try {
    const { isRedisReady, getRedis } = require('./redis');
    if (!isRedisReady()) return 0;
    const key   = keyFor(userId, type);
    const redis = getRedis();
    const count = await redis.incr(key);
    if (count === 1) {
      // First failure — set TTL so counter auto-expires after the lockout window
      await redis.expire(key, LOCKOUT_TTL_S);
    }
    return count;
  } catch (err) {
    logger.warn(`[2fa-attempts] recordFailedAttempt skipped (Redis unavailable): ${err.message}`);
    return 0;
  }
}

async function clearFailedAttempts(userId, type) {
  try {
    const { isRedisReady, getRedis } = require('./redis');
    if (!isRedisReady()) return;
    await getRedis().del(keyFor(userId, type));
  } catch (err) {
    logger.warn(`[2fa-attempts] clearFailedAttempts skipped (Redis unavailable): ${err.message}`);
  }
}

module.exports = { checkFailedAttempts, recordFailedAttempt, clearFailedAttempts };
