/**
 * PHASE 6 — RL-U-01..07 — Voice queue raise/cancel rate-limit unit tests
 *
 * Scope §1.1 entry 9 / report §5.4. Verifies the queueRateLimiter contract:
 * at most 30 COMBINED raise/cancel operations per user in any rolling
 * 60-second period, exact Retry-After, window reset, fail-closed posture on
 * Redis failure, and the raise/cancel SHARED budget.
 *
 * Redis-path mocks expose `getRedis: () => ({ eval: mockEval })` so the EVAL
 * branch (SCRIPT B) is genuinely exercised. No real Redis, DB or network.
 */

'use strict';

const request = require('supertest');
const express = require('express');
const fs = require('fs');
const path = require('path');

// ── Helpers ──────────────────────────────────────────────────────────────────
function redisModuleWith({ ready = true, evalImpl } = {}) {
  const mockEval = typeof evalImpl === 'function' ? jest.fn(evalImpl) : jest.fn();
  return {
    module: {
      isRedisReady: typeof ready === 'function' ? ready : jest.fn(() => ready),
      getRedis: () => ({ eval: mockEval }),
      getCache: jest.fn(),
      setCache: jest.fn(),
    },
    mockEval,
  };
}

function freshRateLimiterModule(redisMockModule) {
  jest.resetModules();
  jest.doMock('../utils/redis', () => redisMockModule);
  return require('../middleware/rateLimiter.user');
}

function makeScriptBState() {
  return { map: new Map(), wrongTypeKeys: new Set(), pruned: 0 };
}

function scriptBSimulator(state) {
  return (script, numKeys, key, maxStr, windowMsStr, nowStr, member) => {
    const max = Number(maxStr), windowMs = Number(windowMsStr), now = Number(nowStr);
    let entry = state.map.get(key);
    if (!entry) { entry = { members: [], expireAt: null }; state.map.set(key, entry); }
    const before = entry.members.length;
    entry.members = entry.members.filter((m) => m.score > now - windowMs);
    state.pruned += before - entry.members.length;
    if (entry.members.length >= max) {
      const oldest = entry.members[0];
      const retryAfterMs = Math.max(1, oldest.score + windowMs - now);
      return [-1, 0, retryAfterMs, windowMs, 0];
    }
    if (!entry.members.some((m) => m.member === member)) entry.members.push({ score: now, member });
    entry.expireAt = now + windowMs;
    return [entry.members.length, max - entry.members.length, 0, windowMs, 0];
  };
}

function buildQueueApp(state, options = {}) {
  const { module, mockEval } = redisModuleWith({
    ready: options.ready !== undefined ? options.ready : true,
    evalImpl: options.evalImpl !== undefined ? options.evalImpl : scriptBSimulator(state),
  });
  const mod = freshRateLimiterModule(module);
  // Exactly the production queueRateLimiter configuration (voice.routes.js).
  const queueRateLimiter = mod.createCachedUserRateLimiter('queueRateLimiter', {
    windowMs: 60 * 1000,
    max: 30,
    failClosedOnRedisError: options.failClosed === false ? false : true,
    algorithm: 'slidingWindowLog',
    keyGenerator: () => options.userId || 'queue-user',
  });
  const app = express();
  app.use(express.json());
  // Both queue verbs share the SAME middleware instance — mirroring the route wiring.
  app.post('/voice/:id/queue/raise', queueRateLimiter, (_req, res) => res.json({ raised: true }));
  app.delete('/voice/:id/queue/cancel', queueRateLimiter, (_req, res) => res.json({ raised: false }));
  return { app, mockEval };
}

