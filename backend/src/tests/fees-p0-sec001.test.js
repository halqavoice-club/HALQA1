'use strict';
/**
 * FEE-P0-SEC-001 — Stripe webhook raw-body signature verification on the FULL app
 * ─────────────────────────────────────────────────────────────────────────────
 * Mounts the actual application entry point (src/app.js) with its REAL
 * middleware registration order (express.raw() for the webhook path, then the
 * global express.json()). Verifies:
 *
 *   A. A validly-signed fee_payment webhook (signed with
 *      stripe.webhooks.generateTestHeaderString) reaches the handler as a raw
 *      Buffer, passes constructEvent, and marks the fee PAID (200).
 *   B. An invalid signature is rejected with 400.
 *   C. A normal JSON API route still parses JSON correctly.
 *
 * STRIPE_SKIP_SIGNATURE is NOT used — the real constructEvent path runs.
 * All Prisma / Redis / Socket.IO access is mocked. No DB, no network.
 */

jest.mock('../utils/prisma', () => ({
  user: {
    findUnique: jest.fn(),
  },
  schoolMembership: {
    findFirst: jest.fn(),
    findUnique: jest.fn(),
  },
  student: {
    findFirst: jest.fn(),
  },
  guardian: {
    findFirst: jest.fn(),
  },
  feeRecord: {
    findFirst: jest.fn().mockResolvedValue(null),
    findMany: jest.fn().mockResolvedValue([]),
    findUnique: jest.fn().mockResolvedValue(null),
    count: jest.fn().mockResolvedValue(0),
    aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
    create: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    delete: jest.fn(),
  },
  coinPackage: {
    findUnique: jest.fn(),
  },
  walletTransaction: {
    findUnique: jest.fn().mockResolvedValue(null),
    findFirst: jest.fn().mockResolvedValue(null),
  },
  $transaction: jest.fn(),
  $disconnect: jest.fn(),
}));

jest.mock('../utils/redis', () => ({
  isRedisReady: jest.fn(() => false),
  getCache: jest.fn().mockResolvedValue(null),
  setCache: jest.fn().mockResolvedValue(true),
  deleteCache: jest.fn().mockResolvedValue(true),
  deleteCachePattern: jest.fn().mockResolvedValue(true),
}));

jest.mock('../services/notification.service', () => ({
  notify: jest.fn().mockResolvedValue(true),
}));

jest.mock('../sockets', () => ({
  getIo: jest.fn(() => ({ to: jest.fn().mockReturnThis(), emit: jest.fn() })),
}));

// authenticate is mocked at the boundary — the middleware itself is untouched.
jest.mock('../middleware/auth.middleware', () => ({
  authenticate: (req, _res, next) => {
    req.user = {
      id: 'u-student',
      role: 'STUDENT',
      schoolId: 'school-a',
      status: 'ACTIVE',
      email: 'student@halqa.app',
      firstName: 'Stu',
      lastName: 'Dent',
    };
    next();
  },
  optionalAuth: (req, _res, next) => {
    if (!req.user) {
      req.user = {
        id: 'u-student',
        role: 'STUDENT',
        schoolId: 'school-a',
        status: 'ACTIVE',
        email: 'student@halqa.app',
      };
    }
    next();
  },
  authorize: (..._roles) => (_req, _res, next) => next(),
  requireSchoolAccess: (_req, _res, next) => next(),
  getUserFromCache: jest.fn().mockResolvedValue(null),
  invalidateUserCache: jest.fn(),
  USER_SELECT: {},
}));

const request = require('supertest');
const Stripe  = require('stripe'); // REAL SDK — generateTestHeaderString + constructEvent
const prisma  = require('../utils/prisma');

// ─── Environment: real signature verification (no STRIPE_SKIP_SIGNATURE) ─────
const TEST_WEBHOOK_SECRET = 'whsec_' + require('crypto').randomBytes(24).toString('hex');
process.env.STRIPE_SECRET_KEY     = 'sk_test_fullapp_signature_check';
process.env.STRIPE_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;
delete process.env.STRIPE_SKIP_SIGNATURE; // forbidden workaround must not be used
// validateEnv (REQUIRED_ALWAYS) requires DATABASE_URL; the Prisma client is
// fully mocked so this URL is never connected to.
process.env.DATABASE_URL = 'mysql://unit:unit@127.0.0.1:3306/halqa_unit_test?connection_limit=5';

