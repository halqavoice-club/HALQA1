'use strict';
/**
 * AUTH-001: TOTP Backup Code Persistence and Recovery Tests
 * ─────────────────────────────────────────────────────────────────────────────
 * All external deps mocked. No real DB/Redis needed.
 *
 * Tests:
 *  1. verify2FA persists 8 hashed backup codes to twoFactorBackupCodes column
 *  2. recoverWith2FABackupCode succeeds with valid backup code and returns tokens
 *  3. recoverWith2FABackupCode rejects an already-used backup code
 *  4. recoverWith2FABackupCode rejects when no backup codes registered (twoFactorBackupCodes is null)
 *  5. recoverWith2FABackupCode rejects BANNED user
 *  6. recoverWith2FABackupCode rate-limits after N failures
 *  7. disable2FA clears twoFactorBackupCodes to null
 *  8. regenerateBackupCodes returns 8 new plaintext codes and persists hashed codes
 */

const bcrypt = require('bcryptjs');
const jwt    = require('jsonwebtoken');
const crypto = require('crypto');

// ─── Mock all external deps at top level ─────────────────────────────────────
jest.mock('../utils/prisma');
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
jest.mock('../controllers/auth.controller', () => ({
  register:      jest.fn(),
  login:         jest.fn(),
  refreshToken:  jest.fn(),
  logout:        jest.fn(),
  verifyEmail:   jest.fn(),
  forgotPassword:jest.fn(),
  resetPassword: jest.fn(),
  getMe:         jest.fn(),
  changePassword:jest.fn(),
}));
jest.mock('../controllers/googleAuth.controller', () => ({
  googleSignIn: jest.fn(),
}));
// otplib mock — always verifies true by default; individual tests can override
jest.mock('otplib', () => ({
  authenticator: {
    generateSecret: jest.fn(() => 'TESTSECRET'),
    keyuri:         jest.fn(() => 'otpauth://totp/...'),
    verify:         jest.fn(() => true),
  },
}));
// twoFactorAttempts: default no-block; test 6 overrides via mockResolvedValueOnce
jest.mock('../utils/twoFactorAttempts', () => ({
  checkFailedAttempts:  jest.fn().mockResolvedValue({ blocked: false }),
  recordFailedAttempt:  jest.fn().mockResolvedValue(undefined),
  clearFailedAttempts:  jest.fn().mockResolvedValue(undefined),
}));

// ─── Set env vars before any module loads ────────────────────────────────────
const TOTP_KEY = crypto.randomBytes(32).toString('hex');
process.env.TOTP_ENCRYPTION_KEY = TOTP_KEY;
process.env.JWT_SECRET          = crypto.randomBytes(32).toString('hex');
process.env.JWT_REFRESH_SECRET  = crypto.randomBytes(32).toString('hex');
process.env.JWT_EXPIRES_IN      = '15m';

// ─── Load modules after mocks and env are set ────────────────────────────────
const prisma    = require('../utils/prisma');
const express   = require('express');
const request   = require('supertest');
const twoFactorAttempts = require('../utils/twoFactorAttempts');

// ─── App factory ─────────────────────────────────────────────────────────────
function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/auth', require('../routes/auth.routes'));
  return app;
}

// ─── Token helper ─────────────────────────────────────────────────────────────
function makeChallengeToken(userId) {
  return jwt.sign(
    { userId, type: '2fa_challenge', jti: crypto.randomUUID() },
    process.env.JWT_SECRET,
    { expiresIn: '5m' }
  );
}

// ─── AES encrypt helper (matches controller logic) ───────────────────────────
function encryptSecret(plaintext) {
  const iv  = crypto.randomBytes(16);
  const key = crypto.scryptSync(TOTP_KEY, 'halqa-totp-salt', 32);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `${iv.toString('hex')}:${enc.toString('hex')}`;
}

// ─── Shared fixtures ──────────────────────────────────────────────────────────
let PLAIN_CODES;
let HASHED_CODES_JSON;

beforeAll(async () => {
  PLAIN_CODES = Array.from({ length: 8 }, () =>
    crypto.randomBytes(4).toString('hex').toUpperCase()
  );
  const hashed = await Promise.all(PLAIN_CODES.map(c => bcrypt.hash(c, 10)));
  HASHED_CODES_JSON = JSON.stringify(hashed);
});

beforeEach(() => {
  jest.clearAllMocks();
  // Restore twoFactorAttempts default after each test
  twoFactorAttempts.checkFailedAttempts.mockResolvedValue({ blocked: false });
  twoFactorAttempts.recordFailedAttempt.mockResolvedValue(undefined);
  twoFactorAttempts.clearFailedAttempts.mockResolvedValue(undefined);
  // AUTH-021 default: optimistic UPDATE matches (1 row affected)
  if (prisma.$executeRaw) prisma.$executeRaw.mockResolvedValue(1);
});

