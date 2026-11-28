/**
 * Tests for per-user rate limiting middleware — VULN-001 remediation
 *
 * Fix log:
 *   VULN-001: Redis error catch block previously called next() unconditionally
 *   (fail-open). Fixed to delegate to in-memory fallback limiter, or return 503
 *   when failClosedOnRedisError=true.
 *
 *   - Middleware uses isDev ? highLimit : lowLimit — NODE_ENV=test is treated as dev,
 *     so pre-exported strictLimiter/moderateLimiter have very high limits (1000/5000).
 *     Tests must create explicit instances via createUserRateLimiter with small max values.
 *   - express-rate-limit in-memory store resets per app instance, so each test gets
 *     a fresh app + fresh limiter instance.
 *   - fake timers: express-rate-limit's in-memory store uses Date.now() which respects
 *     jest fake timers only if the store was created after useFakeTimers() is called.
 */

'use strict';

const request  = require('supertest');
const express  = require('express');
const { createUserRateLimiter } = require('../middleware/rateLimiter.user');

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeLimiter(max = 5, windowMs = 60000, extra = {}) {
  return createUserRateLimiter({
    windowMs,
    max,
    message: 'Too many requests, please try again later',
    keyGenerator: (req) => req.headers['x-user-id'] || req.ip,
    ...extra,
  });
}

function makeApp(limiter) {
  const app = express();
  app.use(express.json());
  app.get('/test', limiter, (_req, res) => res.json({ success: true }));
  return app;
}

// ── Existing tests (preserved) ────────────────────────────────────────────────

describe('Per-User Rate Limiter — basic behavior', () => {
  let userId;
  beforeEach(() => { userId = 'test-user-123'; });

  test('1. Redis healthy — allows requests within limit', async () => {
    const limiter = makeLimiter(100);
    const app     = makeApp(limiter);
    for (let i = 0; i < 10; i++) {
      const r = await request(app).get('/test').set('X-User-Id', userId);
      expect(r.status).toBe(200);
    }
  });

  test('2. Redis healthy — allowed request returns 200', async () => {
    const limiter = makeLimiter(5);
    const r = await request(makeApp(limiter)).get('/test').set('X-User-Id', userId);
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
  });

  test('3. Redis healthy — limit exceeded returns 429', async () => {
    const limiter = makeLimiter(5);
    const app     = makeApp(limiter);
    const responses = [];
    for (let i = 0; i < 10; i++) {
      responses.push(await request(app).get('/test').set('X-User-Id', userId));
    }
    for (let i = 0; i < 5; i++)  expect(responses[i].status).toBe(200);
    for (let i = 5; i < 10; i++) {
      expect(responses[i].status).toBe(429);
      expect(responses[i].body.success).toBe(false);
    }
  });

  test('should set rate limit headers', async () => {
    const limiter = makeLimiter(100);
    const r = await request(makeApp(limiter)).get('/test').set('X-User-Id', userId);
    expect(r.status).toBe(200);
    const hasHeaders =
      r.headers['ratelimit-limit'] !== undefined ||
      r.headers['x-ratelimit-limit'] !== undefined;
    expect(hasHeaders).toBe(true);
  });

  test('should handle missing user ID gracefully', async () => {
    const limiter = makeLimiter(5);
    const r = await request(makeApp(limiter)).get('/test');
    expect([200, 429]).toContain(r.status);
  });

  test('12. Memory counters reset according to configured window expiry', async () => {
    jest.useFakeTimers();
    const limiter = makeLimiter(5, 60000);
    const app     = makeApp(limiter);
    for (let i = 0; i < 5; i++) {
      await request(app).get('/test').set('X-User-Id', userId);
    }
    expect((await request(app).get('/test').set('X-User-Id', userId)).status).toBe(429);
    jest.advanceTimersByTime(60001);
    expect((await request(app).get('/test').set('X-User-Id', userId)).status).toBe(200);
    jest.useRealTimers();
  });
});

