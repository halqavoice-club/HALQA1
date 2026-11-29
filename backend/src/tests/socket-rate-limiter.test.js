'use strict';

/**
 * socket-rate-limiter.test.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Tests for utils/socketRateLimiter.js
 *
 * Tests run entirely in-memory — no Redis, no DB, no network.
 * Redis is mocked; the in-memory fallback path is exercised directly.
 */

// ─── Mock Redis before requiring the module under test ───────────────────────
// The module lazy-requires './redis' inside checkSocketRateLimit.
// We set up a module-level mock so the require inside the function returns
// our controlled fake, then restore it after each test group.

let mockRedisReady = false;
let mockIncrValue  = 0;
let mockIncrError  = null;

jest.mock('../utils/redis', () => ({
  isRedisReady: () => mockRedisReady,
  getRedis: () => ({
    incr: jest.fn(async () => {
      if (mockIncrError) throw mockIncrError;
      mockIncrValue++;
      return mockIncrValue;
    }),
    expire: jest.fn(async () => 'OK'),
  }),
}));

// ─── Also mock the logger to suppress output during tests ────────────────────
jest.mock('../utils/logger', () => ({
  warn:  jest.fn(),
  error: jest.fn(),
  info:  jest.fn(),
  debug: jest.fn(),
}));

const {
  checkSocketRateLimit,
  SOCKET_RL_LIMITS,
  _memoryStore,
  _buildKey,
} = require('../utils/socketRateLimiter');

// ─── Helpers ─────────────────────────────────────────────────────────────────
function clearMemoryStore() {
  _memoryStore.clear();
}

function resetRedisState() {
  mockRedisReady = false;
  mockIncrValue  = 0;
  mockIncrError  = null;
}

beforeEach(() => {
  clearMemoryStore();
  resetRedisState();
});

// ─── 1. Module shape ──────────────────────────────────────────────────────────
describe('module exports', () => {
  test('exports checkSocketRateLimit function', () => {
    expect(typeof checkSocketRateLimit).toBe('function');
  });

  test('exports SOCKET_RL_LIMITS with the three required events', () => {
    expect(SOCKET_RL_LIMITS).toHaveProperty('school:join');
    expect(SOCKET_RL_LIMITS).toHaveProperty('feed:join:school');
    expect(SOCKET_RL_LIMITS).toHaveProperty('class:join');
  });

  test('each limit entry has max (number) and windowMs (number)', () => {
    for (const [event, cfg] of Object.entries(SOCKET_RL_LIMITS)) {
      expect(typeof cfg.max).toBe('number', `${event}.max should be a number`);
      expect(typeof cfg.windowMs).toBe('number', `${event}.windowMs should be a number`);
      expect(cfg.max).toBeGreaterThan(0);
      expect(cfg.windowMs).toBeGreaterThan(0);
    }
  });
});

// ─── 2. Unknown event passthrough ────────────────────────────────────────────
describe('unknown event passthrough', () => {
  test('returns true for an event not in SOCKET_RL_LIMITS', async () => {
    const result = await checkSocketRateLimit('user1', 'some:other:event');
    expect(result).toBe(true);
  });

  test('returns true when userId is falsy', async () => {
    const result = await checkSocketRateLimit('', 'school:join');
    expect(result).toBe(true);
  });

  test('returns true when userId is null', async () => {
    const result = await checkSocketRateLimit(null, 'school:join');
    expect(result).toBe(true);
  });
});

