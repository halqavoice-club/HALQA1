'use strict';
/**
 * VULN-004: Per-account OTP attempt lockout
 * ─────────────────────────────────────────────────────────────────────────────
 * Tests:
 *   1. After 5 failed OTP attempts the 6th returns 429.
 *   2. A successful OTP verification clears the attempt counter.
 *   3. When Redis is unavailable the OTP is NOT blocked (fail-open).
 *   4. Failed OTP increments counter via Redis incr.
 *
 * Uses the auth routes (POST /verify-email) to exercise the full path through
 * the controller, matching the same pattern used in auth.test.js.
 */

jest.mock('../utils/prisma');
jest.mock('../utils/email', () => ({
  sendOtpEmail:      jest.fn().mockResolvedValue(true),
  isEmailConfigured: jest.fn(() => true),
}));

// ── Redis mock — variable name prefixed with 'mock' so Jest hoisting allows it ──
// jest.mock() factory functions are hoisted above variable declarations, so any
// variable referenced inside the factory must start with 'mock' (case-insensitive).
const mockRedisModule = {
  isRedisReady: jest.fn(() => true),
  getRedis: jest.fn(),
  getCache: jest.fn().mockResolvedValue(null),
  setCache: jest.fn().mockResolvedValue(undefined),
  deleteCache: jest.fn().mockResolvedValue(undefined),
  deleteCachePattern: jest.fn().mockResolvedValue(undefined),
};
jest.mock('../utils/redis', () => mockRedisModule);

jest.mock('../utils/jwt', () => ({ verifyAccessToken: jest.fn() }));
jest.mock('../middleware/ipAllowlist', () => (req, res, next) => next());
jest.mock('../sockets', () => ({ getIo: jest.fn(() => null) }));

const request      = require('supertest');
const express      = require('express');
const cookieParser = require('cookie-parser');
const prisma       = require('../utils/prisma');

// ─── Build minimal app ────────────────────────────────────────────────────────
function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/v1/auth', require('../routes/auth.routes'));
  app.use((err, req, res, _next) => {
    res.status(err.status || 500).json({ success: false, message: err.message });
  });
  return app;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
const USER = {
  id: 'u-otp', email: 'otp@test.com', status: 'PENDING',
  role: 'MEMBER', schoolId: null, deletedAt: null,
  passwordHash: null, twoFactorEnabled: false,
};

beforeEach(() => {
  jest.clearAllMocks();

  if (!prisma.user)         prisma.user         = {};
  if (!prisma.otpCode)      prisma.otpCode      = {};
  if (!prisma.refreshToken) prisma.refreshToken = {};
  if (!prisma.wallet)       prisma.wallet       = {};

  prisma.user.findUnique    = jest.fn().mockResolvedValue(USER);
  prisma.otpCode.findFirst  = jest.fn().mockResolvedValue(null); // invalid OTP by default
  prisma.otpCode.create     = jest.fn().mockResolvedValue({ id: 'otp-1' });
  prisma.otpCode.update     = jest.fn().mockResolvedValue({});
  prisma.user.update        = jest.fn().mockResolvedValue({});
  prisma.$transaction       = jest.fn().mockImplementation(async (ops) => {
    if (Array.isArray(ops)) return Promise.all(ops);
    return ops(prisma);
  });

  mockRedisModule.isRedisReady.mockReturnValue(true);
  mockRedisModule.getCache.mockResolvedValue(null);
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('VULN-004: OTP per-account lockout', () => {
  let app;
  beforeAll(() => { app = buildApp(); });

  test('1. After 5 failed OTP attempts the 6th returns 429', async () => {
    // Redis: get returns '5' (counter at max)
    const mockRedisSpy = {
      incr:   jest.fn().mockResolvedValue(6),
      expire: jest.fn().mockResolvedValue(1),
      del:    jest.fn().mockResolvedValue(1),
      get:    jest.fn().mockResolvedValue('5'),
    };
    mockRedisModule.getRedis.mockReturnValue(mockRedisSpy);

    const res = await request(app)
      .post('/api/v1/auth/verify-email')
      .send({ email: USER.email, otp: '999999' });

    expect(res.status).toBe(429);
    expect(res.body.message || res.body.error).toMatch(/too many otp attempts/i);
    // DB OTP lookup must NOT happen when locked
    expect(prisma.otpCode.findFirst).not.toHaveBeenCalled();
  });

  test('2. A successful OTP clears the attempt counter (del called)', async () => {
    const mockRedisSpy = {
      incr:   jest.fn(),
      expire: jest.fn(),
      del:    jest.fn().mockResolvedValue(1),
      get:    jest.fn().mockResolvedValue('0'),
    };
    mockRedisModule.getRedis.mockReturnValue(mockRedisSpy);

    // Valid OTP record
    prisma.otpCode.findFirst.mockResolvedValue({
      id: 'otp-valid', userId: USER.id, code: '123456',
      type: 'email_verify', isUsed: false, expiresAt: new Date(Date.now() + 60000),
    });

    const res = await request(app)
      .post('/api/v1/auth/verify-email')
      .send({ email: USER.email, otp: '123456' });

    expect(res.status).toBe(200);
    // clearOtpAttempts must have called del
    expect(mockRedisSpy.del).toHaveBeenCalledWith(`otp:fail:${USER.id}`);
  });

  test('3. When Redis is unavailable the OTP is not blocked (fail-open)', async () => {
    // Redis reports as unavailable
    mockRedisModule.isRedisReady.mockReturnValue(false);

    // Valid OTP record
    prisma.otpCode.findFirst.mockResolvedValue({
      id: 'otp-open', userId: USER.id, code: '111111',
      type: 'email_verify', isUsed: false, expiresAt: new Date(Date.now() + 60000),
    });

    const res = await request(app)
      .post('/api/v1/auth/verify-email')
      .send({ email: USER.email, otp: '111111' });

    // Should succeed — not blocked despite Redis being down
    expect(res.status).toBe(200);
  });

  test('4. Failed OTP increments counter via Redis incr', async () => {
    const mockIncrSpy   = jest.fn().mockResolvedValue(1);
    const mockExpireSpy = jest.fn().mockResolvedValue(1);
    const mockRedisSpy  = {
      incr:   mockIncrSpy,
      expire: mockExpireSpy,
      del:    jest.fn(),
      get:    jest.fn().mockResolvedValue('0'),
    };
    mockRedisModule.getRedis.mockReturnValue(mockRedisSpy);

    // Invalid OTP
    prisma.otpCode.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .post('/api/v1/auth/verify-email')
      .send({ email: USER.email, otp: '000000' });

    expect(res.status).toBe(400);
    expect(mockIncrSpy).toHaveBeenCalledWith(`otp:fail:${USER.id}`);
  });
});
