'use strict';
/**
 * AUTH-004 — Google sign-in refresh-token body contract (safe unit tests)
 * ─────────────────────────────────────────────────────────────────────────────
 * All external deps mocked (google-auth-library, Prisma, Redis, logger).
 * No DB, no network, no real Google calls.
 *
 * The destructive-classified google-auth.test.js never runs under the safe
 * unit launcher, so the Google leg of the AUTH-004 web/mobile contract is
 * verified here instead.
 */

const crypto = require('crypto');

// ─── Mocks ───────────────────────────────────────────────────────────────────
jest.mock('google-auth-library', () => {
  const verifyIdToken = jest.fn().mockResolvedValue({
    getPayload: () => ({
      sub:            'google-sub-contract',
      email:         'google_contract@example.com',
      name:          'Contract Tester',
      picture:       null,
      email_verified: true,
    }),
  });
  return { OAuth2Client: jest.fn().mockImplementation(() => ({ verifyIdToken })) };
});

// Prisma: explicit factory mock (automock does not surface all model
// delegates reliably — authProvider was undefined under automock).
jest.mock('../utils/prisma', () => {
  const fn = () => jest.fn();
  return {
    __esModule: true,
    default: {},
    user:            { findUnique: fn(), update: fn(), create: fn(), findFirst: fn() },
    authProvider:    { findUnique: fn(), update: fn(), create: fn() },
    refreshToken:    { findUnique: fn(), update: fn(), create: fn(), updateMany: fn() },
    wallet:          { create: fn() },
    otpCode:         { create: fn(), findFirst: fn() },
    $transaction:    jest.fn(),
    $executeRaw:     jest.fn(),
  };
});
jest.mock('../utils/redis', () => ({
  isRedisReady: jest.fn(() => false),
  getRedis:     jest.fn(),
}));
jest.mock('../utils/logger', () => ({
  info:  jest.fn(),
  warn:  jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));
jest.mock('../middleware/auth.middleware', () => ({
  authenticate:        jest.fn((req, _res, next) => { req.user = { id: 'user-1' }; next(); }),
  authorize:           (..._r) => (_q, _s, next) => next(),
  requireSchoolAccess: (_q, _s, next) => next(),
  optionalAuth:        (_q, _s, next) => next(),
  invalidateUserCache: jest.fn(),
  USER_SELECT: {},
}));
jest.mock('../middleware/rateLimiter', () => ({
  authLimiter:    (_q, _s, next) => next(),
  refreshLimiter: (_q, _s, next) => next(),
  otpLimiter:     (_q, _s, next) => next(),
}));
jest.mock('../middleware/rateLimiter.user', () => ({
  strictLimiter: (_q, _s, next) => next(),
}));
jest.mock('../middleware/rateLimiter.device', () => ({
  strictDeviceLimiter: (_q, _s, next) => next(),
}));
jest.mock('../middleware/session.middleware', () => ({
  trackSession:         (_q, _s, next) => next(),
  validateSession:      (_q, _s, next) => next(),
  enforceSessionLimit:  (_q, _s, next) => next(),
  getSessions:          jest.fn(),
  terminateSession:     jest.fn(),
  terminateAllSessions: jest.fn(),
}));
jest.mock('../middleware/csrf', () => ({
  csrfProtect: (_q, _s, next) => next(),
}));

// ─── Env before modules load ─────────────────────────────────────────────────
process.env.GOOGLE_CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
process.env.JWT_SECRET         = crypto.randomBytes(32).toString('hex');
process.env.JWT_REFRESH_SECRET = crypto.randomBytes(32).toString('hex');
process.env.JWT_EXPIRES_IN     = '15m';

// ─── Modules ─────────────────────────────────────────────────────────────────
const prisma  = require('../utils/prisma');
const express = require('express');
const request = require('supertest');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(require('cookie-parser')());
  app.use('/api/v1/auth', require('../routes/auth.routes'));
  return app;
}

const app = buildApp();

const NEW_USER = {
  id: 'google-user-1',
  email: 'google_contract@example.com',
  role: 'MEMBER',
  status: 'ACTIVE',
  deletedAt: null,
  firstName: 'Contract',
  lastName: 'Tester',
  avatarUrl: null,
  schoolId: null,
};

beforeEach(() => {
  jest.clearAllMocks();
  // New-user path (Path C): no existing provider, no existing email user
  prisma.authProvider.findUnique.mockResolvedValue(null);
  prisma.user.findUnique.mockResolvedValue(null);
  prisma.authProvider.update.mockResolvedValue({});
  prisma.user.update.mockResolvedValue({});
  prisma.refreshToken.create.mockResolvedValue({});
  prisma.$transaction.mockImplementation(async (fn) => fn({
    user:         { create: jest.fn().mockResolvedValue(NEW_USER) },
    authProvider: { create: jest.fn().mockResolvedValue({}) },
    wallet:       { create: jest.fn().mockResolvedValue({}) },
  }));
});

describe('AUTH-004: POST /auth/google — refresh token body contract', () => {
  test('web request: NO refreshToken in body, httpOnly cookie set', async () => {
    const res = await request(app)
      .post('/api/v1/auth/google')
      .send({ credential: 'valid-google-id-token' });

    expect(res.status).toBe(200);
    expect(res.body.data.accessToken).toBeDefined();
    expect(res.body.data.refreshToken).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain('"refreshToken"');

    const cookies = res.headers['set-cookie'] || [];
    const rtCookie = cookies.find(c => c.startsWith('refreshToken='));
    expect(rtCookie).toBeDefined();
    expect(rtCookie).toMatch(/HttpOnly/i);
    expect(rtCookie).toMatch(/SameSite=Strict/i);
    expect(rtCookie).toMatch(/Path=\//i);
  });

  test('mobile request (platform header, no Origin): refreshToken present in body', async () => {
    const res = await request(app)
      .post('/api/v1/auth/google')
      .set('X-Client-Platform', 'mobile')
      .send({ credential: 'valid-google-id-token' });

    expect(res.status).toBe(200);
    expect(res.body.data.refreshToken).toBeDefined();
  });

  test('browser spoofing the platform header (Origin present): NO body refreshToken', async () => {
    const res = await request(app)
      .post('/api/v1/auth/google')
      .set('X-Client-Platform', 'mobile')
      .set('Origin', 'http://localhost:3000')
      .send({ credential: 'valid-google-id-token' });

    expect(res.status).toBe(200);
    expect(res.body.data.refreshToken).toBeUndefined();
  });
});
