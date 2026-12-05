'use strict';
/**
 * RB-014 — CSRF Consistency Audit Security Tests
 *
 * Tests the csrfProtect middleware and its application to routes:
 *   1. POST /api/v1/auth/refresh — positive: matching Origin allowed
 *   2. POST /api/v1/auth/refresh — negative: mismatched Origin → 403 CSRF_001
 *   3. POST /api/v1/auth/logout  — negative: mismatched Origin → 403
 *   4. Bearer-only route (GET /api/v1/users/me) — no csrfProtect applied,
 *      missing Origin does not cause 403
 *   5. Stripe webhook — cross-origin Origin not blocked by csrfProtect
 *      (route has no csrfProtect; only Stripe signature verification)
 *   6. No Origin header on /auth/refresh — allowed (same-origin / curl / S2S)
 */

const request = require('supertest');
const express = require('express');

// ─── Minimal mocks ────────────────────────────────────────────────────────────
jest.mock('../utils/prisma', () => {
  const mockFindUnique = jest.fn().mockResolvedValue(null);
  const mockFindFirst  = jest.fn().mockResolvedValue(null);
  return {
    __esModule: true,
    default: { user: { findUnique: mockFindUnique, findFirst: mockFindFirst } },
    user: { findUnique: mockFindUnique, findFirst: mockFindFirst },
    refreshToken: {
      findUnique: jest.fn().mockResolvedValue(null),
      update:     jest.fn().mockResolvedValue({}),
      create:     jest.fn().mockResolvedValue({}),
    },
  };
});

jest.mock('../utils/redis', () => ({
  isRedisReady:  jest.fn(() => false),
  getCache:      jest.fn().mockResolvedValue(null),
  setCache:      jest.fn().mockResolvedValue(true),
  deleteCache:   jest.fn().mockResolvedValue(true),
}));

jest.mock('../utils/logger', () => ({
  debug: jest.fn(),
  info:  jest.fn(),
  warn:  jest.fn(),
  error: jest.fn(),
}));

jest.mock('../middleware/session.middleware', () => ({
  trackSession:         (_q, _s, next) => next(),
  validateSession:      (_q, _s, next) => next(),
  enforceSessionLimit:  (_q, _s, next) => next(),
  getSessions:          (_q, res) => res.json({ success: true, data: [] }),
  terminateSession:     (_q, res) => res.json({ success: true }),
  terminateAllSessions: (_q, res) => res.json({ success: true }),
}));

jest.mock('../middleware/rateLimiter', () => ({
  authLimiter:    (_q, _s, next) => next(),
  refreshLimiter: (_q, _s, next) => next(),
  otpLimiter:     (_q, _s, next) => next(),
}));

jest.mock('../middleware/rateLimiter.user', () => ({
  strictLimiter:  (_q, _s, next) => next(),
}));

jest.mock('../middleware/rateLimiter.device', () => ({
  strictDeviceLimiter: (_q, _s, next) => next(),
}));

// Mock auth controller — refreshToken and logout only need to return something
// (the status code for these tests is determined by csrfProtect, not the controller)
jest.mock('../controllers/auth.controller', () => ({
  register:       (_q, res) => res.json({ success: true }),
  login:          (_q, res) => res.json({ success: true }),
  refreshToken:   (_q, res) => res.status(401).json({ success: false, message: 'No refresh token' }),
  logout:         (_q, res) => res.json({ success: true }),
  verifyEmail:    (_q, res) => res.json({ success: true }),
  forgotPassword: (_q, res) => res.json({ success: true }),
  resetPassword:  (_q, res) => res.json({ success: true }),
  getMe:          (_q, res) => res.json({ success: true }),
  changePassword: (_q, res) => res.json({ success: true }),
  deleteGetMeCache: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../controllers/twoFactor.controller', () => ({
  setup2FA:                (_q, res) => res.json({ success: true }),
  verify2FA:               (_q, res) => res.json({ success: true }),
  disable2FA:              (_q, res) => res.json({ success: true }),
  authenticate2FA:         (_q, res) => res.json({ success: true }),
  recoverWith2FABackupCode:(_q, res) => res.json({ success: true }),
  regenerateBackupCodes:   (_q, res) => res.json({ success: true }),
}));