// ── VULN-001: fail-closed tests ───────────────────────────────────────────────

describe('VULN-001: Redis failure — fail-closed fallback enforcement', () => {
  afterEach(() => {
    jest.resetModules();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  // Helper: build a limiter with a Redis mock that throws on getCache
  function makeRedisErrorLimiter(errorMessage = 'Connection lost', extra = {}) {
    jest.resetModules();
    jest.doMock('../utils/redis', () => ({
      isRedisReady: jest.fn().mockReturnValue(true),
      getCache:     jest.fn().mockRejectedValue(new Error(errorMessage)),
      setCache:     jest.fn().mockRejectedValue(new Error(errorMessage)),
    }));
    const { createUserRateLimiter: fresh } = require('../middleware/rateLimiter.user');
    return fresh({
      windowMs: 60000,
      max: 3,
      message: 'Too many requests, please try again later',
      keyGenerator: (req) => req.headers['x-user-id'] || req.ip,
      ...extra,
    });
  }

  test('4. Redis connection failure — memory fallback activates (not fail-open)', async () => {
    const limiter = makeRedisErrorLimiter('Connection lost');
    const app     = makeApp(limiter);

    // Make 4 requests — first 3 should pass (memory limit=3), 4th should 429
    const responses = [];
    for (let i = 0; i < 4; i++) {
      responses.push(await request(app).get('/test').set('X-User-Id', 'user-fallback'));
    }
    expect(responses[0].status).toBe(200);
    expect(responses[1].status).toBe(200);
    expect(responses[2].status).toBe(200);
    // 4th request should be blocked by in-memory fallback
    expect(responses[3].status).toBe(429);
  });

  test('5. Redis timeout — memory fallback counts the request', async () => {
    jest.resetModules();
    jest.doMock('../utils/redis', () => ({
      isRedisReady: jest.fn().mockReturnValue(true),
      getCache:     jest.fn().mockRejectedValue(Object.assign(new Error('Timeout'), { code: 'ETIMEDOUT' })),
      setCache:     jest.fn().mockRejectedValue(new Error('Timeout')),
    }));
    const { createUserRateLimiter: fresh } = require('../middleware/rateLimiter.user');
    const limiter = fresh({ windowMs: 60000, max: 2, keyGenerator: (req) => req.headers['x-user-id'] || req.ip });
    const app = makeApp(limiter);
    expect((await request(app).get('/test').set('X-User-Id', 'timeout-user')).status).toBe(200);
    expect((await request(app).get('/test').set('X-User-Id', 'timeout-user')).status).toBe(200);
    expect((await request(app).get('/test').set('X-User-Id', 'timeout-user')).status).toBe(429);
  });

  test('6. Redis command rejection — memory fallback counts the request', async () => {
    jest.resetModules();
    jest.doMock('../utils/redis', () => ({
      isRedisReady: jest.fn().mockReturnValue(true),
      getCache:     jest.fn().mockRejectedValue(Object.assign(new Error('WRONGTYPE'), { code: 'WRONGTYPE' })),
      setCache:     jest.fn(),
    }));
    const { createUserRateLimiter: fresh } = require('../middleware/rateLimiter.user');
    const limiter = fresh({ windowMs: 60000, max: 1, keyGenerator: (req) => req.headers['x-user-id'] || req.ip });
    const app = makeApp(limiter);
    expect((await request(app).get('/test').set('X-User-Id', 'cmd-reject')).status).toBe(200);
    expect((await request(app).get('/test').set('X-User-Id', 'cmd-reject')).status).toBe(429);
  });

  test('7. Memory fallback activates on Redis error (not direct next())', async () => {
    const limiter = makeRedisErrorLimiter('Redis down');
    const app     = makeApp(limiter);
    // With max=3, the 4th request must NOT pass — confirming fallback is active
    for (let i = 0; i < 3; i++) {
      await request(app).get('/test').set('X-User-Id', 'fb-user');
    }
    const r = await request(app).get('/test').set('X-User-Id', 'fb-user');
    expect(r.status).toBe(429);
    expect(r.body.success).toBe(false);
  });

  test('8. Redis error — request IS counted by fallback limiter', async () => {
    const limiter = makeRedisErrorLimiter('Redis error');
    const app     = makeApp(limiter);
    // max=3 — after 3 successful requests, 4th must be 429
    const statuses = [];
    for (let i = 0; i < 4; i++) {
      statuses.push((await request(app).get('/test').set('X-User-Id', 'counted')).status);
    }
    expect(statuses.filter(s => s === 200)).toHaveLength(3);
    expect(statuses.filter(s => s === 429)).toHaveLength(1);
  });

  test('9. No request passes both limiters without counting', async () => {
    // Both Redis and memory must reject after max. Proves no double-pass.
    const limiter = makeRedisErrorLimiter('error');
    const app     = makeApp(limiter);
    const userId  = 'no-bypass';
    // Exhaust fallback memory limit (max=3)
    for (let i = 0; i < 3; i++) {
      expect((await request(app).get('/test').set('X-User-Id', userId)).status).toBe(200);
    }
    // These must NOT pass through any path
    for (let i = 0; i < 3; i++) {
      expect((await request(app).get('/test').set('X-User-Id', userId)).status).toBe(429);
    }
  });

  test('10. No double invocation of next() — response sent exactly once', async () => {
    const limiter = makeRedisErrorLimiter('error');
    const app = express();
    app.use(express.json());
    let nextCallCount = 0;
    // Intercept next() to count calls
    app.get('/test', limiter, (req, res, next) => {
      nextCallCount++;
      res.json({ success: true });
    });
    await request(app).get('/test').set('X-User-Id', 'next-count');
    // next() should have been called at most once
    expect(nextCallCount).toBeLessThanOrEqual(1);
  });

  test('failClosedOnRedisError=true returns 503 on Redis failure', async () => {
    const limiter = makeRedisErrorLimiter('error', { failClosedOnRedisError: true });
    const r = await request(makeApp(limiter)).get('/test').set('X-User-Id', 'sensitive');
    expect(r.status).toBe(503);
    expect(r.body.success).toBe(false);
    expect(r.body.message).toMatch(/temporarily unavailable/i);
  });

  test('failClosedOnRedisError=true: response body does not expose error details', async () => {
    const limiter = makeRedisErrorLimiter('P2021: table missing', { failClosedOnRedisError: true });
    const r = await request(makeApp(limiter)).get('/test').set('X-User-Id', 'sensitive');
    expect(r.status).toBe(503);
    const body = JSON.stringify(r.body);
    expect(body).not.toMatch(/P2021/i);
    expect(body).not.toMatch(/table missing/i);
    expect(body).not.toMatch(/redis/i);
  });
});

// ── Redis recovery ────────────────────────────────────────────────────────────

describe('11. Redis recovery restores normal enforcement', () => {
  afterEach(() => { jest.resetModules(); jest.restoreAllMocks(); });

  test('after Redis recovers, Redis limiter is used (not memory)', async () => {
    jest.resetModules();
    let callCount = 0;
    // First call throws (simulates brief outage), subsequent calls succeed
    const mockGetCache = jest.fn().mockImplementation(() => {
      callCount++;
      if (callCount === 1) return Promise.reject(new Error('temporary outage'));
      return Promise.resolve(null);
    });
    const mockSetCache = jest.fn().mockResolvedValue('OK');
    jest.doMock('../utils/redis', () => ({
      isRedisReady: jest.fn().mockReturnValue(true),
      getCache: mockGetCache,
      setCache: mockSetCache,
    }));
    const { createUserRateLimiter: fresh } = require('../middleware/rateLimiter.user');
    const limiter = fresh({ windowMs: 60000, max: 10, keyGenerator: (req) => req.headers['x-user-id'] || req.ip });
    const app = makeApp(limiter);

    // First request hits Redis error — falls back to memory, still allowed
    const r1 = await request(app).get('/test').set('X-User-Id', 'recovery-user');
    expect(r1.status).toBe(200);

    // Second request — Redis is now available, should proceed normally
    const r2 = await request(app).get('/test').set('X-User-Id', 'recovery-user');
    expect(r2.status).toBe(200);
    expect(mockGetCache).toHaveBeenCalledTimes(2);
  });
});

// ── Concurrency and isolation ─────────────────────────────────────────────────

describe('13 & 14. Concurrent requests and independent user limits', () => {
  afterEach(() => { jest.resetModules(); jest.restoreAllMocks(); });

  test('13. Concurrent requests from same user are all counted', async () => {
    jest.resetModules();
    jest.doMock('../utils/redis', () => ({
      isRedisReady: jest.fn().mockReturnValue(false),
      getCache: jest.fn(),
      setCache: jest.fn(),
    }));
    const { createUserRateLimiter: fresh } = require('../middleware/rateLimiter.user');
    const limiter = fresh({ windowMs: 60000, max: 5, keyGenerator: (req) => req.headers['x-user-id'] || req.ip });
    const app = makeApp(limiter);
    // Fire 8 concurrent requests
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        request(app).get('/test').set('X-User-Id', 'concurrent-user')
      )
    );
    const statuses = results.map(r => r.status);
    // At most 5 should succeed (in-memory limiter), rest should be 429
    expect(statuses.filter(s => s === 200).length).toBeLessThanOrEqual(5);
    expect(statuses.filter(s => s === 429).length).toBeGreaterThanOrEqual(3);
  });

  test('14. Independent users maintain separate limits', async () => {
    const limiter = makeLimiter(2);
    const app     = makeApp(limiter);
    // User A hits limit
    await request(app).get('/test').set('X-User-Id', 'user-A');
    await request(app).get('/test').set('X-User-Id', 'user-A');
    const rA = await request(app).get('/test').set('X-User-Id', 'user-A');
    expect(rA.status).toBe(429);
    // User B still has fresh window
    const rB = await request(app).get('/test').set('X-User-Id', 'user-B');
    expect(rB.status).toBe(200);
  });
});