// ─── The actual full application (real middleware order) ────────────────────
const app = require('../app');

// ─── Webhook payload builder ──────────────────────────────────────────────────
function makeFeePaymentEvent({ feeId = 'fee-1', studentId = 'stu-1', sessionId = 'cs_fee_test' } = {}) {
  return JSON.stringify({
    id: 'evt_fee_test',
    object: 'event',
    type: 'checkout.session.completed',
    data: {
      object: {
        id: sessionId,
        object: 'checkout.session',
        payment_status: 'paid',
        metadata: {
          type: 'fee_payment',
          feeId,
          studentId,
          paidBy: 'u-student',
        },
      },
    },
  });
}

// ─── TEST A: valid signature on the full app → 200, fee marked PAID ───────────
describe('FEE-P0-SEC-001: full-app Stripe webhook signature verification', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Idempotency: no existing processed fee (first findFirst call: id+stripeSessionId check)
    // Second findFirst call: load fee by id to determine deletedAt state
    prisma.feeRecord.findFirst
      .mockResolvedValueOnce(null)  // idempotency: not yet paid
      .mockResolvedValueOnce({      // fee exists, not deleted
        id: 'fee-1',
        status: 'PENDING',
        deletedAt: null,
        notes: null,
      });
    prisma.feeRecord.update.mockResolvedValue({
      id: 'fee-1',
      status: 'PAID',
      stripeSessionId: 'cs_fee_test',
    });
  });

  test('validly-signed fee_payment webhook → 200 and fee marked PAID', async () => {
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2024-11-20.acacia' });

    const payload = makeFeePaymentEvent();
    const header = stripe.webhooks.generateTestHeaderString({
      payload,
      secret: TEST_WEBHOOK_SECRET,
    });

    const res = await request(app)
      .post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', header)
      .send(payload);

    expect(res.status).toBe(200);
    expect(res.body.received).toBe(true);
    // The fee was marked PAID through the real DB update path
    expect(prisma.feeRecord.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'fee-1' },
        data: expect.objectContaining({
          status: 'PAID',
          stripeSessionId: 'cs_fee_test',
        }),
      })
    );
  });

  test('invalid signature on the full app → 400, fee NOT marked PAID', async () => {
    const payload = makeFeePaymentEvent({ sessionId: 'cs_fee_invalid' });

    // Signed with the WRONG secret
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2024-11-20.acacia' });
    const header = stripe.webhooks.generateTestHeaderString({
      payload,
      secret: 'whsec_wrong_secret_entirely_000',
    });

    const res = await request(app)
      .post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', header)
      .send(payload);

    expect(res.status).toBe(400);
    expect(prisma.feeRecord.update).not.toHaveBeenCalled();
  });

  test('tampered payload (signature does not match body) → 400', async () => {
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2024-11-20.acacia' });

    const signedPayload = makeFeePaymentEvent({ feeId: 'fee-1', sessionId: 'cs_fee_tamper' });
    const header = stripe.webhooks.generateTestHeaderString({
      payload: signedPayload,
      secret: TEST_WEBHOOK_SECRET,
    });

    // Send a DIFFERENT body than the one signed
    const tampered = makeFeePaymentEvent({ feeId: 'fee-evil', sessionId: 'cs_fee_tamper' });

    const res = await request(app)
      .post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', header)
      .send(tampered);

    expect(res.status).toBe(400);
    expect(prisma.feeRecord.update).not.toHaveBeenCalled();
  });
});

