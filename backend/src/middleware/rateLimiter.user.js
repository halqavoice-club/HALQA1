const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const { isRedisReady, getRedis } = require('../utils/redis');
const logger = require('../utils/logger');

const isDev = process.env.NODE_ENV !== 'production';

// ─── PHASE 6 — SCRIPT A — ATOMIC FIXED-WINDOW COUNTER (corrected, revision 4) ─
// Transcribed verbatim from .kiro/phase5-final/PHASE6-DESIGN-CORRECTION-REPORT.md §1.2.
// Minimum Redis version: 2.6.0 (EVAL + PEXPIRE).
const SCRIPT_A = `
-- SCRIPT A — ATOMIC FIXED-WINDOW COUNTER (corrected, revision 4)
-- KEYS[1] = ratelimit:user:{limiterName}:{userId}
-- ARGV[1] = max (decimal string)
-- ARGV[2] = windowMs (decimal string)
-- Returns { count, remaining, ttlMs, marker }
--   count >= max        -> Node.js must return 429 (never next())
--   count <  max        -> Node.js must call next()
--   marker 2 or 3       -> FAIL-CLOSED rejection tuple; Node.js logs a
--                          security warning for ops follow-up.
-- IMPLEMENTATION NOTE (transparent deviation): every REJECTION branch below
-- returns remaining = -1 instead of 0. Admission tuples can legitimately
-- carry remaining = 0 (the max-th admitted request), so 0 is ambiguous
-- between "admitted the final slot" and "rejected". The -1 sentinel cannot
-- collide with any admission tuple (admissions always return remaining >= 0),
-- which lets Node.js admit exactly max requests per window while every
-- saturated, repaired-blocked, corrupt (marker 2) and WRONGTYPE (marker 3)
-- request is hard-rejected.
--
-- RECOVERY BRANCH MAP:
--   BR-1  fresh window init (GET false / absent)
--   BR-2  valid counter, TTL present, admit
--   BR-3  valid counter, TTL present, reject (count >= max)
--   BR-4  TTL repair: PTTL == -1 -> PEXPIRE only, count PRESERVED
--   BR-5  TTL lapsed: PTTL <= 0/-2 -> window over, fresh init
--   BR-6  corrupt/invalid value (non-canonical string, nil, non-integer,
--         negative, > 2^53) -> FAIL CLOSED
--   BR-7  WRONGTYPE on GET (pcall) -> FAIL CLOSED
-- Writes of the value 1 occur ONLY in BR-1 and BR-5 (key absent/expired).
-- No branch resets a live window counter to 1.
local max      = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
-- BR-7: WRONGTYPE guard. redis.call('GET') on a hash/set/list raises a Lua
-- runtime error. Catching it here lets us fail CLOSED deterministically.
-- CHOICE: fail closed, do NOT DEL the key. The ratelimit:user:{name}:{userId}
-- namespace is exclusively owned by this limiter family, but a mistyped key
-- was produced externally; deleting unknown data violates fail-closed. The
-- affected user is blocked until the key expires under its own TTL or an
-- operator clears it. A WRONGTYPE key carries no TTL, so the block persists
-- until deliberate operator action — the recurring marker-3 security warn
-- IS the ops paging signal.
local ok, current = pcall(function() return redis.call('GET', KEYS[1]) end)
if not ok then
  -- FAIL-CLOSED (BR-7): rejection tuple, Retry-After = full window, marker 3.
  return { max, -1, windowMs, 3 }
end
if current == false then
  -- BR-1: key absent or expired -> fresh-window initialization.
  redis.call('SET', KEYS[1], 1)
  redis.call('PEXPIRE', KEYS[1], windowMs)
  return { 1, max - 1, windowMs, 0 }
end
-- BR-6: FAIL CLOSED on every invalid counter shape.
-- REVISED (revision 4, gate finding F-2): TWO-LAYER GUARD.
-- Layer 1 — STRICT CANONICAL-DECIMAL PATTERN GUARD (primary authority).
--   Redis INCR rejects non-canonical integer strings that Lua tonumber happily
--   parses: '0x10' (hex), '1e2' (exponent), '+5' (plus sign), ' 5' (whitespace).
--   Under the revision-3 tonumber-only guard those shapes passed, reached INCR,
--   raised 'value is not an integer or out of range' inside EVAL, surfaced as a
--   generic Redis error, and routed soft-fallback limiters to a fresh per-process
--   memory allowance — bypassing this persistent marker-2 block. Layer 1 now
--   rejects any value that is not exactly an optionally-signed run of decimal
--   digits of at most 19 characters, BEFORE tonumber is ever consulted, so the
--   INCR-incompatible shapes take this fail-closed branch instead.
-- Layer 2 — tonumber checks (defense-in-depth, retained): nil (non-numeric),
--   non-integral (2.5), negative, > 2^53. These cannot be reached by any string
--   Layer 1 already rejected; they remain as belt-and-braces against a future
--   Redis encoding change or an in-script refactor.
-- The key is NOT deleted and NOT reset to 1. The user is blocked with
-- Retry-After = windowMs; the block lasts until the key expires under its own
-- TTL or an operator clears it. The recurring marker-2 warn is the paging signal.
-- F-5 BACKLOG NOTE: the 'current == false' disjunct below is unreachable by
-- construction (BR-1 already returned when GET yielded false). It is retained
-- as defense-in-depth in case a future refactor removes the BR-1 early return.
if current == false or not string.match(current, '^%-?%d+$') or #current > 19 then
  return { max, -1, windowMs, 2 }
end
local count = tonumber(current)
if count == nil or count ~= math.floor(count) or count < 0 or count > 2^53 then
  return { max, -1, windowMs, 2 }
end
local pttl = redis.call('PTTL', KEYS[1])
if pttl == -1 then
  -- BR-4: key exists with a valid counter but no TTL. Repair = attach PEXPIRE
  -- from NOW. The count is PRESERVED verbatim. This branch never writes the
  -- counter value. If count >= max the user stays blocked (conservative).
  redis.call('PEXPIRE', KEYS[1], windowMs)
  pttl = windowMs
  if count >= max then
    return { count, -1, pttl, 1 }
  end
  local newCount = redis.call('INCR', KEYS[1])
  local newPttl  = redis.call('PTTL', KEYS[1])
  return { newCount, max - newCount, newPttl, 1 }
end
if pttl <= 0 then
  -- BR-5: PTTL == -2 (key gone between GET and PTTL) or PTTL == 0 (window
  -- lapsed at this exact instant). The window is over; reinitializing resets
  -- an expired window, not a live allowance.
  redis.call('SET', KEYS[1], 1)
  redis.call('PEXPIRE', KEYS[1], windowMs)
  return { 1, max - 1, windowMs, 0 }
end
-- Key holds a numeric counter inside a live window.
if count >= max then
  -- BR-3: reject without incrementing and without touching TTL.
  return { count, -1, pttl, 0 }
end
-- BR-2: admit. INCR is atomic and does not reset expiry; TTL stays anchored
-- at the first write of the window (true fixed window, not sliding expiration).
local newCount = redis.call('INCR', KEYS[1])
local newPttl  = redis.call('PTTL', KEYS[1])
return { newCount, max - newCount, newPttl, 0 }
`;