// ─── 3. In-memory fallback — basic allow/deny ─────────────────────────────────
describe('in-memory fallback (Redis unavailable)', () => {
  // Redis stays mocked as unavailable (mockRedisReady = false)

  test('allows the first call', async () => {
    expect(await checkSocketRateLimit('u1', 'school:join')).toBe(true);
  });

  test('allows calls up to the configured max', async () => {
    const max = SOCKET_RL_LIMITS['school:join'].max;
    for (let i = 0; i < max; i++) {
      expect(await checkSocketRateLimit('u2', 'school:join')).toBe(true);
    }
  });

  test('denies the (max + 1)th call within the same window', async () => {
    const max = SOCKET_RL_LIMITS['school:join'].max;
    for (let i = 0; i < max; i++) {
      await checkSocketRateLimit('u3', 'school:join');
    }
    expect(await checkSocketRateLimit('u3', 'school:join')).toBe(false);
  });

  test('limits are per-user — different users do not share counters', async () => {
    const max = SOCKET_RL_LIMITS['school:join'].max;
    // Exhaust user A
    for (let i = 0; i < max; i++) {
      await checkSocketRateLimit('userA', 'school:join');
    }
    // User B should still be allowed
    expect(await checkSocketRateLimit('userB', 'school:join')).toBe(true);
  });

  test('limits are per-event — exhausting school:join does not block class:join', async () => {
    const max = SOCKET_RL_LIMITS['school:join'].max;
    for (let i = 0; i < max + 1; i++) {
      await checkSocketRateLimit('u4', 'school:join');
    }
    // class:join has its own counter — should still be allowed
    expect(await checkSocketRateLimit('u4', 'class:join')).toBe(true);
  });

  test('window resets after expiry', async () => {
    const event = 'feed:join:school';
    const max   = SOCKET_RL_LIMITS[event].max;

    // Exhaust the window
    for (let i = 0; i < max; i++) {
      await checkSocketRateLimit('u5', event);
    }
    expect(await checkSocketRateLimit('u5', event)).toBe(false);

    // Manually expire the entry by backdating it
    const key = _buildKey('u5', event);
    const rec = _memoryStore.get(key);
    rec.expiresAt = Date.now() - 1; // in the past

    // Now a new call should start a fresh window and be allowed
    expect(await checkSocketRateLimit('u5', event)).toBe(true);
  });

  test('class:join has a higher default max than school:join', () => {
    expect(SOCKET_RL_LIMITS['class:join'].max).toBeGreaterThan(
      SOCKET_RL_LIMITS['school:join'].max
    );
  });
});

// ─── 4. Redis path — allow within limit ──────────────────────────────────────
describe('Redis path — requests within limit', () => {
  beforeEach(() => {
    mockRedisReady = true;
    mockIncrValue  = 0;
  });

  test('allows when INCR returns 1 (first hit)', async () => {
    mockIncrValue = 0; // next incr returns 1
    expect(await checkSocketRateLimit('u6', 'school:join')).toBe(true);
  });

  test('allows when INCR returns a value <= max', async () => {
    // Simulate counter already at max - 1
    mockIncrValue = SOCKET_RL_LIMITS['school:join'].max - 1;
    expect(await checkSocketRateLimit('u7', 'school:join')).toBe(true);
  });
});

// ─── 5. Redis path — deny when over limit ────────────────────────────────────
describe('Redis path — requests over limit', () => {
  beforeEach(() => {
    mockRedisReady = true;
  });

  test('denies when INCR returns max + 1', async () => {
    // Simulate counter already at max, so next incr = max + 1
    mockIncrValue = SOCKET_RL_LIMITS['school:join'].max;
    expect(await checkSocketRateLimit('u8', 'school:join')).toBe(false);
  });

  test('denies when INCR returns a value well above max', async () => {
    mockIncrValue = SOCKET_RL_LIMITS['school:join'].max + 100;
    expect(await checkSocketRateLimit('u9', 'school:join')).toBe(false);
  });
});

// ─── 6. Redis error fallback ──────────────────────────────────────────────────
describe('Redis error fallback to in-memory', () => {
  beforeEach(() => {
    mockRedisReady = true;
    mockIncrError  = new Error('ECONNREFUSED');
  });

  test('falls back to in-memory and allows first call', async () => {
    expect(await checkSocketRateLimit('u10', 'school:join')).toBe(true);
  });

  test('falls back to in-memory and correctly enforces limit', async () => {
    const max = SOCKET_RL_LIMITS['school:join'].max;
    for (let i = 0; i < max; i++) {
      await checkSocketRateLimit('u11', 'school:join');
    }
    // The (max+1)th call should be denied by the memory fallback
    expect(await checkSocketRateLimit('u11', 'school:join')).toBe(false);
  });

  test('does not throw when Redis errors', async () => {
    await expect(checkSocketRateLimit('u12', 'school:join')).resolves.not.toThrow();
  });
});