// ─── TEST C: normal JSON routes still parse JSON on the full app ─────────────
describe('FEE-P0-SEC-001: normal JSON API routes unaffected', () => {
  test('JSON body is parsed by the global express.json() (stripe/checkout)', async () => {
    // coinPackage lookup happens only AFTER validation passes —
    // if JSON parsing were broken, body would be empty and we'd get a
    // 400 validation error instead of reaching the package lookup (404).
    prisma.coinPackage.findUnique.mockResolvedValue(null);

    const res = await request(app)
      .post('/api/v1/stripe/checkout')
      .set('Content-Type', 'application/json')
      .send({ packageId: 'pkg-gold' });

    expect(res.status).toBe(404); // package not found — body WAS parsed
    expect(prisma.coinPackage.findUnique).toHaveBeenCalledWith({ where: { id: 'pkg-gold' } });
  });

  test('GET /api/v1/fees returns JSON with role-scoped query', async () => {
    // Student membership for school-a
    prisma.schoolMembership.findFirst.mockResolvedValue({
      id: 'm1',
      userId: 'u-student',
      schoolId: 'school-a',
      role: 'STUDENT',
      status: 'ACTIVE',
    });
    prisma.student.findFirst.mockResolvedValue({ id: 'stu-1' });
    prisma.feeRecord.findMany.mockResolvedValue([]);
    prisma.feeRecord.count.mockResolvedValue(0);

    const res = await request(app)
      .get('/api/v1/fees')
      .set('x-school-id', 'school-a');

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.summary).toBeDefined();
  });
});

// ─── TEST D: checkout.session.expired clears stripeSessionId (FU-1 fix) ──────
describe('FEE-P0-SEC-001: checkout.session.expired clears stripeSessionId', () => {
  const stripe = new (require('stripe'))(process.env.STRIPE_SECRET_KEY, { apiVersion: '2024-11-20.acacia' });

  function makeExpiredSessionEvent({ feeId = 'fee-1', sessionId = 'cs_expired_test' } = {}) {
    return JSON.stringify({
      id: 'evt_expired_test',
      object: 'event',
      type: 'checkout.session.expired',
      data: {
        object: {
          id: sessionId,
          object: 'checkout.session',
          payment_status: 'unpaid',
          metadata: { type: 'fee_payment', feeId },
        },
      },
    });
  }

  beforeEach(() => jest.clearAllMocks());

  test('expired fee_payment session → 200 and stripeSessionId cleared on fee', async () => {
    prisma.feeRecord.updateMany.mockResolvedValue({ count: 1 });

    const payload = makeExpiredSessionEvent();
    const header  = stripe.webhooks.generateTestHeaderString({
      payload, secret: TEST_WEBHOOK_SECRET,
    });

    const res = await request(app)
      .post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', header)
      .send(payload);

    expect(res.status).toBe(200);
    expect(prisma.feeRecord.updateMany).toHaveBeenCalledWith({
      where: { id: 'fee-1', stripeSessionId: 'cs_expired_test' },
      data:  { stripeSessionId: null },
    });
  });

  test('expired session with no matching fee row → 200, no error (idempotent)', async () => {
    prisma.feeRecord.updateMany.mockResolvedValue({ count: 0 });

    const payload = makeExpiredSessionEvent({ feeId: 'fee-already-paid' });
    const header  = stripe.webhooks.generateTestHeaderString({
      payload, secret: TEST_WEBHOOK_SECRET,
    });

    const res = await request(app)
      .post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', header)
      .send(payload);

    expect(res.status).toBe(200);
    // updateMany called but matched 0 rows — no error, correct acknowledgement
    expect(prisma.feeRecord.updateMany).toHaveBeenCalledTimes(1);
  });

  test('expired non-fee session (coin purchase) → 200, fee record untouched', async () => {
    const payload = JSON.stringify({
      id: 'evt_coin_expired',
      object: 'event',
      type: 'checkout.session.expired',
      data: {
        object: {
          id: 'cs_coins_expired',
          object: 'checkout.session',
          payment_status: 'unpaid',
          metadata: { type: 'coin_purchase', userId: 'u-1', packageId: 'pkg-gold' },
        },
      },
    });
    const header = stripe.webhooks.generateTestHeaderString({
      payload, secret: TEST_WEBHOOK_SECRET,
    });

    const res = await request(app)
      .post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', header)
      .send(payload);

    expect(res.status).toBe(200);
    // Non-fee session: feeRecord must not be touched
    expect(prisma.feeRecord.updateMany).not.toHaveBeenCalled();
  });
});
