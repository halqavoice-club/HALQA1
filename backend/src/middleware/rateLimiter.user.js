const rateLimit = require('express-rate-limit');
const { isRedisReady, getCache, setCache } = require('../utils/redis');
const logger = require('../utils/logger');

const isDev = process.env.NODE_ENV !== 'production';

/**
 * Per-user rate limiter middleware
 *
 * Limits requests based on user ID (from req.user.id after authentication).
 * Uses Redis for distributed rate limiting across multiple server instances.
 * Falls back to in-memory limiter if Redis is unavailable.
 *
 * Usage:
 *   router.get('/api/v1/endpoint', authenticate, userRateLimiter({ max: 100 }), handler);
 *
 * Options:
 *   - windowMs: Time window in milliseconds (default: 15 minutes)
 *   - max: Maximum requests per window (default: 100)
 *   - skipSuccessfulRequests: Don't count successful requests (default: false)
 *   - skipFailedRequests: Don't count failed requests (default: false)
 *
 * VULN-001 FIX — fail-closed on Redis error:
 *   Previously the Redis limiter's catch block called next() unconditionally,
 *   silently skipping rate-limit enforcement during any Redis failure. This
 *   allowed unlimited requests while Redis was unavailable.
 *
 *   Fix: createRedisUserRateLimiter now accepts a memoryFallback parameter.
 *   On any Redis operation failure the catch block delegates to the memory
 *   limiter for the current request rather than calling next() directly.
 *   The request is counted exactly once — either by Redis or by the per-process
 *   memory store. next() is never called more than once.
 *
 * Multi-instance limitation (documented):
 *   The in-memory fallback is per-process. Under a Redis outage, each Node.js
 *   process enforces its own independent limit. A user hitting N backend instances
 *   behind a load balancer can make up to N × max requests in the window before
 *   any single process triggers a 429. For single-instance deployments this is
 *   equivalent to Redis enforcement. For multi-instance deployments it is a
 *   degraded but non-zero protection — far better than the previous fail-open.
 *
 * Sensitive operations:
 *   For endpoints where even per-process limits are insufficient (e.g. payment
 *   initiation), callers may pass failClosedOnRedisError: true to the options.
 *   When set, Redis failures return HTTP 503 immediately instead of falling back
 *   to the memory limiter. This guarantees distributed enforcement at the cost of
 *   availability during Redis outages.
 */
function normalizeUserLimiterOptions(options = {}) {
  const {
    windowMs = 15 * 60 * 1000, // 15 minutes
    max = isDev ? 10000 : 100,
    skipSuccessfulRequests = false,
    skipFailedRequests = false,
    message = 'Too many requests, please try again later',
    keyGenerator = (req) => req.user?.id || req.ip,
    // VULN-001 FIX: when true, Redis errors return 503 instead of falling back
    // to the memory limiter. Use for sensitive operations requiring distributed
    // enforcement guarantees (e.g. payment initiation, role escalation).
    failClosedOnRedisError = false,
    // Limiter name — included in the Redis key so different limiters on the
    // same route do not share a counter. Without this, joinRateLimiter and
    // moderateLimiter both write to ratelimit:user:<id> and exhaust each
    // other's budgets. Defaults to 'user' for backward compatibility.
    name = 'user',
  } = options;

  return {
    windowMs, max, skipSuccessfulRequests, skipFailedRequests,
    message, keyGenerator, failClosedOnRedisError, name,
  };
}

/**
 * Build a Redis-backed per-user rate limiter.
 *
 * @param {object} config - Normalized options from normalizeUserLimiterOptions
 * @param {Function} memoryFallback - Express middleware to invoke when Redis fails
 *   (must be a fully-configured createMemoryUserRateLimiter instance).
 *   Required. The fallback is never null — callers always pass the paired
 *   memory limiter created from the same config.
 */