// ─── 7. Redis key format ──────────────────────────────────────────────────────
describe('Redis key builder (_buildKey)', () => {
  test('colons in event names are replaced with underscores', () => {
    const key = _buildKey('user123', 'school:join');
    expect(key).toBe('socket:rl:school_join:user:user123');
    // No raw colons from the event name in the key suffix
    expect(key).not.toContain('school:join');
  });

  test('feed:join:school key is correctly sanitized', () => {
    const key = _buildKey('abc', 'feed:join:school');
    expect(key).toBe('socket:rl:feed_join_school:user:abc');
  });

  test('class:join key is correctly sanitized', () => {
    const key = _buildKey('xyz', 'class:join');
    expect(key).toBe('socket:rl:class_join:user:xyz');
  });
});

// ─── 8. app.js integration — rate limiter is wired into join handlers ─────────
describe('app.js source verification — rate limiter applied to handlers', () => {
  let src;

  beforeAll(() => {
    const fs   = require('fs');
    const path = require('path');
    src = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
  });

  test('app.js imports checkSocketRateLimit from socketRateLimiter', () => {
    expect(src).toMatch(/require\(['"]\.\/utils\/socketRateLimiter['"]\)/);
    expect(src).toMatch(/checkSocketRateLimit/);
  });

  test('school:join handler calls checkSocketRateLimit', () => {
    // Extract the school:join handler block
    const match = src.match(/socket\.on\('school:join'[\s\S]*?socket\.on\('school:leave'/);
    expect(match).not.toBeNull();
    expect(match[0]).toContain("checkSocketRateLimit(userId, 'school:join')");
  });

  test('feed:join:school handler calls checkSocketRateLimit', () => {
    const match = src.match(/socket\.on\('feed:join:school'[\s\S]*?socket\.on\('feed:leave:school'/);
    expect(match).not.toBeNull();
    expect(match[0]).toContain("checkSocketRateLimit(userId, 'feed:join:school')");
  });

  test('class:join handler calls checkSocketRateLimit', () => {
    const match = src.match(/socket\.on\('class:join'[\s\S]*?socket\.on\('class:leave'/);
    expect(match).not.toBeNull();
    expect(match[0]).toContain("checkSocketRateLimit(userId, 'class:join')");
  });

  test('rate limit check appears before the loadMembership DB call in school:join', () => {
    const match = src.match(/socket\.on\('school:join'[\s\S]*?socket\.on\('school:leave'/);
    expect(match).not.toBeNull();
    const block = match[0];
    const rlPos = block.indexOf("checkSocketRateLimit(userId, 'school:join')");
    const dbPos = block.indexOf('loadMembership(userId, schoolId)');
    expect(rlPos).toBeGreaterThan(-1);
    expect(dbPos).toBeGreaterThan(-1);
    expect(rlPos).toBeLessThan(dbPos); // RL check runs before DB query
  });

  test('rate limit check appears before the loadMembership DB call in feed:join:school', () => {
    const match = src.match(/socket\.on\('feed:join:school'[\s\S]*?socket\.on\('feed:leave:school'/);
    expect(match).not.toBeNull();
    const block = match[0];
    const rlPos = block.indexOf("checkSocketRateLimit(userId, 'feed:join:school')");
    const dbPos = block.indexOf('loadMembership(userId, schoolId)');
    expect(rlPos).toBeGreaterThan(-1);
    expect(dbPos).toBeGreaterThan(-1);
    expect(rlPos).toBeLessThan(dbPos);
  });

  test('rate limit check appears before DB calls in class:join', () => {
    const match = src.match(/socket\.on\('class:join'[\s\S]*?socket\.on\('class:leave'/);
    expect(match).not.toBeNull();
    const block = match[0];
    const rlPos = block.indexOf("checkSocketRateLimit(userId, 'class:join')");
    const dbPos = block.indexOf('prisma.class.findFirst');
    expect(rlPos).toBeGreaterThan(-1);
    expect(dbPos).toBeGreaterThan(-1);
    expect(rlPos).toBeLessThan(dbPos);
  });
});