// ─── PHASE 6 — SCRIPT B — ATOMIC SLIDING-WINDOW LOG (queue raise/cancel) ──────
// Transcribed verbatim from .kiro/phase5-final/PHASE6-DESIGN-CORRECTION-REPORT.md §2.2.
// Minimum Redis version: 4.0+ (ZRANGEBYSCORE, not ZRANGE...WITHSCORES).
const SCRIPT_B = `
-- SCRIPT B — ATOMIC SLIDING-WINDOW LOG (queue raise/cancel limiter)
-- Minimum Redis version: 4.0+ (uses ZRANGEBYSCORE, not ZRANGE...WITHSCORES)
-- KEYS[1] = ratelimit:log:queueRateLimiter:{userId}
-- ARGV[1] = max          (30)
-- ARGV[2] = windowMs     (60000)
-- ARGV[3] = now          (milliseconds since epoch, from Node Date.now())
-- ARGV[4] = member       (tostring(now) .. ':' .. crypto.randomUUID())
-- Returns { admittedCount, remaining, retryAfterMs, ttlMs, marker }
--   admittedCount == -1  -> REJECTED; retryAfterMs > 0 is the Retry-After.
--   marker 3             -> WRONGTYPE key -> FAIL CLOSED.
--                           (marker 3 matches SCRIPT A WRONGTYPE marker;
--                            distinguish by logging {script:'B',marker:3})
-- ONE atomic script, ONE round trip.
local max      = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local now      = tonumber(ARGV[3])
local member   = ARGV[4]
-- WRONGTYPE guard: if the key exists as a non-ZSET, Z* calls raise.
-- pcall the first call; on error FAIL CLOSED (no DEL), marker 3.
local ok = pcall(function()
  redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - windowMs)
end)
if not ok then
  return { -1, 0, windowMs, windowMs, 3 }
end
local count = redis.call('ZCARD', KEYS[1])
if count >= max then
  -- Rejected: compute Retry-After from the oldest retained member's score.
  -- ZRANGEBYSCORE with WITHSCORES LIMIT 0 1: Redis 2.0+ compatible.
  -- Oldest member leaves the window at oldest + windowMs; wait = oldest + windowMs - now.
  local oldest = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', '+inf',
                            'WITHSCORES', 'LIMIT', 0, 1)
  local retryAfterMs = windowMs
  if oldest and #oldest == 2 then
    local oldestTs = tonumber(oldest[2])
    retryAfterMs = oldestTs + windowMs - now
    if retryAfterMs <= 0 then retryAfterMs = 1 end
  end
  local ttl = redis.call('PTTL', KEYS[1])
  if ttl <= 0 then ttl = windowMs end
  return { -1, 0, retryAfterMs, ttl, 0 }
end
-- Admit: insert unique member (NX is belt-and-braces; member is already unique
-- via the full UUID suffix, eliminating same-millisecond collision risk).
redis.call('ZADD', KEYS[1], 'NX', now, member)
-- PEXPIRE after newest insert: idle user's set expires windowMs after last op.
redis.call('PEXPIRE', KEYS[1], windowMs)
local newCount = redis.call('ZCARD', KEYS[1])
return { newCount, max - newCount, 0, windowMs, 0 }
`;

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
 *   - algorithm: 'counter' (SCRIPT A fixed window, default) or
 *                'slidingWindowLog' (SCRIPT B rolling window)
 *   - failClosedOnRedisError: see below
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
 * PHASE 6 — atomic EVAL enforcement (SCRIPT A / SCRIPT B):
 *   The non-atomic GET/branch/SET Redis sequence is replaced by a single
 *   atomic Lua EVAL per request. SCRIPT A is the corrected fixed-window
 *   counter; SCRIPT B is the atomic sliding-window log used by the queue
 *   raise/cancel limiter. Keys are per-limiter AND per-user:
 *     counter:      ratelimit:user:{name}:{userId}
 *     sliding log:  ratelimit:log:{name}:{userId}
 *   Fail-closed markers returned by the scripts (2 = corrupt counter value,
 *   3 = WRONGTYPE key type) produce a 429 rejection plus a security warn that
 *   names ONLY the limiter, script identity, and marker — never user data.
 *   A marker block persists until the key expires under its own TTL or an
 *   operator clears it; it is never silently reset to a fresh allowance.
 *
 * PHASE 6 — per-request store selection (replaces sticky lazy caching):
 *   Every request re-consults isRedisReady() and dispatches to the Redis
 *   branch or the SAME pre-built memory limiter instance. No sticky
 *   selectedLimiter cache remains, so both createCachedUserRateLimiter and
 *   createUserRateLimiter factories (including the dm/groupChat limiters
 *   constructed at route-module load time) select Redis per request and
 *   resume Redis enforcement as soon as readiness flips true. A 'ready'
 *   listener on the cache client flips an advisory short-circuit flag; the
 *   per-request isRedisReady() probe remains authoritative.
 *
 * PHASE 6 — Redis failure/recovery state machine:
 *   REDIS_ACTIVE -> REDIS_UNAVAILABLE -> MEMORY_DEGRADED (single-instance
 *   only) -> REDIS_RECOVERING -> REDIS_ACTIVE_AFTER_RECOVERY. Store
 *   transitions log the limiter name only, once per outage episode per
 *   limiter; counters are never discarded on a switch (both stores keep
 *   counting independently until TTLs lapse — residual risk RR-01, bounded
 *   by 2 x max for at most one windowMs). The MEMORY_DEGRADED warn
 *   { limiter, store: 'memory', degradation: true } is the accidental
 *   scale-out detection signal (RR-02).
 *
 * Multi-instance limitation (documented):
 *   The in-memory fallback is per-process. Under a Redis outage, each Node.js
 *   process enforces its own independent limit (effective cap N x max).
 *   For single-instance deployments this is equivalent to Redis enforcement.
 *   Any scale-out requires re-authorization of the failClosedOnRedisError
 *   posture for every limiter (queue and join limiters are already
 *   fail-closed and return 503 during Redis unavailability).
 *
 * Sensitive operations:
 *   For endpoints where even per-process limits are insufficient (e.g. queue
 *   raise/cancel abuse, join attempts), callers pass
 *   failClosedOnRedisError: true. Redis failures then return HTTP 503
 *   immediately instead of falling back to the memory limiter.
 */