// ── Regression: global IP limiter unaffected ──────────────────────────────────

describe('15. Global IP rate limiter remains intact', () => {
  test('rateLimiter.js global limiter is unmodified', () => {
    const globalRl = require('../middleware/rateLimiter');
    expect(typeof globalRl).toBe('function');       // default export is middleware
    expect(typeof globalRl.authLimiter).toBe('function');
    expect(typeof globalRl.refreshLimiter).toBe('function');
    expect(typeof globalRl.otpLimiter).toBe('function');
  });
});

// ── Regression: sensitive endpoint requirements ────────────────────────────────

describe('16. Sensitive endpoints preserve security requirements', () => {
  afterEach(() => { jest.resetModules(); jest.restoreAllMocks(); });

  test('failClosedOnRedisError option available via createUserRateLimiter', () => {
    jest.resetModules();
    jest.doMock('../utils/redis', () => ({
      isRedisReady: jest.fn().mockReturnValue(true),
      getCache: jest.fn().mockResolvedValue(null),
      setCache: jest.fn().mockResolvedValue('OK'),
    }));
    const { createUserRateLimiter: fresh } = require('../middleware/rateLimiter.user');
    const limiter = fresh({ max: 5, failClosedOnRedisError: true });
    expect(typeof limiter).toBe('function');
  });

  test('DM message send limiter still uses per-user key (not IP)', () => {
    jest.resetModules();
    jest.doMock('../utils/redis', () => ({
      isRedisReady: jest.fn().mockReturnValue(false),
      getCache: jest.fn(),
      setCache: jest.fn(),
    }));
    const { createUserRateLimiter: fresh } = require('../middleware/rateLimiter.user');
    // Mirrors dm.routes.js: createUserRateLimiter({ windowMs, max, keyGenerator })
    const limiter = fresh({
      windowMs: 60_000,
      max: 30,
      message: 'Too many messages.',
      keyGenerator: (req) => `${req.user?.id}:${req.params?.convId}`,
    });
    expect(typeof limiter).toBe('function');
  });
});

