'use strict';
/**
 * AUTH-004 — Web refresh-token body exposure contract tests
 * ─────────────────────────────────────────────────────────────────────────────
 * All external deps mocked. No real DB/Redis needed.
 *
 * Contract under test (see src/utils/clientPlatform.js):
 *  - Browser requests NEVER receive a refresh token in the JSON body.
 *    The HttpOnly cookie is the only web transport.
 *  - Mobile clients (X-Client-Platform: mobile, no Origin header) DO receive
 *    the refresh token in the body (SecureStore contract).
 *  - A browser that spoofs X-Client-Platform still sends Origin on POST —
 *    it must NOT get the mobile response.
 *  - Cookie-authenticated refresh never returns a body refresh token.
 *
 * Endpoint coverage: 2FA authenticate, 2FA backup-code recovery.
 * (Password login, refresh rotation, and Google sign-in are covered in
 * auth.test.js and google-auth.test.js; CSRF remains covered by
 * csrf.security.test.js.)
 */

const bcrypt = require('bcryptjs');
const jwt    = require('jsonwebtoken');
const crypto = require('crypto');

// ─── Mock all external deps ─────────────────────────────────────────────────
jest.mock('../utils/prisma');
// Redis: READY with an atomic SET that always succeeds (first use).
jest.mock('../utils/redis', () => {
  const redisClient = { set: jest.fn().mockResolvedValue('OK') };
  return {
    isRedisReady: jest.fn(() => true),
    getRedis:     jest.fn(() => redisClient),
    __redisClient: redisClient,
  };
});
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
jest.mock('../controllers/auth.controller', () => ({
  register:       jest.fn(),
  login:          jest.fn(),
  refreshToken:   jest.fn(),
  logout:         jest.fn(),
  verifyEmail:    jest.fn(),
  forgotPassword: jest.fn(),
  resetPassword:   jest.fn(),
  getMe:          jest.fn(),
  changePassword: jest.fn(),
}));
jest.mock('../controllers/googleAuth.controller', () => ({
  googleSignIn: jest.fn(),
}));
// otplib: TOTP verification always true for these contract tests
jest.mock('otplib', () => ({
  authenticator: {
    generateSecret: jest.fn(() => 'TESTSECRET'),
    keyuri:         jest.fn(() => 'otpauth://totp/...'),
    verify:         jest.fn(() => true),
  },
}));
jest.mock('../utils/twoFactorAttempts', () => ({
  checkFailedAttempts:  jest.fn().mockResolvedValue({ blocked: false }),
  recordFailedAttempt:  jest.fn().mockResolvedValue(undefined),
  clearFailedAttempts:  jest.fn().mockResolvedValue(undefined),
}));

// ─── Env before modules load ────────────────────────────────────────────────
const TOTP_KEY = crypto.randomBytes(32).toString('hex');
process.env.TOTP_ENCRYPTION_KEY = TOTP_KEY;
process.env.JWT_SECRET          = crypto.randomBytes(32).toString('hex');
process.env.JWT_REFRESH_SECRET  = crypto.randomBytes(32).toString('hex');
process.env.JWT_EXPIRES_IN      = '15m';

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

// ─── Helpers (mirror twoFactor-backup-codes.test.js) ─────────────────────────
function makeChallengeToken(userId) {
  return jwt.sign(
    { userId, type: '2fa_challenge', jti: crypto.randomUUID() },
    process.env.JWT_SECRET,
    { expiresIn: '5m' }
  );
}

function encryptSecret(plaintext) {
  const iv  = crypto.randomBytes(16);
  const key = crypto.scryptSync(TOTP_KEY, 'halqa-totp-salt', 32);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `${iv.toString('hex')}:${enc.toString('hex')}`;
}

let PLAIN_CODES;
let HASHED_CODES_JSON;
beforeAll(async () => {
  PLAIN_CODES = Array.from({ length: 8 }, () =>
    crypto.randomBytes(4).toString('hex').toUpperCase()
  );
  const hashed = await Promise.all(PLAIN_CODES.map(c => bcrypt.hash(c, 10)));
  HASHED_CODES_JSON = JSON.stringify(hashed);
});

const BASE_USER = {
  id:       'user-1',
  role:     'STUDENT',
  status:   'ACTIVE',
  schoolId: 'school-1',
  deletedAt: null,
  passwordHash: bcrypt.hashSync('Pass1234!', 10),
  twoFactorEnabled: true,
  twoFactorSecret:  encryptSecret('REALSECRET'),
  twoFactorBackupCodes: null,
  school: { id: 'school-1', name: 'Test School', slug: 'test-school' },
};

const app = buildApp();

beforeEach(() => {
  jest.clearAllMocks();
  prisma.user.findUnique.mockResolvedValue({
    ...BASE_USER,
    twoFactorBackupCodes: HASHED_CODES_JSON,
  });
  prisma.user.update.mockResolvedValue({});
  prisma.refreshToken.create.mockResolvedValue({});
  prisma.$executeRaw.mockResolvedValue(1);
});

// ─── 2FA authenticate ───────────────────────────────────────────────────────
describe('AUTH-004: POST /auth/2fa/authenticate — refresh token body contract', () => {
  test('web request: NO refreshToken in body, httpOnly cookie set', async () => {
    const res = await request(app)
      .post('/api/v1/auth/2fa/authenticate')
      .send({ challengeToken: makeChallengeToken('user-1'), code: '123456' });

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
      .post('/api/v1/auth/2fa/authenticate')
      .set('X-Client-Platform', 'mobile')
      .send({ challengeToken: makeChallengeToken('user-1'), code: '123456' });

    expect(res.status).toBe(200);
    expect(res.body.data.refreshToken).toBeDefined();
  });

  test('browser spoofing the platform header (Origin present): NO body refreshToken', async () => {
    const res = await request(app)
      .post('/api/v1/auth/2fa/authenticate')
      .set('X-Client-Platform', 'mobile')
      .set('Origin', 'http://localhost:3000')
      .send({ challengeToken: makeChallengeToken('user-1'), code: '123456' });

    expect(res.status).toBe(200);
    expect(res.body.data.refreshToken).toBeUndefined();
  });
});

// ─── 2FA backup-code recovery ────────────────────────────────────────────────
describe('AUTH-004: POST /auth/2fa/recover — refresh token body contract', () => {
  test('web request: NO refreshToken in body', async () => {
    const res = await request(app)
      .post('/api/v1/auth/2fa/recover')
      .send({ challengeToken: makeChallengeToken('user-1'), backupCode: PLAIN_CODES[0] });

    expect(res.status).toBe(200);
    expect(res.body.data.accessToken).toBeDefined();
    expect(res.body.data.refreshToken).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain('"refreshToken"');
    expect(res.body.data.codesRemaining).toBe(7);
  });

  test('mobile request (platform header, no Origin): refreshToken present in body', async () => {
    // Re-arm codes: previous test consumed one, so reset the mock user
    prisma.user.findUnique.mockResolvedValue({
      ...BASE_USER,
      twoFactorBackupCodes: HASHED_CODES_JSON,
    });
    const res = await request(app)
      .post('/api/v1/auth/2fa/recover')
      .set('X-Client-Platform', 'mobile')
      .send({ challengeToken: makeChallengeToken('user-1'), backupCode: PLAIN_CODES[1] });

    expect(res.status).toBe(200);
    expect(res.body.data.refreshToken).toBeDefined();
    expect(res.body.data.codesRemaining).toBe(7);
  });
});