// Limiter-name registry: nameless createUserRateLimiter instances receive
// process-unique 'anon:{n}' names so no two independent controls can collide
// inside the shared ratelimit:* key namespace (Phase 6 report §4.4).
let anonInstanceCounter = 0;
function deriveLimiterName(name) {
  if (typeof name === 'string' && name.length > 0) return name;
  return `anon:${++anonInstanceCounter}`;
}

function normalizeUserLimiterOptions(options = {}, name) {
  const {
    windowMs = 15 * 60 * 1000, // 15 minutes
    max = isDev ? 10000 : 100,
    skipSuccessfulRequests = false,
    skipFailedRequests = false,
    message = 'Too many requests, please try again later',
    keyGenerator = (req) => req.user?.id || req.ip,
    // VULN-001 FIX: when true, Redis errors return 503 instead of falling back
    // to the memory limiter. Use for sensitive operations requiring distributed
    // enforcement guarantees (queue raise/cancel, join attempts).
    failClosedOnRedisError = false,
    // PHASE 6: algorithm selector — 'counter' (SCRIPT A) is the default;
    // 'slidingWindowLog' (SCRIPT B) enforces an exact rolling window.
    algorithm = 'counter',
  } = options;

  return {
    name: deriveLimiterName(name),
    algorithm,
    windowMs, max, skipSuccessfulRequests, skipFailedRequests,
    message, keyGenerator, failClosedOnRedisError,
  };
}