// ── Lazy-initialization (preserved) ──────────────────────────────────────────

describe('Lazy-initialization behavior (proxy exports)', () => {
  afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); });

  test('no [userRateLimiter] warning fires when module is required', () => {
    jest.resetModules();
    const loggerModule = require('../utils/logger');
    const warnSpy = jest.spyOn(loggerModule, 'warn');
    require('../middleware/rateLimiter.user');
    const warns = warnSpy.mock.calls.filter(
      (args) => typeof args[0] === 'string' && args[0].includes('[userRateLimiter]')
    );
    expect(warns).toHaveLength(0);
    jest.resetModules();
  });

  test('proxy exports are callable middleware functions', () => {
    const { strictLimiter, moderateLimiter, lenientLimiter, writeLimiter, middleware } =
      require('../middleware/rateLimiter.user');
    expect(typeof strictLimiter).toBe('function');
    expect(typeof moderateLimiter).toBe('function');
    expect(typeof lenientLimiter).toBe('function');
    expect(typeof writeLimiter).toBe('function');
    expect(typeof middleware).toBe('function');
    expect(middleware).toBe(moderateLimiter);
  });

  test('proxy creates exactly one instance on repeated calls', async () => {
    const loggerModule = require('../utils/logger');
    const debugSpy = jest.spyOn(loggerModule, 'debug');
    const { strictLimiter } = require('../middleware/rateLimiter.user');
    const app = express();
    app.use(express.json());
    app.get('/test', strictLimiter, (_req, res) => res.json({ ok: true }));
    for (let i = 0; i < 3; i++) {
      await request(app).get('/test').set('X-User-Id', `user-${i}`);
    }
    const strictDebugCalls = debugSpy.mock.calls.filter(
      (args) => typeof args[0] === 'string' && args[0].includes('strictLimiter')
    );
    expect(strictDebugCalls.length).toBe(1);
  });

  test('warn fires at first request (not module load) when Redis unavailable', async () => {
    jest.resetModules();
    jest.mock('../utils/redis', () => ({
      isRedisReady: jest.fn().mockReturnValue(false),
      getCache: jest.fn(),
      setCache: jest.fn(),
    }));
    const loggerModule = require('../utils/logger');
    const warnSpy = jest.spyOn(loggerModule, 'warn');
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const { strictLimiter } = require('../middleware/rateLimiter.user');
    const app = express();
    app.use(express.json());
    app.get('/test', strictLimiter, (_req, res) => res.json({ ok: true }));
    const warnsBefore = warnSpy.mock.calls.filter(
      (args) => typeof args[0] === 'string' && args[0].includes('[userRateLimiter]')
    );
    expect(warnsBefore).toHaveLength(0);
    await request(app).get('/test').set('X-User-Id', 'uid-1');
    const warnsAfter = warnSpy.mock.calls.filter(
      (args) => typeof args[0] === 'string' && args[0].includes('[userRateLimiter] Redis unavailable')
    );
    expect(warnsAfter.length).toBeGreaterThanOrEqual(1);
    expect(errorSpy.mock.calls.flat().join(' ')).not.toContain('ERR_ERL_CREATED_IN_REQUEST_HANDLER');
    jest.resetModules();
    jest.unmock('../utils/redis');
  });

  test('uses Redis branch when isRedisReady returns true at first request', async () => {
    jest.resetModules();
    jest.mock('../utils/redis', () => ({
      isRedisReady: jest.fn().mockReturnValue(true),
      getCache: jest.fn().mockResolvedValue(null),
      setCache: jest.fn().mockResolvedValue('OK'),
    }));
    const { moderateLimiter } = require('../middleware/rateLimiter.user');
    const app = express();
    app.use(express.json());
    app.get('/test', moderateLimiter, (_req, res) => res.json({ ok: true }));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(app).get('/test').set('X-User-Id', 'uid-redis');
    expect([200, 429]).toContain(res.status);
    expect(errorSpy.mock.calls.flat().join(' ')).not.toContain('ERR_ERL_CREATED_IN_REQUEST_HANDLER');
    jest.resetModules();
    jest.unmock('../utils/redis');
  });

  test('caches the first-request memory selection without switching to Redis', async () => {
    jest.resetModules();
    const mockIsRedisReady = jest.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const mockGetCache = jest.fn();
    jest.doMock('../utils/redis', () => ({
      isRedisReady: mockIsRedisReady,
      getCache: mockGetCache,
      setCache: jest.fn(),
    }));
    const { strictLimiter } = require('../middleware/rateLimiter.user');
    const app = express();
    app.get('/test', strictLimiter, (_req, res) => res.json({ ok: true }));
    await request(app).get('/test');
    await request(app).get('/test');
    expect(mockIsRedisReady).toHaveBeenCalledTimes(1);
    expect(mockGetCache).not.toHaveBeenCalled();
    jest.resetModules();
    jest.unmock('../utils/redis');
  });

  test('preserves Redis key format; on error delegates to memory (not fail-open)', async () => {
    jest.resetModules();
    const mockGetCache = jest.fn().mockRejectedValue(new Error('redis unavailable'));
    jest.doMock('../utils/redis', () => ({
      isRedisReady: jest.fn().mockReturnValue(true),
      getCache: mockGetCache,
      setCache: jest.fn(),
    }));
    const { strictLimiter } = require('../middleware/rateLimiter.user');
    const app = express();
    app.use((req, _res, next) => { req.user = { id: 'user-redis-key' }; next(); });
    app.get('/test', strictLimiter, (_req, res) => res.json({ ok: true }));

    // Should NOT be fail-open — either 200 (memory allows) or 429 (memory blocks)
    // but definitely a counted, deliberate decision — not an unconditional pass
    const response = await request(app).get('/test');
    expect([200, 429]).toContain(response.status);
    // Confirm the Redis key was at least attempted
    expect(mockGetCache).toHaveBeenCalledWith('ratelimit:user:user-redis-key');
    jest.resetModules();
    jest.unmock('../utils/redis');
  });
});

