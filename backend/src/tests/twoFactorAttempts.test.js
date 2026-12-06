'use strict';
/**
 * AUTH-022: twoFactorAttempts module (real implementation)
 * ─────────────────────────────────────────────────────────────────────────────
 * Tests:
 *   1. The real module imports and exports the three functions.
 *   2. checkFailedAttempts returns { blocked: false } when under the limit.
 *   3. checkFailedAttempts returns { blocked: true } when at/over the limit.
 *   4. recordFailedAttempt increments the counter via Redis incr and sets TTL.
 *   5. clearFailedAttempts resets the counter via Redis del.
 *   6. When Redis is unavailable the check fails OPEN (not blocked).
 */

// ── Redis mock — variable name prefixed with 'mock' so Jest hoisting allows it ──
const mockRedisModule = {
  isRedisReady: jest.fn(() => true),
  getRedis: jest.fn(),
};
jest.mock('../utils/redis', () => mockRedisModule);

jest.mock('../utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const {
  checkFailedAttempts,
  recordFailedAttempt,
  clearFailedAttempts,
} = require('../utils/twoFactorAttempts');

const USER_ID = 'user-2fa';
const KEY     = `auth:2fa_backup:fail:${USER_ID}`;

function mockRedisClient(overrides = {}) {
  return {
    get:    jest.fn().mockResolvedValue(null),
    incr:   jest.fn().mockResolvedValue(1),
    expire: jest.fn().mockResolvedValue(1),
    del:    jest.fn().mockResolvedValue(1),
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockRedisModule.isRedisReady.mockReturnValue(true);
  mockRedisModule.getRedis.mockReturnValue(mockRedisClient());
});

describe('twoFactorAttempts (AUTH-022)', () => {
  test('1. Real module imports and exports the three functions', () => {
    expect(typeof checkFailedAttempts).toBe('function');
    expect(typeof recordFailedAttempt).toBe('function');
    expect(typeof clearFailedAttempts).toBe('function');
  });

  test('2. checkFailedAttempts returns { blocked: false } when under limit', async () => {
    const client = mockRedisClient({ get: jest.fn().mockResolvedValue('3') });
    mockRedisModule.getRedis.mockReturnValue(client);

    const result = await checkFailedAttempts(USER_ID, 'backup');
    expect(result.blocked).toBe(false);
    expect(client.get).toHaveBeenCalledWith(KEY);
  });

  test('3. checkFailedAttempts returns { blocked: true } at/over limit', async () => {
    for (const count of ['5', '7']) {
      const client = mockRedisClient({ get: jest.fn().mockResolvedValue(count) });
      mockRedisModule.getRedis.mockReturnValue(client);
      const result = await checkFailedAttempts(USER_ID, 'backup');
      expect(result.blocked).toBe(true);
    }
  });

  test('4. recordFailedAttempt increments counter and sets 15-min TTL on first failure', async () => {
    const client = mockRedisClient({ incr: jest.fn().mockResolvedValue(1) });
    mockRedisModule.getRedis.mockReturnValue(client);

    const count = await recordFailedAttempt(USER_ID, 'backup');
    expect(count).toBe(1);
    expect(client.incr).toHaveBeenCalledWith(KEY);
    expect(client.expire).toHaveBeenCalledWith(KEY, 15 * 60);
  });

  test('4b. recordFailedAttempt does not reset TTL on subsequent failures', async () => {
    const client = mockRedisClient({ incr: jest.fn().mockResolvedValue(3) });
    mockRedisModule.getRedis.mockReturnValue(client);

    const count = await recordFailedAttempt(USER_ID, 'backup');
    expect(count).toBe(3);
    expect(client.expire).not.toHaveBeenCalled();
  });

  test('5. clearFailedAttempts resets the counter', async () => {
    const client = mockRedisClient();
    mockRedisModule.getRedis.mockReturnValue(client);

    await clearFailedAttempts(USER_ID, 'backup');
    expect(client.del).toHaveBeenCalledWith(KEY);
  });

  test('6. Redis unavailable — check fails open, record/clear degrade silently', async () => {
    mockRedisModule.isRedisReady.mockReturnValue(false);
    const client = mockRedisClient();
    mockRedisModule.getRedis.mockReturnValue(client);

    const check  = await checkFailedAttempts(USER_ID, 'backup');
    expect(check).toEqual({ blocked: false });

    const count = await recordFailedAttempt(USER_ID, 'backup');
    expect(count).toBe(0);
    expect(client.incr).not.toHaveBeenCalled();

    await expect(clearFailedAttempts(USER_ID, 'backup')).resolves.toBeUndefined();
    expect(client.del).not.toHaveBeenCalled();
  });

  test('6b. Redis throws — check still fails open', async () => {
    mockRedisModule.getRedis.mockImplementation(() => { throw new Error('connection lost'); });

    const result = await checkFailedAttempts(USER_ID, 'backup');
    expect(result.blocked).toBe(false);
  });
});