// ─── Store-selection state machine (per limiter, module-level) ────────────────
// episodeMap: limiter name -> true while that limiter is in MEMORY_DEGRADED.
const storeEpisodes = new Map();

function noteStoreSelection(name, usingRedis) {
  if (usingRedis) {
    if (storeEpisodes.get(name) === true) {
      storeEpisodes.set(name, false);
      // REDIS_ACTIVE_AFTER_RECOVERY: distributed enforcement resumed for this
      // limiter. Redis keys that persisted through the outage (conditional on
      // AOF/RDB configuration — RR-07) retain their TTLs.
      logger.info('[userRateLimiter] Redis enforcement resumed after degradation', {
        limiter: name, store: 'redis', resumed: true,
      });
    } else {
      logger.debug('[userRateLimiter] Redis store selected', {
        limiter: name, store: 'redis',
      });
    }
    return;
  }
  if (storeEpisodes.get(name) !== true) {
    storeEpisodes.set(name, true);
    // REDIS_UNAVAILABLE -> MEMORY_DEGRADED transition (single-instance only).
    // This warn is ALSO the accidental scale-out detection signal (RR-02).
    logger.warn('[userRateLimiter] Redis unavailable — using in-memory limiter', {
      limiter: name, store: 'memory', degradation: true,
    });
  }
}