const BASE_USER = {
  id:       'user-1',
  role:     'STUDENT',
  status:   'ACTIVE',
  schoolId: 'school-1',
  deletedAt: null,
  passwordHash: bcrypt.hashSync('Pass1234!', 10),
  twoFactorEnabled: true,
  twoFactorSecret:  null,
  twoFactorBackupCodes: null,
  school: { id: 'school-1', name: 'Test School', slug: 'test-school' },
};

// Build the app once — routes are stable across tests (mocks are in place above)
const app = buildApp();

// ─────────────────────────────────────────────────────────────────────────────
// Test 1: verify2FA persists 8 hashed backup codes
// ─────────────────────────────────────────────────────────────────────────────
test('verify2FA persists 8 hashed backup codes to twoFactorBackupCodes column', async () => {
  const pendingSecret = encryptSecret('pending:TESTSECRET');

  prisma.user.findUnique.mockResolvedValue({
    id: 'user-1',
    twoFactorEnabled: false,
    twoFactorSecret:  pendingSecret,
  });

  let capturedData = null;
  prisma.user.update.mockImplementation(({ data }) => {
    capturedData = data;
    return Promise.resolve({ id: 'user-1' });
  });

  const res = await request(app)
    .post('/api/v1/auth/2fa/verify')
    .send({ code: '123456' });

  expect(res.status).toBe(200);
  expect(capturedData).not.toBeNull();
  expect(capturedData.twoFactorEnabled).toBe(true);
  expect(capturedData.twoFactorBackupCodes).toBeDefined();

  const stored = JSON.parse(capturedData.twoFactorBackupCodes);
  expect(Array.isArray(stored)).toBe(true);
  expect(stored).toHaveLength(8);
  stored.forEach(h => expect(h).toMatch(/^\$2[aby]\$/));

  expect(res.body.data.backupCodes).toHaveLength(8);
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 2: recoverWith2FABackupCode succeeds with valid backup code
// ─────────────────────────────────────────────────────────────────────────────
test('recoverWith2FABackupCode succeeds with valid backup code and returns tokens', async () => {
  const challengeToken = makeChallengeToken('user-1');

  prisma.user.findUnique.mockResolvedValue({
    ...BASE_USER,
    twoFactorBackupCodes: HASHED_CODES_JSON,
  });
  prisma.user.update.mockResolvedValue({});
  prisma.refreshToken.create.mockResolvedValue({});

  const res = await request(app)
    .post('/api/v1/auth/2fa/recover')
    .set('X-Client-Platform', 'mobile') // AUTH-004: body refreshToken is a mobile-only contract
    .send({ challengeToken, backupCode: PLAIN_CODES[0] });

  expect(res.status).toBe(200);
  expect(res.body.data).toHaveProperty('accessToken');
  expect(res.body.data).toHaveProperty('refreshToken');
  expect(res.body.data.codesRemaining).toBe(7);

  // AUTH-021: consumption is a conditional raw UPDATE, not a blind user.update
  expect(prisma.$executeRaw).toHaveBeenCalled();
  const rawCall = prisma.$executeRaw.mock.calls[0];
  const sql     = rawCall[0].join('???');
  expect(sql).toMatch(/UPDATE\s+users/i);
  expect(sql).toMatch(/twoFactorBackupCodes\s*=\s*\?/i);
  // WHERE guard on the snapshot we read: id AND twoFactorBackupCodes
  const rawSql = rawCall[0].raw.join('???');
  expect(rawSql).toMatch(/WHERE\s+id\s*=\s+\?\?\?\s*\n?\s*AND\s+twoFactorBackupCodes\s*=\s+\?\?\?/i);
  // Params: [updatedCodesJSON, userId, snapshotCodesJSON]
  const updatedJson = JSON.parse(rawCall[1]);
  expect(updatedJson).toHaveLength(7);
  // Remaining codes preserved: exactly the original set minus the used one
  const originalHashes = JSON.parse(HASHED_CODES_JSON);
  originalHashes.slice(1).forEach(h => expect(updatedJson).toContain(h));
  expect(updatedJson).not.toContain(originalHashes[0]);
  expect(rawCall[2]).toBe('user-1');
  expect(rawCall[3]).toBe(HASHED_CODES_JSON);

  // The ORM user.update path must NOT be used for code consumption
  const backupUpdateCall = prisma.user.update.mock.calls.find(
    ([args]) => args && args.data && Object.prototype.hasOwnProperty.call(args.data, 'twoFactorBackupCodes')
  );
  expect(backupUpdateCall).toBeUndefined();
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 2b (AUTH-021): optimistic UPDATE affecting 0 rows → 401
// ─────────────────────────────────────────────────────────────────────────────
test('AUTH-021: previously consumed code (UPDATE affects 0 rows) returns 401', async () => {
  const challengeToken = makeChallengeToken('user-1');

  prisma.user.findUnique.mockResolvedValue({
    ...BASE_USER,
    twoFactorBackupCodes: HASHED_CODES_JSON,
  });
  // Simulate a concurrent request that consumed the same code first:
  // the WHERE clause no longer matches our snapshot → 0 rows affected
  prisma.$executeRaw.mockResolvedValueOnce(0);
  prisma.user.update.mockResolvedValue({});

  const res = await request(app)
    .post('/api/v1/auth/2fa/recover')
    .send({ challengeToken, backupCode: PLAIN_CODES[0] });

  expect(res.status).toBe(401);
  expect(res.body.message).toMatch(/already used or invalid/i);
  // The losing request records a failed attempt, not a success
  expect(twoFactorAttempts.recordFailedAttempt).toHaveBeenCalledWith('user-1', 'backup');
  // No tokens issued
  expect(prisma.refreshToken.create).not.toHaveBeenCalled();
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 2c (AUTH-021): two simultaneous requests with the same code — exactly one wins
// ─────────────────────────────────────────────────────────────────────────────
test('AUTH-021: two concurrent requests with the same backup code — exactly one succeeds', async () => {
  const challengeToken = makeChallengeToken('user-1');

  // Both requests read the same snapshot of codes
  prisma.user.findUnique.mockResolvedValue({
    ...BASE_USER,
    twoFactorBackupCodes: HASHED_CODES_JSON,
  });
  // First UPDATE matches the snapshot (1 row); second no longer matches (0 rows)
  prisma.$executeRaw
    .mockResolvedValueOnce(1)
    .mockResolvedValueOnce(0);
  prisma.user.update.mockResolvedValue({});
  prisma.refreshToken.create.mockResolvedValue({});

  const [res1, res2] = await Promise.all([
    request(app).post('/api/v1/auth/2fa/recover').send({ challengeToken, backupCode: PLAIN_CODES[0] }),
    request(app).post('/api/v1/auth/2fa/recover').send({ challengeToken, backupCode: PLAIN_CODES[0] }),
  ]);

  const statuses = [res1.status, res2.status].sort();
  expect(statuses).toEqual([200, 401]);
  // Exactly one refresh token was created
  expect(prisma.refreshToken.create).toHaveBeenCalledTimes(1);
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 2d (AUTH-021): concurrent requests with different valid codes — both succeed
// ─────────────────────────────────────────────────────────────────────────────
test('AUTH-021: concurrent use of different valid backup codes — both succeed', async () => {
  const challengeToken = makeChallengeToken('user-1');

  prisma.user.findUnique.mockResolvedValue({
    ...BASE_USER,
    twoFactorBackupCodes: HASHED_CODES_JSON,
  });
  // Each code's UPDATE matches (distinct snapshots in a real DB; both succeed here)
  prisma.$executeRaw
    .mockResolvedValueOnce(1)
    .mockResolvedValueOnce(1);
  prisma.user.update.mockResolvedValue({});
  prisma.refreshToken.create.mockResolvedValue({});

  const [res1, res2] = await Promise.all([
    request(app).post('/api/v1/auth/2fa/recover').send({ challengeToken, backupCode: PLAIN_CODES[0] }),
    request(app).post('/api/v1/auth/2fa/recover').send({ challengeToken, backupCode: PLAIN_CODES[1] }),
  ]);

  expect(res1.status).toBe(200);
  expect(res2.status).toBe(200);
  expect(prisma.refreshToken.create).toHaveBeenCalledTimes(2);
  // Each response reports one code consumed
  expect(res1.body.data.codesRemaining).toBe(7);
  expect(res2.body.data.codesRemaining).toBe(7);
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 3: recoverWith2FABackupCode rejects an already-used backup code
// ─────────────────────────────────────────────────────────────────────────────
test('recoverWith2FABackupCode rejects an already-used backup code', async () => {
  const challengeToken = makeChallengeToken('user-1');

  // Simulate already-used: only 7 hashed codes remain (the first was consumed)
  const remaining7 = JSON.parse(HASHED_CODES_JSON).slice(1);

  prisma.user.findUnique.mockResolvedValue({
    ...BASE_USER,
    twoFactorBackupCodes: JSON.stringify(remaining7),
  });

  const res = await request(app)
    .post('/api/v1/auth/2fa/recover')
    .send({ challengeToken, backupCode: PLAIN_CODES[0] });

  expect(res.status).toBe(401);
  expect(res.body.message).toMatch(/invalid backup code/i);
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 4: recoverWith2FABackupCode rejects when twoFactorBackupCodes is null
// ─────────────────────────────────────────────────────────────────────────────
test('recoverWith2FABackupCode rejects when no backup codes registered (twoFactorBackupCodes is null)', async () => {
  const challengeToken = makeChallengeToken('user-1');

  prisma.user.findUnique.mockResolvedValue({
    ...BASE_USER,
    twoFactorBackupCodes: null,
  });

  const res = await request(app)
    .post('/api/v1/auth/2fa/recover')
    .send({ challengeToken, backupCode: 'ABCD1234' });

  expect(res.status).toBe(400);
  expect(res.body.message).toMatch(/no backup codes registered/i);
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 5: recoverWith2FABackupCode rejects BANNED user
// ─────────────────────────────────────────────────────────────────────────────
test('recoverWith2FABackupCode rejects BANNED user', async () => {
  const challengeToken = makeChallengeToken('user-1');

  prisma.user.findUnique.mockResolvedValue({
    ...BASE_USER,
    status: 'BANNED',
    twoFactorBackupCodes: HASHED_CODES_JSON,
  });

  const res = await request(app)
    .post('/api/v1/auth/2fa/recover')
    .send({ challengeToken, backupCode: PLAIN_CODES[0] });

  expect(res.status).toBe(403);
  expect(res.body.message).toMatch(/banned/i);
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 6: recoverWith2FABackupCode rate-limits after N failures
// ─────────────────────────────────────────────────────────────────────────────
test('recoverWith2FABackupCode rate-limits after N failures', async () => {
  // Override the default mock to return blocked=true for this test
  twoFactorAttempts.checkFailedAttempts.mockResolvedValueOnce({ blocked: true });

  const challengeToken = makeChallengeToken('user-1');

  // DB should not even be reached when blocked, but set it anyway for safety
  prisma.user.findUnique.mockResolvedValue({
    ...BASE_USER,
    twoFactorBackupCodes: HASHED_CODES_JSON,
  });

  const res = await request(app)
    .post('/api/v1/auth/2fa/recover')
    .send({ challengeToken, backupCode: PLAIN_CODES[0] });

  expect(res.status).toBe(429);
  expect(res.body.message).toMatch(/too many failed attempts/i);
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 7: disable2FA clears twoFactorBackupCodes to null
// ─────────────────────────────────────────────────────────────────────────────
test('disable2FA clears twoFactorBackupCodes to null', async () => {
  const passwordHash = await bcrypt.hash('Pass1234!', 10);

  prisma.user.findUnique.mockResolvedValue({
    id:               'user-1',
    passwordHash,
    twoFactorEnabled: true,
  });

  let capturedData = null;
  prisma.user.update.mockImplementation(({ data }) => {
    capturedData = data;
    return Promise.resolve({ id: 'user-1' });
  });

  const res = await request(app)
    .post('/api/v1/auth/2fa/disable')
    .send({ password: 'Pass1234!' });

  expect(res.status).toBe(200);
  expect(capturedData).not.toBeNull();
  expect(capturedData.twoFactorEnabled).toBe(false);
  expect(capturedData.twoFactorSecret).toBeNull();
  expect(capturedData.twoFactorBackupCodes).toBeNull();
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 8: regenerateBackupCodes returns 8 new plaintext codes and persists hashes
// ─────────────────────────────────────────────────────────────────────────────
test('regenerateBackupCodes returns 8 new plaintext codes and persists hashed codes', async () => {
  const encryptedSecret = encryptSecret('REALSECRET');

  prisma.user.findUnique.mockResolvedValue({
    id:               'user-1',
    twoFactorEnabled: true,
    twoFactorSecret:  encryptedSecret,
  });

  let capturedData = null;
  prisma.user.update.mockImplementation(({ data }) => {
    capturedData = data;
    return Promise.resolve({ id: 'user-1' });
  });

  const res = await request(app)
    .post('/api/v1/auth/2fa/backup-codes/regenerate')
    .send({ totp: '123456' });

  expect(res.status).toBe(200);
  expect(res.body.data.backupCodes).toHaveLength(8);
  res.body.data.backupCodes.forEach(code => {
    expect(code).toMatch(/^[0-9A-F]{8}$/);
  });

  expect(capturedData).not.toBeNull();
  const stored = JSON.parse(capturedData.twoFactorBackupCodes);
  expect(stored).toHaveLength(8);
  stored.forEach(h => expect(h).toMatch(/^\$2[aby]\$/));
});
