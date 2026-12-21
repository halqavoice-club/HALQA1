/**
 * Tests for per-user rate limiting middleware — VULN-001 + PHASE 6 remediation
 *
 * Fix log:
 *   VULN-001: Redis error catch block previously called next() unconditionally
 *   (fail-open). Fixed to delegate to in-memory fallback limiter, or return 503
 *   when failClosedOnRedisError=true.
 *
 *   PHASE 6 (scope §1.1 entry 7 / report §5.4): the non-atomic
 *   getCache/setCache Redis path and the sticky lazy selectedLimiter cache are
 *   replaced by atomic EVAL (SCRIPT A / SCRIPT B) and per-request store
 *   selection. This file applies the revision-4 legacy-test disposition:
 *     - 15 legacy blocks RETAINED-AS-IS (L01–L06, L17–L19, L21–L23, L25, L29–L30)
 *     - 12 legacy blocks MIGRATED into the named RL tests below
 *       (L07–L16, L26, L28 → RL-AT-06, RL-RD-01, RL-RD-02, RL-CM-01, RL-CM-02)
 *     - 3 legacy blocks RETIRED (L20 construction smoke — subsumed by RL-AT-06
 *       and RL-NS coverage; L24 lazy-init debug-line count and L27 sticky
 *       first-request memory selection — both superseded by the per-request
 *       selection assertions inside RL-RD-01 and RL-RD-02)
 *   Final composition: exactly 28 named RL tests (RL-NS-01..08, RL-AT-01..09
 *   including the +8 augmentation RL-AT-08/09 and RL-SW-01..06, RL-RD-01..02,
 *   RL-CM-01..03) plus the 15 retained legacy blocks = 43 Jest test blocks.
 *
 *   Every Redis-path mock exposes `getRedis: () => ({ eval: mockEval })`
 *   alongside `isRedisReady`, so the named EVAL-branch tests genuinely
 *   exercise the Redis path instead of coincidentally passing on the memory
 *   fallback.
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
const fs       = require('fs');
const path     = require('path');

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeLimiter(max = 5, windowMs = 60000, extra = {}) {
  const { createUserRateLimiter } = require('../middleware/rateLimiter.user');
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

// Redis-module mock factory. `ready` may be a boolean or a jest.fn(). The eval
// implementation is what makes the EVAL branch genuine: the middleware calls
// getRedis().eval(script, numKeys, key, ...argv) and we assert on those calls.
function redisModuleWith({ ready = true, evalImpl } = {}) {
  const mockEval = typeof evalImpl === 'function' ? jest.fn(evalImpl) : jest.fn();
  const module = {
    isRedisReady: typeof ready === 'function' ? ready : jest.fn(() => ready),
    getRedis: () => ({ eval: mockEval }),
    getCache: jest.fn(),
    setCache: jest.fn(),
  };
  return { module, mockEval, isRedisReady: module.isRedisReady };
}

function freshRateLimiterModule(redisMockModule) {
  jest.resetModules();
  jest.doMock('../utils/redis', () => redisMockModule);
  return require('../middleware/rateLimiter.user');
}

function spyUserRateLimiterLogger() {
  const loggerModule = require('../utils/logger');
  return {
    warn: jest.spyOn(loggerModule, 'warn'),
    info: jest.spyOn(loggerModule, 'info'),
    debug: jest.spyOn(loggerModule, 'debug'),
  };
}

// ── SCRIPT A simulator (mirrors the transcribed Lua branch map) ────────────────
// Records the Redis command ops per key so tests can prove branch behavior
// (SET only on BR-1/BR-5, PEXPIRE repair without SET, INCR-only admits,
// no DEL anywhere).
function makeScriptAState() {
  return {
    map: new Map(),          // key -> { value, expireAt }
    corruptValue: undefined,  // when set, GET returns this raw string
    corruptKeys: new Set(),   // keys whose GET returns corruptValue
    wrongTypeKeys: new Set(), // keys that raise WRONGTYPE inside GET
    ops: [],                  // flat op log: 'SET:<key>', 'PEXPIRE:<key>', 'INCR:<key>'
  };
}

function scriptASimulator(state) {
  return (script, numKeys, key, maxStr, windowMsStr) => {
    const max      = Number(maxStr);
    const windowMs = Number(windowMsStr);
    const now      = Date.now();

    if (state.wrongTypeKeys.has(key)) {
      // BR-7: pcall(GET) raised WRONGTYPE — fail closed, marker 3, no writes.
      return [max, -1, windowMs, 3];
    }

    const entry = state.map.get(key) || null;
    let current;
    if (entry && state.corruptKeys.has(key) && state.corruptValue !== undefined) {
      current = state.corruptValue;
    } else if (!entry) {
      current = false; // BR-1 precondition: GET returned false
    } else {
      current = String(entry.value);
    }

    if (current === false) {
      state.map.set(key, { value: 1, expireAt: now + windowMs });
      state.ops.push(`SET:${key}`, `PEXPIRE:${key}`);
      return [1, max - 1, windowMs, 0];
    }

    // BR-6 Layer 1: strict canonical-decimal pattern guard.
    if (typeof current !== 'string' || !/^-?\d+$/.test(current) || current.length > 19) {
      return [max, -1, windowMs, 2];
    }
    // BR-6 Layer 2: tonumber defense-in-depth.
    const count = Number(current);
    if (!Number.isFinite(count) || !Number.isInteger(count) || count < 0 || count > 2 ** 53) {
      return [max, -1, windowMs, 2];
    }

    // Real Redis returns -2 for a missing key and 0+ otherwise; -1 is reserved
    // for "key exists without a TTL". The simulator models that exactly, so the
    // BR-4 repair branch and the BR-5 lapsed-window branch cannot collide.
    const noTtl = entry.expireAt === null;
    const pttl = noTtl ? -1 : entry.expireAt - now;
    if (noTtl) {
      // BR-4: TTL repair — PEXPIRE only, count preserved.
      state.ops.push(`PEXPIRE:${key}`);
      entry.expireAt = now + windowMs;
      if (count >= max) return [count, -1, windowMs, 1];
      entry.value = count + 1;
      state.ops.push(`INCR:${key}`);
      return [entry.value, max - entry.value, windowMs, 1];
    }
    if (pttl <= 0) {
      // BR-5: window lapsed — fresh init.
      state.map.set(key, { value: 1, expireAt: now + windowMs });
      state.ops.push(`SET:${key}`, `PEXPIRE:${key}`);
      return [1, max - 1, windowMs, 0];
    }
    if (count >= max) {
      // BR-3: reject — no increment, no TTL touch.
      return [count, -1, pttl, 0];
    }
    // BR-2: admit.
    entry.value = count + 1;
    state.ops.push(`INCR:${key}`);
    return [entry.value, max - entry.value, pttl, 0];
  };
}

// ── SCRIPT B simulator (mirrors the transcribed sliding-window log) ────────────
function makeScriptBState() {
  return {
    map: new Map(),          // key -> { members: [{score, member}], expireAt }
    wrongTypeKeys: new Set(),
    pruned: 0,
    lastZaddCount: 0,
  };
}

function scriptBSimulator(state) {
  return (script, numKeys, key, maxStr, windowMsStr, nowStr, member) => {
    const max      = Number(maxStr);
    const windowMs = Number(windowMsStr);
    const now      = Number(nowStr);

    if (state.wrongTypeKeys.has(key)) {
      return [-1, 0, windowMs, windowMs, 3];
    }
    let entry = state.map.get(key);
    if (!entry) { entry = { members: [], expireAt: null }; state.map.set(key, entry); }

    const before = entry.members.length;
    entry.members = entry.members.filter((m) => m.score > now - windowMs);
    state.pruned += before - entry.members.length;

    if (entry.members.length >= max) {
      const oldest = entry.members[0];
      const retryAfterMs = Math.max(1, oldest.score + windowMs - now);
      const ttl = entry.expireAt && entry.expireAt > now ? entry.expireAt - now : windowMs;
      return [-1, 0, retryAfterMs, ttl, 0];
    }
    if (!entry.members.some((m) => m.member === member)) {
      entry.members.push({ score: now, member });
    }
    state.lastZaddCount = entry.members.length;
    entry.expireAt = now + windowMs; // PEXPIRE after newest insert
    return [entry.members.length, max - entry.members.length, 0, windowMs, 0];
  };
}

// ── Named RL tests — PHASE 6 baseline (20) + owner-approved augmentation (8) ──

describe('RL-NS — limiter naming, key namespace and config threading', () => {
  afterEach(() => { jest.resetModules(); jest.restoreAllMocks(); jest.useRealTimers(); jest.unmock('../utils/redis'); });

  function buildNamedLimiter(name, options) {
    const { module, mockEval } = redisModuleWith({ ready: true, evalImpl: () => [1, 4, 60000, 0] });
    const mod = freshRateLimiterModule(module);
    const limiter = mod.createCachedUserRateLimiter(name, Object.assign({
      windowMs: 60000, max: 5,
      keyGenerator: (req) => req.user?.id || req.headers['x-user-id'],
    }, options));
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { id: 'ns-user' }; next(); });
    app.get('/test', limiter, (_req, res) => res.json({ success: true }));
    return { app, mockEval };
  }

  test('RL-NS-01 — named cached limiter isolates its counter key as ratelimit:user:{name}:{userId}', async () => {
    const { app, mockEval } = buildNamedLimiter('nsLimiter');
    const r = await request(app).get('/test');
    expect(r.status).toBe(200);
    expect(mockEval).toHaveBeenCalledTimes(1);
    expect(mockEval.mock.calls[0][2]).toBe('ratelimit:user:nsLimiter:ns-user');
  });

  test('RL-NS-02 — slidingWindowLog limiter uses the ratelimit:log:{name}:{userId} queue-log key', async () => {
    const { app, mockEval } = buildNamedLimiter('queueLike', { algorithm: 'slidingWindowLog' });
    const r = await request(app).get('/test');
    expect(r.status).toBe(200);
    expect(mockEval).toHaveBeenCalledTimes(1);
    expect(mockEval.mock.calls[0][2]).toBe('ratelimit:log:queueLike:ns-user');
    expect(mockEval.mock.calls[0][0]).toContain('SCRIPT B');
  });

  test('RL-NS-03 — nameless createUserRateLimiter instances get distinct process-unique anon:{n} names', async () => {
    const { module, mockEval } = redisModuleWith({ ready: true, evalImpl: () => [1, 4, 60000, 0] });
    const mod = freshRateLimiterModule(module);
    const l1 = mod.createUserRateLimiter({ windowMs: 60000, max: 5, keyGenerator: () => 'anon-user' });
    const l2 = mod.createUserRateLimiter({ windowMs: 60000, max: 5, keyGenerator: () => 'anon-user' });
    const app = express();
    app.use(express.json());
    app.get('/one', l1, (_req, res) => res.json({ ok: 1 }));
    app.get('/two', l2, (_req, res) => res.json({ ok: 2 }));
    await request(app).get('/one');
    await request(app).get('/two');
    const keys = mockEval.mock.calls.map((c) => c[2]);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
    keys.forEach((k) => expect(k).toMatch(/^ratelimit:user:anon:\d+:anon-user$/));
  });

  test('RL-NS-04 — queue raise and cancel share exactly ONE queueRateLimiter instance and budget', () => {
    const routesSrc = fs.readFileSync(path.join(__dirname, '..', 'routes', 'voice.routes.js'), 'utf8');
    expect((routesSrc.match(/queueRateLimiter = createCachedUserRateLimiter/g) || []).length).toBe(1);
    expect(routesSrc).toMatch(
      /createCachedUserRateLimiter\('queueRateLimiter', \{\s*windowMs: 60 \* 1000,\s*max: 30,\s*failClosedOnRedisError: true,\s*algorithm: 'slidingWindowLog'\s*\}\);/s
    );
    expect(routesSrc).toMatch(/queue\/raise',\s+queueRateLimiter,/);
    expect(routesSrc).toMatch(/queue\/cancel',\s+queueRateLimiter,/);
    // The shared instance is referenced exactly by the two queue routes plus
    // its single declaration — no second queue limiter exists.
    expect((routesSrc.match(/queueRateLimiter/g) || []).length).toBe(4);
  });

  test('RL-NS-05 — joinRateLimiter is configured fail-closed on Redis error (503 posture)', () => {
    const routesSrc = fs.readFileSync(path.join(__dirname, '..', 'routes', 'voice.routes.js'), 'utf8');
    const start = routesSrc.indexOf('const joinRateLimiter');
    const block = routesSrc.slice(start, routesSrc.indexOf('});', start) + 3);
    expect(block).toContain("createCachedUserRateLimiter('joinRateLimiter'");
    expect(block).toContain('windowMs: 60 * 1000');
    expect(block).toContain('max: 10');
    expect(block).toContain('failClosedOnRedisError: true');
    expect(block).not.toContain('algorithm'); // join stays on the SCRIPT A counter default
  });

  test('RL-NS-06 — limiter-name registry: all eight cached limiter names are unique and non-empty', () => {
    const routesSrc = fs.readFileSync(path.join(__dirname, '..', 'routes', 'voice.routes.js'), 'utf8');
    const mwSrc = fs.readFileSync(path.join(__dirname, '..', 'middleware', 'rateLimiter.user.js'), 'utf8');
    const names = [
      ...(routesSrc.match(/createCachedUserRateLimiter\('([^']+)'/g) || []),
      ...(mwSrc.match(/createCachedUserRateLimiter\('([^']+)'/g) || []),
    ].map((s) => s.replace(/createCachedUserRateLimiter\('|'/g, ''));
    expect(names.length).toBeGreaterThanOrEqual(8);
    names.forEach((n) => expect(n.length).toBeGreaterThan(0));
    expect(new Set(names).size).toBe(names.length);
    ['strictLimiter', 'moderateLimiter', 'lenientLimiter', 'writeLimiter',
     'joinRateLimiter', 'livekitTokenRateLimiter', 'muteRateLimiter', 'queueRateLimiter']
      .forEach((expected) => expect(names).toContain(expected));
  });

  test('RL-NS-07 — default algorithm is the SCRIPT A counter: counter key, no log member argument', async () => {
    const { app, mockEval } = buildNamedLimiter('defaultAlgo');
    const r = await request(app).get('/test');
    expect(r.status).toBe(200);
    const call = mockEval.mock.calls[0];
    expect(call[0]).toContain('SCRIPT A');
    expect(call[1]).toBe(1);
    expect(call[2]).toMatch(/^ratelimit:user:defaultAlgo:/);
    expect(call).toHaveLength(5); // script, numKeys, key, max, windowMs — no member arg
  });

  test('RL-NS-08 — windowMs/max config is threaded into the EVAL arguments as decimal strings', async () => {
    const { module, mockEval } = redisModuleWith({ ready: true, evalImpl: () => [1, 29, 60000, 0] });
    const mod = freshRateLimiterModule(module);
    const counterLimiter = mod.createCachedUserRateLimiter('cfgCounter', {
      windowMs: 60000, max: 30, keyGenerator: () => 'cfg-user',
    });
    const logLimiter = mod.createCachedUserRateLimiter('cfgLog', {
      windowMs: 60000, max: 30, algorithm: 'slidingWindowLog', keyGenerator: () => 'cfg-user',
    });
    const app = express();
    app.use(express.json());
    app.get('/counter', counterLimiter, (_req, res) => res.json({ ok: 1 }));
    app.get('/log', logLimiter, (_req, res) => res.json({ ok: 2 }));
    await request(app).get('/counter');
    await request(app).get('/log');
    const counterCall = mockEval.mock.calls[0];
    const logCall = mockEval.mock.calls[1];
    expect(counterCall[3]).toBe('30');
    expect(counterCall[4]).toBe('60000');
    expect(logCall[3]).toBe('30');
    expect(logCall[4]).toBe('60000');
    expect(logCall[5]).toMatch(/^\d+$/);          // now (ms since epoch)
    expect(logCall[6]).toMatch(/^\d+:[0-9a-f-]{36}$/); // now:crypto.randomUUID()
  });
});

describe('RL-AT — SCRIPT A atomicity, recovery branches and fail-closed markers', () => {
  afterEach(() => { jest.resetModules(); jest.restoreAllMocks(); jest.useRealTimers(); jest.unmock('../utils/redis'); });

  function buildCounterLimiter(state, options = {}) {
    const { module, mockEval } = redisModuleWith({ ready: true, evalImpl: scriptASimulator(state) });
    const mod = freshRateLimiterModule(module);
    const limiter = mod.createUserRateLimiter({
      windowMs: options.windowMs || 60000,
      max: options.max || 5,
      keyGenerator: () => options.userId || 'at-user',
      ...(options.failClosedOnRedisError ? { failClosedOnRedisError: true } : {}),
    });
    const app = express();
    app.use(express.json());
    app.get('/test', limiter, (_req, res) => res.json({ success: true }));
    return { app, mockEval };
  }

  function seedKey(state, key, value, expireAt) {
    state.map.set(key, { value, expireAt });
  }

  test('RL-AT-01 — exactly max concurrent admissions; the (max+1)th concurrent request is rejected', async () => {
    const state = makeScriptAState();
    const { app } = buildCounterLimiter(state, { max: 30 });
    const results = await Promise.all(
      Array.from({ length: 31 }, () => request(app).get('/test'))
    );
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(30);
    expect(statuses.filter((s) => s === 429)).toHaveLength(1);
  });

  test('RL-AT-02 — fresh window initializes in ONE atomic EVAL round trip (SET + PEXPIRE only)', async () => {
    const state = makeScriptAState();
    const { app, mockEval } = buildCounterLimiter(state, { max: 5 });
    await request(app).get('/test');
    await request(app).get('/test');
    // Exactly one EVAL per request — no multi-round-trip GET/SET sequence.
    expect(mockEval).toHaveBeenCalledTimes(2);
    const key = mockEval.mock.calls[0][2];
    // The fresh-key op log is exactly SET then PEXPIRE: no observable
    // intermediate state exists between the two writes.
    expect(state.ops.slice(0, 2)).toEqual([`SET:${key}`, `PEXPIRE:${key}`]);
    expect(mockEval.mock.calls[0][0]).toContain('BR-1: key absent or expired');
  });

  test('RL-AT-03 — TTL is anchored at the first write: admit INCRs never extend or reset it', async () => {
    const state = makeScriptAState();
    const { app, mockEval } = buildCounterLimiter(state, { max: 5 });
    const statuses = [];
    for (let i = 0; i < 3; i++) {
      statuses.push((await request(app).get('/test')).status);
    }
    expect(statuses).toEqual([200, 200, 200]); // three admissions through the EVAL branch
    const key = mockEval.mock.calls[0][2];
    // The first admission initializes the window (SET + PEXPIRE only); every
    // later admission performs exactly one INCR and NO further PEXPIRE — the
    // TTL stays anchored at the first write of the window.
    expect(state.ops).toEqual([
      `SET:${key}`, `PEXPIRE:${key}`, `INCR:${key}`, `INCR:${key}`,
    ]);
    expect(mockEval.mock.calls[0][0]).toContain('TTL stays anchored');
  });

  test('RL-AT-04 — window expiry starts a fresh counter (BR-5 reinit), not a live-allowance reset', async () => {
    jest.useFakeTimers();
    const state = makeScriptAState();
    const { app, mockEval } = buildCounterLimiter(state, { max: 2, windowMs: 1000 });
    expect((await request(app).get('/test')).status).toBe(200);
    expect((await request(app).get('/test')).status).toBe(200);
    expect((await request(app).get('/test')).status).toBe(429);
    jest.advanceTimersByTime(1001);
    expect((await request(app).get('/test')).status).toBe(200);
    const key = mockEval.mock.calls[0][2];
    // A second SET appears ONLY after the window lapsed (BR-5).
    expect(state.ops.filter((op) => op.startsWith(`SET:${key}`))).toHaveLength(2);
  });

  test('RL-AT-05 — a rejected request neither increments the counter nor touches the TTL', async () => {
    const state = makeScriptAState();
    const { app, mockEval } = buildCounterLimiter(state, { max: 3 });
    for (let i = 0; i < 3; i++) await request(app).get('/test');
    const key = mockEval.mock.calls[0][2];
    const opsAtRejection = state.ops.slice();
    const r = await request(app).get('/test');
    expect(r.status).toBe(429);
    expect(r.headers['retry-after']).toBeDefined();
    expect(Number(r.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    // No additional INCR/PEXPIRE/SET ops and one EVAL probe for the reject.
    expect(state.ops).toEqual(opsAtRejection);
    expect(mockEval).toHaveBeenCalledTimes(4);
  });

  test('RL-AT-06 — EVAL throw routes to memory fallback (or 503 when fail-closed); never fail-open, never double next()', async () => {
    // (a) Soft fallback: connection-class EVAL failure counted exactly once per request.
    {
      const { module } = redisModuleWith({ ready: true, evalImpl: () => Promise.reject(new Error('Connection lost')) });
      const mod = freshRateLimiterModule(module);
      const limiter = mod.createUserRateLimiter({ windowMs: 60000, max: 3, keyGenerator: () => 'fb-user' });
      const app = express();
      app.use(express.json());
      let handlerCalls = 0;
      app.get('/test', limiter, (_req, res) => { handlerCalls++; res.json({ success: true }); });
      const statuses = [];
      for (let i = 0; i < 4; i++) statuses.push((await request(app).get('/test')).status);
      expect(statuses.filter((s) => s === 200)).toHaveLength(3);
      expect(statuses.filter((s) => s === 429)).toHaveLength(1);
      expect(handlerCalls).toBe(3); // next() dispatched at most once per admitted request
    }
    // (b) Timeout-class EVAL failure is counted by the fallback limiter.
    {
      const timeoutErr = Object.assign(new Error('Timeout'), { code: 'ETIMEDOUT' });
      const { module } = redisModuleWith({ ready: true, evalImpl: () => Promise.reject(timeoutErr) });
      const mod = freshRateLimiterModule(module);
      const limiter = mod.createUserRateLimiter({ windowMs: 60000, max: 1, keyGenerator: () => 'timeout-user' });
      const app = makeApp(limiter);
      expect((await request(app).get('/test')).status).toBe(200);
      expect((await request(app).get('/test')).status).toBe(429);
    }
    // (c) Command-rejection-class EVAL failure is counted by the fallback limiter.
    {
      const rejectErr = Object.assign(new Error('WRONGTYPE'), { code: 'WRONGTYPE' });
      const { module } = redisModuleWith({ ready: true, evalImpl: () => Promise.reject(rejectErr) });
      const mod = freshRateLimiterModule(module);
      const limiter = mod.createUserRateLimiter({ windowMs: 60000, max: 1, keyGenerator: () => 'cmd-reject' });
      const app = makeApp(limiter);
      expect((await request(app).get('/test')).status).toBe(200);
      expect((await request(app).get('/test')).status).toBe(429);
    }
    // (d) failClosedOnRedisError=true returns 503 whose body leaks no error details.
    {
      const { module } = redisModuleWith({
        ready: true,
        evalImpl: () => Promise.reject(new Error('P2021: table missing')),
      });
      const mod = freshRateLimiterModule(module);
      const limiter = mod.createUserRateLimiter({
        windowMs: 60000, max: 5, failClosedOnRedisError: true, keyGenerator: () => 'sensitive',
      });
      const r = await request(makeApp(limiter)).get('/test');
      expect(r.status).toBe(503);
      expect(r.body.success).toBe(false);
      expect(r.body.message).toMatch(/temporarily unavailable/i);
      const body = JSON.stringify(r.body);
      expect(body).not.toMatch(/P2021/i);
      expect(body).not.toMatch(/table missing/i);
      expect(body).not.toMatch(/redis/i);
    }
  });

  test('RL-AT-07 — TTL repair (PTTL = -1) preserves the live count: PEXPIRE only, no SET, no reset to 1', async () => {
    const state = makeScriptAState();
    const { app, mockEval } = buildCounterLimiter(state, { max: 5 });
    const key = 'ratelimit:user:anon:1:at-user';
    seedKey(state, key, 3, null); // valid counter, NO TTL -> BR-4 repair branch
    const r = await request(app).get('/test');
    expect(r.status).toBe(200);
    expect(state.ops).toEqual([`PEXPIRE:${key}`, `INCR:${key}`]); // no SET anywhere
    const entry = state.map.get(key);
    expect(entry.value).toBe(4);           // count preserved and incremented, never reset to 1
    expect(entry.expireAt).not.toBeNull(); // expiration attached from now
    // Blocked sub-case: a repaired counter already at max stays blocked.
    seedKey(state, key, 5, null);
    const blocked = await request(app).get('/test');
    expect(blocked.status).toBe(429);
    expect(state.map.get(key).value).toBe(5); // still no reset to 1
    const repairScript = mockEval.mock.calls[0][0];
    expect(repairScript).toContain('BR-4');
    expect(repairScript).toContain('The count is PRESERVED verbatim');
  });

  test('RL-AT-08 — every invalid counter shape fails closed with marker 2, full-window Retry-After, no reset', async () => {
    const shapes = ['0x10', '1e2', '+5', ' 5', '2.5', '-3', '1e30', 'abc', ''];
    const state = makeScriptAState();
    const capturedScript = [];
    // The recorder corrupts the GET result for the target key on every call,
    // cycling through every invalid counter shape exactly once.
    const evalRecorder = (script, numKeys, key, maxStr, windowMsStr) => {
      capturedScript.push(script);
      const entry = state.map.get(key) || { value: 7, expireAt: Date.now() + 60000 };
      state.map.set(key, entry);
      state.corruptKeys.add(key);
      state.corruptValue = shapes[capturedScript.length - 1] ?? shapes[0];
      return scriptASimulator(state)(script, numKeys, key, maxStr, windowMsStr);
    };
    const { module } = redisModuleWith({ ready: true, evalImpl: evalRecorder });
    const mod = freshRateLimiterModule(module);
    // Spy AFTER the final module reset so the warn assertions observe the same
    // logger instance the fresh middleware module bound.
    const spies = spyUserRateLimiterLogger();
    const corruptLimiter = mod.createUserRateLimiter({ windowMs: 60000, max: 5, keyGenerator: () => 'corrupt-user' });
    const corruptApp = makeApp(corruptLimiter);
    const key = 'ratelimit:user:anon:1:corrupt-user';
    for (let i = 0; i < shapes.length; i++) {
      const r = await request(corruptApp).get('/test');
      expect(r.status).toBe(429);
      expect(r.headers['retry-after']).toBe('60'); // full-window Retry-After for marker 2
      expect(state.map.get(key).value).toBe(7);    // counter never reset to 1 for any invalid shape
    }
    // Security warn names limiter + marker only — never the user id or key.
    const securityWarns = spies.warn.mock.calls.filter(
      (args) => typeof args[0] === 'string' && args[0].includes('security: rate-limit key unusable')
    );
    expect(securityWarns.length).toBeGreaterThanOrEqual(shapes.length);
    securityWarns.forEach((args) => {
      const serialized = JSON.stringify(args);
      expect(serialized).toContain('"marker":2');
      expect(serialized).not.toContain('corrupt-user');
      expect(serialized).not.toContain('ratelimit:user:');
    });
    // Both guard layers are present in the transcribed script: the strict
    // canonical-decimal pattern guard (^%-?%d+$, length <= 19) and the tonumber
    // defense-in-depth checks (> 2^53, non-integral, negative).
    const scriptText = capturedScript[0];
    expect(scriptText).toContain("'^%-?%d+$'");
    expect(scriptText).toContain('#current > 19');
    expect(scriptText).toContain('2^53');
    expect(scriptText).toContain('math.floor');
  });

  test('RL-AT-09 — WRONGTYPE fails closed via pcall: marker 3, no DEL, persistent block', async () => {
    const state = makeScriptAState();
    const { module, mockEval } = redisModuleWith({ ready: true, evalImpl: scriptASimulator(state) });
    const mod = freshRateLimiterModule(module);
    const spies = spyUserRateLimiterLogger();
    const limiter = mod.createUserRateLimiter({ windowMs: 60000, max: 5, keyGenerator: () => 'wrongtype-user' });
    const app = makeApp(limiter);
    const key = 'ratelimit:user:anon:1:wrongtype-user';
    state.wrongTypeKeys.add(key);
    const first = await request(app).get('/test');
    expect(first.status).toBe(429);
    expect(first.headers['retry-after']).toBe('60');
    // The block PERSISTS across requests until operator clearance.
    const second = await request(app).get('/test');
    expect(second.status).toBe(429);
    expect(second.headers['retry-after']).toBe('60');
    // No write op of any kind was recorded for the WRONGTYPE key.
    expect(state.ops.filter((op) => op.endsWith(key))).toHaveLength(0);
    // The script never deletes an unknown key: no DEL command is transcribed.
    expect(mockEval.mock.calls[0][0]).not.toContain("redis.call('DEL'");
    expect(mockEval.mock.calls[0][0]).toContain('pcall');
    const securityWarns = spies.warn.mock.calls.filter(
      (args) => typeof args[0] === 'string' && args[0].includes('security: rate-limit key unusable')
    );
    expect(securityWarns.length).toBeGreaterThanOrEqual(2);
    securityWarns.forEach((args) => {
      const serialized = JSON.stringify(args);
      expect(serialized).toContain('"marker":3');
      expect(serialized).not.toContain('wrongtype-user');
    });
  });
});

describe('RL-RD — Redis degradation and recovery store dispatch', () => {
  afterEach(() => { jest.resetModules(); jest.restoreAllMocks(); jest.useRealTimers(); jest.unmock('../utils/redis'); });

  test('RL-RD-01 — per-request selection counts every admission exactly once and emits no lazy-init debug line', async () => {
    const readyMock = jest.fn(() => false);
    const { module, mockEval } = redisModuleWith({ ready: readyMock, evalImpl: () => [1, 4, 60000, 0] });
    const mod = freshRateLimiterModule(module);
    const spies = spyUserRateLimiterLogger();
    const limiter = mod.createUserRateLimiter({ windowMs: 60000, max: 2, keyGenerator: () => 'rd-user' });
    const app = makeApp(limiter);
    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push((await request(app).get('/test')).status);
    expect(statuses).toEqual([200, 200, 429]); // no uncounted admission across selection
    expect(readyMock).toHaveBeenCalledTimes(3); // one selection consultation per request
    expect(mockEval).not.toHaveBeenCalled();    // memory store handled all three
    const lazyDebugs = spies.debug.mock.calls.filter(
      (args) => typeof args[0] === 'string' && args[0].includes('Lazy-initializing')
    );
    expect(lazyDebugs).toHaveLength(0); // retired sticky-selection behavior is gone
  });

  test('RL-RD-02 — readiness is re-probed on EVERY request and dispatch switches to the EVAL branch on recovery', async () => {
    const state = makeScriptAState();
    const readyMock = jest.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const { module, mockEval } = redisModuleWith({ ready: readyMock, evalImpl: scriptASimulator(state) });
    const mod = freshRateLimiterModule(module);
    const spies = spyUserRateLimiterLogger();
    const limiter = mod.createUserRateLimiter({ windowMs: 60000, max: 3, keyGenerator: () => 'recovery-user' });
    const app = makeApp(limiter);
    // Request 1: Redis unavailable -> memory fallback, still allowed.
    expect((await request(app).get('/test')).status).toBe(200);
    expect(mockEval).toHaveBeenCalledTimes(0);
    // Requests 2-4: Redis ready again -> EVAL branch governs decisions; the
    // third Redis admission consumes the boundary slot (remaining = 0).
    expect((await request(app).get('/test')).status).toBe(200);
    expect((await request(app).get('/test')).status).toBe(200);
    expect((await request(app).get('/test')).status).toBe(200);
    expect((await request(app).get('/test')).status).toBe(429);
    expect(mockEval).toHaveBeenCalledTimes(4);
    expect(mockEval.mock.calls[0][2]).toMatch(/ratelimit:user:anon:\d+:recovery-user/);
    // The probe ran once per request — request count equals probe count.
    expect(readyMock).toHaveBeenCalledTimes(5);
    // Resumed-enforcement transition is logged once per outage episode.
    const resumed = spies.info.mock.calls.filter(
      (args) => typeof args[0] === 'string' && args[0].includes('Redis enforcement resumed')
    );
    expect(resumed).toHaveLength(1);
  });
});

describe('RL-CM — EVAL-path contract: keys, 429/body shape, admission headers', () => {
  afterEach(() => { jest.resetModules(); jest.restoreAllMocks(); jest.useRealTimers(); jest.unmock('../utils/redis'); });

  test('RL-CM-01 — EVAL KEYS[1] contract: ratelimit:user:strictLimiter:user-redis-key', async () => {
    const { module, mockEval } = redisModuleWith({ ready: true, evalImpl: () => [1, 999, 900000, 0] });
    const mod = freshRateLimiterModule(module);
    const { strictLimiter } = mod;
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { id: 'user-redis-key' }; next(); });
    app.get('/test', strictLimiter, (_req, res) => res.json({ ok: true }));
    const response = await request(app).get('/test');
    expect([200, 429]).toContain(response.status);
    expect(mockEval).toHaveBeenCalledTimes(1);
    expect(mockEval.mock.calls[0][2]).toBe('ratelimit:user:strictLimiter:user-redis-key');
    expect(mockEval.mock.calls[0][0]).toContain('SCRIPT A');
  });

  test('RL-CM-02 — EVAL-path admission returns 200 with success body and no ERR_ERL_CREATED_IN_REQUEST_HANDLER', async () => {
    const { module, mockEval } = redisModuleWith({ ready: true, evalImpl: () => [1, 4999, 900000, 0] });
    const mod = freshRateLimiterModule(module);
    const { moderateLimiter } = mod;
    const app = express();
    app.use(express.json());
    app.get('/test', moderateLimiter, (_req, res) => res.json({ ok: true }));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await request(app).get('/test').set('X-User-Id', 'uid-redis');
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(mockEval).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls.flat().join(' ')).not.toContain('ERR_ERL_CREATED_IN_REQUEST_HANDLER');
    } finally {
      errorSpy.mockRestore();
    }
  });

  test('RL-CM-03 — EVAL-path admission carries rate-limit headers; EVAL-path rejection carries Retry-After', async () => {
    const callCount = { n: 0 };
    const { module } = redisModuleWith({
      ready: true,
      evalImpl: () => { callCount.n += 1; return callCount.n <= 1 ? [1, 4, 60000, 0] : [5, -1, 60000, 0]; },
    });
    const mod = freshRateLimiterModule(module);
    const limiter = mod.createUserRateLimiter({ windowMs: 60000, max: 5, keyGenerator: () => 'hdr-user' });
    const app = makeApp(limiter);
    const admitted = await request(app).get('/test');
    expect(admitted.status).toBe(200);
    const hasLimitHeader =
      admitted.headers['ratelimit-limit'] !== undefined ||
      admitted.headers['x-ratelimit-limit'] !== undefined;
    expect(hasLimitHeader).toBe(true);
    const rejected = await request(app).get('/test');
    expect(rejected.status).toBe(429);
    expect(rejected.headers['retry-after']).toBe('60');
    expect(rejected.body.success).toBe(false);
  });
});

describe('RL-SW — SCRIPT B sliding-window log contract (queue raise/cancel)', () => {
  afterEach(() => { jest.resetModules(); jest.restoreAllMocks(); jest.useRealTimers(); jest.unmock('../utils/redis'); });

  function buildQueueLimiter(state, options = {}) {
    const { module, mockEval } = redisModuleWith({ ready: true, evalImpl: scriptBSimulator(state) });
    const mod = freshRateLimiterModule(module);
    const limiter = mod.createCachedUserRateLimiter('queueRateLimiter', {
      windowMs: 60000,
      max: 30,
      failClosedOnRedisError: true,
      algorithm: 'slidingWindowLog',
      keyGenerator: () => 'queue-user',
      ...options,
    });
    const app = express();
    app.use(express.json());
    app.post('/raise', limiter, (_req, res) => res.json({ raised: true }));
    app.delete('/cancel', limiter, (_req, res) => res.json({ raised: false }));
    return { app, mockEval };
  }

  test('RL-SW-01 — exact rolling-window enforcement: no 2x burst across a fixed-window boundary', async () => {
    jest.useFakeTimers();
    const base = Date.now();
    jest.setSystemTime(base);
    const state = makeScriptBState();
    const { app } = buildQueueLimiter(state);
    // 30 operations admitted near the END of what a fixed window would call
    // window N (t = base + 59500).
    jest.setSystemTime(base + 59500);
    for (let i = 0; i < 30; i++) {
      expect((await request(app).post('/raise')).status).toBe(200);
    }
    // 1500 ms later a fixed-window limiter anchored at `base` would have RESET
    // and admitted a fresh burst. The rolling window must still reject.
    jest.setSystemTime(base + 61000);
    const burst = await request(app).post('/raise');
    expect(burst.status).toBe(429);
    expect(burst.headers['retry-after']).toBeDefined();
  });

  test('RL-SW-02 — same-millisecond concurrent requests insert DISTINCT members; ZCARD equals admissions', async () => {
    jest.useFakeTimers();
    const frozen = Date.now();
    jest.setSystemTime(frozen);
    const state = makeScriptBState();
    const { app, mockEval } = buildQueueLimiter(state);
    const results = await Promise.all(
      Array.from({ length: 10 }, () => request(app).post('/raise'))
    );
    expect(results.map((r) => r.status).filter((s) => s === 200)).toHaveLength(10);
    const members = mockEval.mock.calls.map((c) => c[6]);
    expect(new Set(members).size).toBe(10); // unique members under shared timestamp
    members.forEach((m) => expect(m).toMatch(/^\d+:[0-9a-f-]{36}$/)); // full UUID suffix
    const key = mockEval.mock.calls[0][2];
    expect(state.map.get(key).members.length).toBe(10);
  });

  test('RL-SW-03 — Retry-After derives from the oldest retained member (oldest + windowMs - now)', async () => {
    jest.useFakeTimers();
    const base = Date.now();
    jest.setSystemTime(base);
    const state = makeScriptBState();
    const { app, mockEval } = buildQueueLimiter(state);
    for (let i = 0; i < 30; i++) await request(app).post('/raise');
    jest.setSystemTime(base + 10000);
    const rejected = await request(app).post('/raise');
    expect(rejected.status).toBe(429);
    // oldest member score = base; wait = base + 60000 - (base + 10000) = 50000 ms -> 50 s.
    expect(rejected.headers['retry-after']).toBe('50');
    expect(mockEval.mock.calls[0][0]).toContain('retryAfterMs = oldestTs + windowMs - now');
  });

  test('RL-SW-04 — expired members are pruned on every request; only in-window members count', async () => {
    jest.useFakeTimers();
    const base = Date.now();
    jest.setSystemTime(base);
    const state = makeScriptBState();
    const { app, mockEval } = buildQueueLimiter(state);
    for (let i = 0; i < 5; i++) await request(app).post('/raise');
    const key = mockEval.mock.calls[0][2];
    expect(state.map.get(key).members.length).toBe(5);
    expect(state.pruned).toBe(0);
    jest.setSystemTime(base + 61000); // every retained member is now out of window
    const after = await request(app).post('/raise');
    expect(after.status).toBe(200);
    expect(state.pruned).toBe(5);         // all expired records removed by the prune
    expect(state.map.get(key).members.length).toBe(1); // only the new member counts
    expect(mockEval.mock.calls[0][0]).toContain('ZREMRANGEBYSCORE');
  });

  test('RL-SW-05 — rejection happens BEFORE insertion: rejected requests add no member', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(Date.now());
    const state = makeScriptBState();
    const { app, mockEval } = buildQueueLimiter(state);
    for (let i = 0; i < 30; i++) await request(app).post('/raise');
    const key = mockEval.mock.calls[0][2];
    expect(state.map.get(key).members.length).toBe(30);
    for (let i = 0; i < 5; i++) {
      expect((await request(app).post('/raise')).status).toBe(429);
    }
    expect(state.map.get(key).members.length).toBe(30); // no ZADD reached at count >= max
    expect(mockEval.mock.calls[0][0]).toContain('if count >= max then');
  });

  test('RL-SW-06 — idle-user key expires windowMs after the newest insert (PEXPIRE)', async () => {
    jest.useFakeTimers();
    const base = Date.now();
    jest.setSystemTime(base);
    const state = makeScriptBState();
    const { app, mockEval } = buildQueueLimiter(state);
    const firstAt = base + 5000;
    jest.setSystemTime(firstAt);
    await request(app).post('/raise');
    const secondAt = base + 20000;
    jest.setSystemTime(secondAt);
    await request(app).post('/raise');
    const key = mockEval.mock.calls[0][2];
    expect(state.map.get(key).expireAt - secondAt).toBe(60000); // PEXPIRE after newest insert
    expect(mockEval.mock.calls[0][0]).toContain("PEXPIRE', KEYS[1], windowMs");
  });
});

// ── Retained legacy tests (disposition §1.5: RETAINED-AS-IS) ───────────────────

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

// ── Concurrency and isolation (retained) ───────────────────────────────────────

describe('13 & 14. Concurrent requests and independent user limits', () => {
  afterEach(() => { jest.resetModules(); jest.restoreAllMocks(); });

  test('13. Concurrent requests from same user are all counted', async () => {
    jest.resetModules();
    jest.doMock('../utils/redis', () => ({
      isRedisReady: jest.fn().mockReturnValue(false),
      getRedis: () => ({ eval: jest.fn() }),
      getCache: jest.fn(),
      setCache: jest.fn(),
    }));
    const { createUserRateLimiter: fresh } = require('../middleware/rateLimiter.user');
    const limiter = fresh({ windowMs: 60000, max: 5, keyGenerator: (req) => req.headers['x-user-id'] || req.ip });
    const app = makeApp(limiter);
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        request(app).get('/test').set('X-User-Id', 'concurrent-user')
      )
    );
    const statuses = results.map(r => r.status);
    expect(statuses.filter(s => s === 200).length).toBeLessThanOrEqual(5);
    expect(statuses.filter(s => s === 429).length).toBeGreaterThanOrEqual(3);
  });

  test('14. Independent users maintain separate limits', async () => {
    const limiter = makeLimiter(2);
    const app     = makeApp(limiter);
    await request(app).get('/test').set('X-User-Id', 'user-A');
    await request(app).get('/test').set('X-User-Id', 'user-A');
    const rA = await request(app).get('/test').set('X-User-Id', 'user-A');
    expect(rA.status).toBe(429);
    const rB = await request(app).get('/test').set('X-User-Id', 'user-B');
    expect(rB.status).toBe(200);
  });
});

// ── Regression: global IP limiter unaffected (retained) ────────────────────────

describe('15. Global IP rate limiter remains intact', () => {
  test('rateLimiter.js global limiter is unmodified', () => {
    const globalRl = require('../middleware/rateLimiter');
    expect(typeof globalRl).toBe('function');       // default export is middleware
    expect(typeof globalRl.authLimiter).toBe('function');
    expect(typeof globalRl.refreshLimiter).toBe('function');
    expect(typeof globalRl.otpLimiter).toBe('function');
  });
});

// ── Regression: sensitive endpoint requirements (retained DM construction) ────

describe('16. Sensitive endpoints preserve security requirements', () => {
  afterEach(() => { jest.resetModules(); jest.restoreAllMocks(); });

  test('DM message send limiter still uses per-user key (not IP)', () => {
    jest.resetModules();
    jest.doMock('../utils/redis', () => ({
      isRedisReady: jest.fn().mockReturnValue(false),
      getRedis: () => ({ eval: jest.fn() }),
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

// ── Proxy export behavior (retained) ──────────────────────────────────────────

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

  test('warn fires at first request (not module load) when Redis unavailable', async () => {
    jest.resetModules();
    jest.mock('../utils/redis', () => ({
      isRedisReady: jest.fn().mockReturnValue(false),
      getRedis: () => ({ eval: jest.fn() }),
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
});

// ── Policy parity (retained) ───────────────────────────────────────────────────

describe('Limiter policy parity', () => {
  test('independent configured stores do not share counters', async () => {
    const { createUserRateLimiter } = require('../middleware/rateLimiter.user');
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
      isRedisReady: jest.fn().mockReturnValue(false),
      getRedis: () => ({ eval: jest.fn() }),
      getCache: jest.fn(),
      setCache: jest.fn(),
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