function createRedisUserRateLimiter(config, memoryFallback) {
  const { windowMs, max, message, keyGenerator, failClosedOnRedisError, name } = config;

  return async (req, res, next) => {
    try {
      const userId = keyGenerator(req);
      if (!userId) return next(); // No user ID, skip rate limiting

      const key = `ratelimit:${name}:${userId}`;
      const now = Date.now();

      // Get current count from Redis
      const current = await getCache(key);

      if (!current) {
        // First request in window
        await setCache(key, { count: 1, resetAt: now + windowMs }, windowMs / 1000);
        return next();
      }

      // Check if window has expired
      if (now > current.resetAt) {
        await setCache(key, { count: 1, resetAt: now + windowMs }, windowMs / 1000);
        return next();
      }

      // Check if limit exceeded
      if (current.count >= max) {
        const retryAfter = Math.ceil((current.resetAt - now) / 1000);
        res.set('Retry-After', retryAfter);
        return res.status(429).json({
          success: false,
          message,
          retryAfter
        });
      }

      // Increment count
      await setCache(key, { count: current.count + 1, resetAt: current.resetAt }, windowMs / 1000);

      // Set rate limit headers
      res.set('X-RateLimit-Limit', max);
      res.set('X-RateLimit-Remaining', max - current.count - 1);
      res.set('X-RateLimit-Reset', new Date(current.resetAt).toISOString());

      next();

    } catch (error) {
      // ── VULN-001 FIX ───────────────────────────────────────────────────────
      // Previously: `next()` — silent fail-open, no counting at all.
      //
      // Now:
      //   failClosedOnRedisError=true  → HTTP 503 (sensitive operations)
      //   failClosedOnRedisError=false → delegate to in-memory limiter (default)
      //
      // The in-memory limiter counts this request against the per-process
      // window. next() is called at most once: either by the memory limiter
      // (which calls it if the request is within limits) or not at all (if
      // the memory limiter returns 429).
      // ──────────────────────────────────────────────────────────────────────
      logger.error('[userRateLimiter] Redis error — applying memory fallback', {
        code:    error.code,
        message: error.message,
      });

      if (failClosedOnRedisError) {
        // Hard fail: return 503 so distributed enforcement is never bypassed.
        // The client can retry; the Redis outage should be resolved quickly.
        return res.status(503).json({
          success: false,
          message: 'Service temporarily unavailable, please try again shortly',
        });
      }

      // Soft fallback: delegate to the paired in-memory limiter.
      // This request is counted against the per-process window.
      // See multi-instance limitation note in the file header.
      return memoryFallback(req, res, next);
    }
  };
}

function createMemoryUserRateLimiter(config) {
  const { windowMs, max, skipSuccessfulRequests, skipFailedRequests, message, keyGenerator } = config;
  return rateLimit({
    windowMs,
    max,
    skipSuccessfulRequests,
    skipFailedRequests,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message },
    keyGenerator,
    skip: (req) => !keyGenerator(req) // Skip if no user ID
  });
}

function createUserRateLimiter(options = {}) {
  const config = normalizeUserLimiterOptions(options);
  // Always create the memory limiter — it serves as the fallback for Redis failures.
  const memoryLimiter = createMemoryUserRateLimiter(config);

  if (isRedisReady()) return createRedisUserRateLimiter(config, memoryLimiter);

  logger.warn('[userRateLimiter] Redis unavailable, using in-memory limiter');
  return memoryLimiter;
}

function createCachedUserRateLimiter(name, options) {
  const config = normalizeUserLimiterOptions({ ...options, name });
  // Pre-build the memory limiter at module load time (not inside a request handler).
  // This avoids the express-rate-limit ERR_ERL_CREATED_IN_REQUEST_HANDLER error.
  const memoryLimiter = createMemoryUserRateLimiter(config);
  let selectedLimiter = null;

  return (req, res, next) => {
    if (!selectedLimiter) {
      logger.debug(`[userRateLimiter] Lazy-initializing ${name} instance`);
      if (isRedisReady()) {
        // Pass the pre-built memory limiter as the Redis error fallback.
        selectedLimiter = createRedisUserRateLimiter(config, memoryLimiter);
      } else {
        logger.warn('[userRateLimiter] Redis unavailable, using in-memory limiter');
        selectedLimiter = memoryLimiter;
      }
    }
    return selectedLimiter(req, res, next);
  };
}

/**
 * Pre-configured rate limiters for common use cases.
 *
 * Each export pre-constructs its independent in-memory store, then selects and
 * caches Redis or memory on the first request. This preserves first-request
 * backend selection without constructing express-rate-limit during a request.
 */

// Strict limiter for sensitive operations (password change, email update, etc.)
const strictLimiter = createCachedUserRateLimiter('strictLimiter', {
  windowMs: 15 * 60 * 1000,
  max: isDev ? 1000 : 5,
  message: 'Too many sensitive operations, please try again later'
});

// Moderate limiter for regular API calls
const moderateLimiter = createCachedUserRateLimiter('moderateLimiter', {
  windowMs: 15 * 60 * 1000,
  max: isDev ? 5000 : 100,
  message: 'Rate limit exceeded, please try again later'
});

// Lenient limiter for read operations
const lenientLimiter = createCachedUserRateLimiter('lenientLimiter', {
  windowMs: 15 * 60 * 1000,
  max: isDev ? 10000 : 500,
  message: 'Too many read requests, please try again later'
});

// Write operations limiter (create, update, delete)
const writeLimiter = createCachedUserRateLimiter('writeLimiter', {
  windowMs: 15 * 60 * 1000,
  max: isDev ? 2000 : 50,
  message: 'Too many write operations, please try again later'
});

module.exports = {
  createUserRateLimiter,
  createCachedUserRateLimiter,
  strictLimiter,
  moderateLimiter,
  lenientLimiter,
  writeLimiter,
  middleware: moderateLimiter // Default middleware for app.use
};