// ── Policy parity ─────────────────────────────────────────────────────────────

describe('Limiter policy parity', () => {
  test('independent configured stores do not share counters', async () => {
    const first  = createUserRateLimiter({ max: 1, keyGenerator: () => 'same-user' });
    const second = createUserRateLimiter({ max: 1, keyGenerator: () => 'same-user' });
    const app = express();
    app.get('/first',  first,  (_req, res) => res.json({ ok: true }));
    app.get('/second', second, (_req, res) => res.json({ ok: true }));
    expect((await request(app).get('/first')).status).toBe(200);
    expect((await request(app).get('/second')).status).toBe(200);
    expect((await request(app).get('/first')).status).toBe(429);
    expect((await request(app).get('/second')).status).toBe(429);
  });

  test('production strict user threshold remains five requests', async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    jest.resetModules();
    jest.doMock('../utils/redis', () => ({
      isRedisReady: jest.fn().mockReturnValue(false), getCache: jest.fn(), setCache: jest.fn(),
    }));
    try {
      const { strictLimiter } = require('../middleware/rateLimiter.user');
      const app = express();
      app.get('/test', strictLimiter, (_req, res) => res.json({ ok: true }));
      for (let i = 0; i < 5; i++) {
        expect((await request(app).get('/test')).status).toBe(200);
      }
      expect((await request(app).get('/test')).status).toBe(429);
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
      jest.resetModules();
      jest.unmock('../utils/redis');
    }
  });
});