// 'ready'-event re-selection hook: advisory short-circuit only. The
// per-request isRedisReady() probe remains authoritative.
let redisReadyAdvisory = false;
const readyHookedClients = new WeakSet();
function installReadyHook() {
  try {
    const client = getRedis();
    if (client && typeof client.on === 'function' && !readyHookedClients.has(client)) {
      readyHookedClients.add(client);
      client.on('ready', () => {
        redisReadyAdvisory = true; // REDIS_RECOVERING signal — next request re-probes.
        logger.info('[userRateLimiter] Redis ready — re-selecting store');
      });
    }
  } catch {
    // getRedis() throws before connectRedis() resolves — expected at module load.
  }
}
installReadyHook();

function setAdmissionHeaders(res, max, remaining, resetAtMs) {
  res.set('X-RateLimit-Limit', max);
  res.set('X-RateLimit-Remaining', remaining);
  res.set('X-RateLimit-Reset', new Date(resetAtMs).toISOString());
  res.set('RateLimit-Limit', max);
  res.set('RateLimit-Remaining', remaining);
}

function rejectLimited(res, message, retryAfterSeconds) {
  res.set('Retry-After', retryAfterSeconds);
  return res.status(429).json({
    success: false,
    message,
    retryAfter: retryAfterSeconds,
  });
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
  const {
    windowMs, max, message, keyGenerator, failClosedOnRedisError,
    name, algorithm,
  } = config;
  const useSlidingWindowLog = algorithm === 'slidingWindowLog';

  return async (req, res, next) => {
    try {
      const userId = keyGenerator(req);
      if (!userId) return next(); // No user ID, skip rate limiting

      const redis = getRedis();
      let tuple;
      if (useSlidingWindowLog) {
        // SCRIPT B: atomic sliding-window log. Members are unique per request
        // (full crypto.randomUUID suffix) so same-millisecond concurrency can
        // never overwrite a member; expired members are pruned in-script and
        // the idle-user key expires windowMs after the newest insert.
        const now = Date.now();
        const member = `${now}:${crypto.randomUUID()}`;
        tuple = await redis.eval(
          SCRIPT_B, 1,
          `ratelimit:log:${name}:${userId}`,
          String(max), String(windowMs), String(now), member,
        );
      } else {
        // SCRIPT A: atomic fixed-window counter. Recovery branches preserve
        // the live count (TTL repair), fail closed on corrupt values and
        // WRONGTYPE keys, and never reset a live allowance to 1.
        tuple = await redis.eval(
          SCRIPT_A, 1,
          `ratelimit:user:${name}:${userId}`,
          String(max), String(windowMs),
        );
      }

      if (!Array.isArray(tuple)) {
        throw new Error('Invalid EVAL response shape from rate-limit script');
      }

      const marker = Number(tuple[tuple.length - 1]);

      if (marker === 2 || marker === 3) {
        // FAIL-CLOSED security markers. Log limiter name, script identity and
        // marker ONLY — never the userId, never the key, never user data.
        logger.warn('[userRateLimiter] security: rate-limit key unusable', {
          limiter: name,
          script: useSlidingWindowLog ? 'B' : 'A',
          marker,
        });
      }

      if (useSlidingWindowLog) {
        const [admittedCount, remaining, retryAfterMs] = tuple;
        if (Number(admittedCount) === -1 || marker === 3) {
          // Rejected: Retry-After derives from the oldest retained member's
          // score (oldest + windowMs - now), clamped to >= 1 second.
          const retryAfter = Math.max(1, Math.ceil(Number(retryAfterMs) / 1000));
          return rejectLimited(res, message, retryAfter);
        }
        setAdmissionHeaders(res, max, Number(remaining), Date.now() + Number(windowMs));
        return next();
      }

      const [count, remaining, ttlMs] = tuple;
      // Rejection contract: marker tuples and saturated/repair-blocked tuples
      // carry the remaining = -1 sentinel (see the SCRIPT A implementation
      // note), so admissions — including the max-th boundary admission — are
      // admitted exactly `max` times per window and nothing beyond that.
      if (marker === 2 || marker === 3 || Number(remaining) < 0 || Number(count) > Number(max)) {
        // Rejection (BR-3) or fail-closed marker tuple (BR-6/BR-7): the
        // marker tuples carry ttlMs = windowMs, so Retry-After is the full
        // window for persistent blocks and the true PTTL otherwise.
        const retryAfter = Math.max(1, Math.ceil(Number(ttlMs) / 1000));
        return rejectLimited(res, message, retryAfter);
      }
      setAdmissionHeaders(res, max, Number(remaining), Date.now() + Number(ttlMs));
      return next();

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

// Per-request store selection shared by BOTH limiter factories. The memory
// instance is pre-built and stable — its MemoryStore and counters survive
// every store switch, so no request is ever admitted uncounted and no
// ERR_ERL_CREATED_IN_REQUEST_HANDLER error can fire.
function dispatchWithStoreSelection(config, memoryLimiter, redisLimiter) {
  const { name } = config;
  return (req, res, next) => {
    installReadyHook();
    if (isRedisReady()) {
      noteStoreSelection(name, true);
      return redisLimiter(req, res, next);
    }
    noteStoreSelection(name, false);
    return memoryLimiter(req, res, next);
  };
}

function createUserRateLimiter(options = {}) {
  const config = normalizeUserLimiterOptions(options, options?.name);
  // Always create the memory limiter — it serves as the fallback for Redis failures.
  const memoryLimiter = createMemoryUserRateLimiter(config);
  const redisLimiter = createRedisUserRateLimiter(config, memoryLimiter);
  // PHASE 6: no construction-time store selection. The dm/groupChat limiters
  // built at route-module load time (before connectRedis() resolves) select
  // Redis per request through the same dispatch wrapper.
  return dispatchWithStoreSelection(config, memoryLimiter, redisLimiter);
}

function createCachedUserRateLimiter(name, options = {}) {
  const config = normalizeUserLimiterOptions(options, name);
  // Pre-build the memory limiter at module load time (not inside a request handler).
  // This avoids the express-rate-limit ERR_ERL_CREATED_IN_REQUEST_HANDLER error.
  const memoryLimiter = createMemoryUserRateLimiter(config);
  const redisLimiter = createRedisUserRateLimiter(config, memoryLimiter);
  // PHASE 6: per-request store selection replaces the sticky one-shot
  // selectedLimiter cache — Redis is re-selected on EVERY request.
  return dispatchWithStoreSelection(config, memoryLimiter, redisLimiter);
}

/**
 * Pre-configured rate limiters for common use cases.
 *
 * Each export pre-constructs its independent in-memory store, then selects
 * Redis or memory PER REQUEST. This preserves first-request backend selection
 * without constructing express-rate-limit during a request.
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