// ── Tests ────────────────────────────────────────────────────────────────────
describe('PHASE 6 — RL-U: voice queue raise/cancel rate limiter', () => {
  afterEach(() => { jest.resetModules(); jest.restoreAllMocks(); jest.useRealTimers(); jest.unmock('../utils/redis'); });

  test('RL-U-01 — production queue limiter configuration: 60s rolling window, max 30, fail-closed, slidingWindowLog', () => {
    const routesSrc = fs.readFileSync(path.join(__dirname, '..', 'routes', 'voice.routes.js'), 'utf8');
    expect(routesSrc).toMatch(
      /createCachedUserRateLimiter\('queueRateLimiter', \{\s*windowMs: 60 \* 1000,\s*max: 30,\s*failClosedOnRedisError: true,\s*algorithm: 'slidingWindowLog'\s*\}\);/s
    );
    expect(routesSrc).toMatch(/queue\/raise',\s+queueRateLimiter,/);
    expect(routesSrc).toMatch(/queue\/cancel',\s+queueRateLimiter,/);
  });

  test('RL-U-02 — 29 pass, 30th passes, 31st returns 429 with a Retry-After header', async () => {
    const state = makeScriptBState();
    const { app } = buildQueueApp(state);
    const statuses = [];
    for (let i = 0; i < 31; i++) {
      statuses.push((await request(app).post('/voice/r1/queue/raise')).status);
    }
    expect(statuses.slice(0, 29).every((s) => s === 200)).toBe(true);
    expect(statuses[29]).toBe(200);  // 30th combined operation still admitted
    expect(statuses[30]).toBe(429);  // 31st rejected
    const rejected = await request(app).post('/voice/r1/queue/raise');
    expect(rejected.status).toBe(429);
    expect(rejected.headers['retry-after']).toBeDefined();
    expect(Number(rejected.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(rejected.body.success).toBe(false);
  });

  test('RL-U-03 — the rolling window resets: after windowMs the user is admitted again', async () => {
    jest.useFakeTimers();
    const base = Date.now();
    jest.setSystemTime(base);
    const state = makeScriptBState();
    const { app } = buildQueueApp(state);
    for (let i = 0; i < 30; i++) {
      expect((await request(app).post('/voice/r1/queue/raise')).status).toBe(200);
    }
    expect((await request(app).post('/voice/r1/queue/raise')).status).toBe(429);
    jest.setSystemTime(base + 61000); // every retained member has left the window
    expect((await request(app).post('/voice/r1/queue/raise')).status).toBe(200);
  });

  test('RL-U-04 — Redis EVAL failure with soft fallback: memory store still enforces max 30', async () => {
    const { module } = redisModuleWith({
      ready: true,
      evalImpl: () => Promise.reject(new Error('Redis unavailable')),
    });
    const mod = freshRateLimiterModule(module);
    const softQueueLimiter = mod.createCachedUserRateLimiter('queueSoftProbe', {
      windowMs: 60 * 1000, max: 30, algorithm: 'slidingWindowLog',
      keyGenerator: () => 'soft-queue-user',
    });
    const app = express();
    app.use(express.json());
    app.post('/voice/:id/queue/raise', softQueueLimiter, (_req, res) => res.json({ raised: true }));
    const statuses = [];
    for (let i = 0; i < 31; i++) {
      statuses.push((await request(app).post('/voice/r1/queue/raise')).status);
    }
    expect(statuses.filter((s) => s === 200)).toHaveLength(30);
    expect(statuses.filter((s) => s === 429)).toHaveLength(1);
  });

  test('RL-U-05 — queue-shaped fail-closed posture: EVAL failure returns 503, never fail-open', async () => {
    const { module } = redisModuleWith({
      ready: true,
      evalImpl: () => Promise.reject(new Error('Connection lost')),
    });
    const mod = freshRateLimiterModule(module);
    const failClosedQueue = mod.createCachedUserRateLimiter('queueFailClosedProbe', {
      windowMs: 60 * 1000, max: 30, failClosedOnRedisError: true,
      algorithm: 'slidingWindowLog', keyGenerator: () => 'fc-queue-user',
    });
    const app = express();
    app.use(express.json());
    app.post('/voice/:id/queue/raise', failClosedQueue, (_req, res) => res.json({ raised: true }));
    const r = await request(app).post('/voice/r1/queue/raise');
    expect(r.status).toBe(503);
    expect(r.body.success).toBe(false);
    expect(JSON.stringify(r.body)).not.toMatch(/redis|Connection lost/i);
  });

  test('RL-U-06 — raise and cancel draw from ONE shared 30-operation budget across both verbs', async () => {
    const state = makeScriptBState();
    const { app, mockEval } = buildQueueApp(state);
    for (let i = 0; i < 15; i++) {
      expect((await request(app).post('/voice/r1/queue/raise')).status).toBe(200);
    }
    for (let i = 0; i < 15; i++) {
      expect((await request(app).delete('/voice/r1/queue/cancel')).status).toBe(200);
    }
    // Budget exhausted by the COMBINED stream — the next cancel is rejected.
    const overCancel = await request(app).delete('/voice/r1/queue/cancel');
    expect(overCancel.status).toBe(429);
    expect(overCancel.headers['retry-after']).toBeDefined();
    const overRaise = await request(app).post('/voice/r1/queue/raise');
    expect(overRaise.status).toBe(429);
    // One shared Redis log key served every admitted operation of both verbs.
    const keys = new Set(mockEval.mock.calls.map((c) => c[2]));
    expect(keys.size).toBe(1);
    expect([...keys][0]).toBe('ratelimit:log:queueRateLimiter:queue-user');
  });

  test('RL-U-07 — per-user isolation: distinct users each keep their own 30-operation budget', async () => {
    jest.useFakeTimers();
    const base = Date.now();
    jest.setSystemTime(base);
    const state = makeScriptBState();
    const { module, mockEval } = redisModuleWith({ ready: true, evalImpl: scriptBSimulator(state) });
    const mod = freshRateLimiterModule(module);
    const limiter = mod.createCachedUserRateLimiter('queueRateLimiter', {
      windowMs: 60 * 1000, max: 30, failClosedOnRedisError: true,
      algorithm: 'slidingWindowLog',
      keyGenerator: (req) => req.headers['x-user-id'],
    });
    const app = express();
    app.use(express.json());
    app.post('/voice/:id/queue/raise', limiter, (_req, res) => res.json({ raised: true }));
    for (let u = 1; u <= 3; u++) {
      for (let i = 0; i < 30; i++) {
        const r = await request(app).post('/voice/r1/queue/raise').set('X-User-Id', `user-${u}`);
        expect(r.status).toBe(200);
      }
      const over = await request(app).post('/voice/r1/queue/raise').set('X-User-Id', `user-${u}`);
      expect(over.status).toBe(429);
    }
    const keys = new Set(mockEval.mock.calls.map((c) => c[2]));
    expect(keys.size).toBe(3);
    keys.forEach((k) => expect(k).toMatch(/^ratelimit:log:queueRateLimiter:user-\d$/));
  });
});