jest.mock('../controllers/googleAuth.controller', () => ({
  googleSignIn: (_q, res) => res.json({ success: true }),
}));

// authenticate middleware — returns 401 for missing Bearer (the normal behaviour)
jest.mock('../middleware/auth.middleware', () => ({
  authenticate: (req, res, next) => {
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }
    req.user = { id: 'u1', role: 'STUDENT', email: 'test@halqa.app' };
    next();
  },
  authorize:           (..._r) => (_q, _s, next) => next(),
  requireSchoolAccess: (_q, _s, next) => next(),
  optionalAuth:        (_q, _s, next) => next(),
  invalidateUserCache: jest.fn(),
  USER_SELECT: {},
}));

// Mock Stripe to prevent real network calls
jest.mock('stripe', () => jest.fn().mockImplementation(() => ({
  webhooks: {
    constructEvent: jest.fn(() => { throw new Error('No signature'); }),
  },
})));

// ─── Build apps ───────────────────────────────────────────────────────────────
function buildAuthApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/auth', require('../routes/auth.routes'));
  return app;
}

function buildUserApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/users', require('../routes/user.routes'));
  return app;
}

function buildStripeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/stripe', require('../routes/stripe.routes'));
  return app;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
const ALLOWED_ORIGIN = 'http://localhost:3000';
const EVIL_ORIGIN    = 'https://evil.attacker.com';

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('RB-014 CSRF Consistency Audit', () => {

  // ── Test 1 — Positive: matching Origin on /auth/refresh is NOT rejected by csrfProtect ──
  describe('POST /api/v1/auth/refresh — matching Origin', () => {
    it('should not return 403 (csrfProtect passes; downstream may 401 for missing cookie)', async () => {
      const app = buildAuthApp();
      const res = await request(app)
        .post('/api/v1/auth/refresh')
        .set('Origin', ALLOWED_ORIGIN)
        .send({});

      // csrfProtect passes → downstream controller returns 401 (no refresh token cookie)
      // 403 would indicate csrfProtect rejected the request — that must NOT happen here
      expect(res.status).not.toBe(403);
      // Confirm it is not a CSRF block specifically
      if (res.body?.error?.code) {
        expect(res.body.error.code).not.toBe('CSRF_001');
      }
    });
  });

  // ── Test 2 — Negative: mismatched Origin on /auth/refresh → 403 CSRF_001 ──
  describe('POST /api/v1/auth/refresh — mismatched Origin', () => {
    it('should return 403 with CSRF_001 error code', async () => {
      const app = buildAuthApp();
      const res = await request(app)
        .post('/api/v1/auth/refresh')
        .set('Origin', EVIL_ORIGIN)
        .send({});

      expect(res.status).toBe(403);
      expect(res.body.success).toBe(false);
      expect(res.body.error.code).toBe('CSRF_001');
    });
  });

  // ── Test 3 — Negative: mismatched Origin on /auth/logout → 403 ──
  describe('POST /api/v1/auth/logout — mismatched Origin', () => {
    it('should return 403 from csrfProtect before authenticate runs', async () => {
      const app = buildAuthApp();
      const res = await request(app)
        .post('/api/v1/auth/logout')
        .set('Origin', EVIL_ORIGIN)
        .send({});

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('CSRF_001');
    });
  });

  // ── Test 4 — No Origin on /auth/refresh — allowed (same-origin / curl / S2S) ──
  describe('POST /api/v1/auth/refresh — no Origin header', () => {
    it('should not return 403 (absent Origin is allowed by csrfProtect)', async () => {
      const app = buildAuthApp();
      const res = await request(app)
        .post('/api/v1/auth/refresh')
        .send({});

      // csrfProtect allows absent Origin → downstream 401 (no cookie), not 403
      expect(res.status).not.toBe(403);
    });
  });

  // ── Test 5 — Bearer-only route: no csrfProtect applied, absent Origin is fine ──
  // GET /api/v1/users/me uses authenticate() (Bearer required) — csrfProtect is
  // NOT on this route. Without a Bearer token the response is 401 from authenticate(),
  // not 403 from csrfProtect. This confirms Bearer-only routes are Class B.
  describe('GET /api/v1/users/me — Bearer-only route, cross-origin Origin', () => {
    it('should return 401 (no Bearer token) not 403 from CSRF check', async () => {
      const app = buildUserApp();
      const res = await request(app)
        .get('/api/v1/users/me')
        .set('Origin', EVIL_ORIGIN)
        .send({});

      // 401 from authenticate() — csrfProtect is not on this route at all
      // 403 would only come from csrfProtect, which should NOT be on this route
      expect(res.status).toBe(401);
    });
  });

  // ── Test 6 — Stripe webhook: cross-origin Origin not blocked by csrfProtect ──
  // /api/v1/stripe/webhook has NO csrfProtect middleware — only Stripe HMAC
  // signature verification. A cross-origin Origin header should NOT trigger a
  // 403 from csrfProtect (the route doesn't have it). It should return 400 or
  // 500 from the Stripe signature check (mocked to throw).
  describe('POST /api/v1/stripe/webhook — cross-origin Origin, no csrfProtect', () => {
    it('should not return 403 CSRF_001 (csrfProtect is not on webhook route)', async () => {
      const app = buildStripeApp();
      const res = await request(app)
        .post('/api/v1/stripe/webhook')
        .set('Origin', EVIL_ORIGIN)
        .set('Content-Type', 'application/json')
        .send(Buffer.from('{"type":"test"}'));

      // csrfProtect is not applied — any status except 403/CSRF_001 is correct
      expect(res.status).not.toBe(403);
      if (res.body?.error?.code) {
        expect(res.body.error.code).not.toBe('CSRF_001');
      }
    });
  });

  // ── Test 7 — csrfProtect unit: multiple allowed origins (comma-separated CLIENT_URL) ──
  describe('csrfProtect unit — multiple allowed origins', () => {
    it('should allow any origin in the CLIENT_URL comma-separated list', async () => {
      const original = process.env.CLIENT_URL;
      process.env.CLIENT_URL = 'http://localhost:3000,https://app.halqa.com';

      // Re-require to pick up new env — jest module cache must be cleared
      jest.resetModules();
      // Re-mock logger after reset
      jest.mock('../utils/logger', () => ({
        debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(),
      }));
      const { csrfProtect } = require('../middleware/csrf');

      const req  = { headers: { origin: 'https://app.halqa.com' }, method: 'POST', path: '/auth/refresh' };
      const res  = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      const next = jest.fn();

      csrfProtect(req, res, next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(res.status).not.toHaveBeenCalled();

      process.env.CLIENT_URL = original;
    });
  });

  // ── Test 8 — csrfProtect unit: trailing slash normalisation ──
  describe('csrfProtect unit — trailing slash normalisation', () => {
    it('should allow origin with trailing slash that matches CLIENT_URL after normalisation', async () => {
      const original = process.env.CLIENT_URL;
      process.env.CLIENT_URL = 'http://localhost:3000';

      jest.resetModules();
      jest.mock('../utils/logger', () => ({
        debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(),
      }));
      const { csrfProtect } = require('../middleware/csrf');

      // Origin with trailing slash — should still match
      const req  = { headers: { origin: 'http://localhost:3000/' }, method: 'POST', path: '/auth/refresh' };
      const res  = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      const next = jest.fn();

      csrfProtect(req, res, next);
      expect(next).toHaveBeenCalledTimes(1);

      process.env.CLIENT_URL = original;
    });
  });

});
