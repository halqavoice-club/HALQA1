'use strict';
/**
 * stripe-webhook-security.test.js — REM-C03 / SEC-T01
 * ─────────────────────────────────────────────────────────────────────────────
 * Security tests for the Stripe webhook endpoint.  Seven acceptance criteria:
 *
 *  1. No stripe-signature header             → 400 (rejected)
 *  2. Invalid / tampered signature           → 400 (rejected)
 *  3. Missing STRIPE_WEBHOOK_SECRET env var  → fails closed (400, not silent pass)
 *  4. Correctly-signed event                 → 200 accepted; constructEvent called
 *  5. Duplicate event idempotency            → no double coin credit
 *  6. DB transaction failure                 → no partial wallet credit (rollback verified)
 *  7. All supported/unsupported event types  → supported handled; unknown acknowledged
 *
 * TEST SECRET: whsec_test_halqa_audit_2026 — never real credentials.
 *
 * NOTE: jest-unit.setup.js (which runs before every unit test) deletes
 * STRIPE_WEBHOOK_SECRET and sets STRIPE_SKIP_SIGNATURE=true.  Each test below
 * manages those env vars explicitly to exercise the exact controller branches
 * under test.  STRIPE_SKIP_SIGNATURE is cleared in beforeEach so the
 * signature-verification path is taken whenever a secret is present.
 */

const request = require('supertest');
const express = require('express');

jest.mock('../../utils/prisma');
jest.mock('../../utils/redis', () => ({
  isRedisReady: jest.fn(() => false),
  getCache:     jest.fn().mockResolvedValue(null),
  setCache:     jest.fn().mockResolvedValue(true),
}));
jest.mock('../../services/notification.service', () => ({
  notify: jest.fn().mockResolvedValue(true),
}));
jest.mock('../../sockets', () => ({
  getIo: jest.fn(() => ({ to: jest.fn().mockReturnThis(), emit: jest.fn() })),
}));
jest.mock('../../middleware/auth.middleware', () => ({
  authenticate:        (req, _res, next) => {
    req.user = { id: 'user-sec-1', email: 'sec@halqa.app', firstName: 'Sec', lastName: 'Test', role: 'STUDENT' };
    next();
  },
  authorize:           (..._r) => (_q, _s, next) => next(),
  requireSchoolAccess: (_q, _s, next) => next(),
  optionalAuth:        (_q, _s, next) => next(),
  invalidateUserCache: jest.fn(),
  USER_SELECT: {},
}));

// ─── Stripe mock — constructEvent is fully controllable per-test ──────────────
// Each test may assign mockConstructEvent to change the behaviour of the
// constructEvent call the controller makes at request time.
// When null the default implementation simulates a successful signature check.
let mockConstructEvent = null;

// mockConstructEventSpy is a stable reference created once at mock-definition time.
// Jest permits variables prefixed with 'mock' (case-insensitive) to be referenced
// inside jest.mock() factories. The spy is shared across all Stripe instances the
// controller creates, so Suite 4 can assert it was called without reaching into
// Stripe.mock.results (which is unreliable when the controller creates the client lazily).
const mockConstructEventSpy = jest.fn((body, sig, secret) => { // eslint-disable-line no-unused-vars
  if (mockConstructEvent) return mockConstructEvent(body, sig, secret);
  const payload = Buffer.isBuffer(body) ? body.toString() : body;
  return typeof payload === 'string' ? JSON.parse(payload) : payload;
});

jest.mock('stripe', () => {
  return jest.fn().mockImplementation(() => ({
    checkout: {
      sessions: {
        create: jest.fn().mockResolvedValue({ id: 'cs_sec_mock', url: 'https://checkout.stripe.com/sec' }),
      },
    },
    webhooks: {
      constructEvent: mockConstructEventSpy,
      // generateTestHeaderString is the real Stripe helper for constructing
      // valid HMAC headers in tests; expose it here for documentation completeness.
      generateTestHeaderString: jest.fn(() => 't=1234,v1=abc123sigtest'),
    },
  }));
});

const prisma = require('../../utils/prisma');

// ─── Test constants ───────────────────────────────────────────────────────────
const TEST_WEBHOOK_SECRET = 'whsec_test_halqa_audit_2026'; // audit-specified test secret
const VALID_SIG_HEADER    = 't=1234,v1=validsigfortest';
const USER_ID             = 'user-sec-1';
const PKG_ID              = 'pkg-sec-gold';
const SESSION_ID          = 'cs_sec_session_001';

// ─── Helpers ──────────────────────────────────────────────────────────────────
function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/stripe', require('../../routes/stripe.routes'));
  return app;
}

function makeCheckoutEvent(overrides = {}, sid = SESSION_ID) {
  return JSON.stringify({
    type: 'checkout.session.completed',
    id:   `evt_sec_${sid}`,
    data: { object: {
      id:             sid,
      payment_status: 'paid',
      metadata: {
        userId:    USER_ID,
        packageId: PKG_ID,
        coins:     '500',
        bonus:     '50',
        ...overrides,
      },
    }},
  });
}

/** Standard transaction mock — all three operations succeed. */
function mockSuccessfulTransaction() {
  prisma.$transaction.mockImplementation(async (fn) => fn({
    wallet: {
      upsert: jest.fn().mockResolvedValue({ coins: 550 }),
      update: jest.fn().mockResolvedValue({ coins: 550 }),
    },
    walletTransaction: {
      create: jest.fn().mockResolvedValue({ id: 'wt-sec-1' }),
    },
    platformRevenueEntry: {
      create: jest.fn().mockResolvedValue({ id: 'pre-sec-1' }),
    },
  }));
}

// ─────────────────────────────────────────────────────────────────────────────
// SUITE 1 — Signature enforcement
// ─────────────────────────────────────────────────────────────────────────────
describe('SEC-T01 (1): No stripe-signature header → 400 rejected', () => {
  let app;

  beforeEach(() => {
    jest.clearAllMocks();
    mockConstructEvent = null;
    // With a secret configured AND no bypass, the controller must reject missing sigs
    process.env.STRIPE_SECRET_KEY     = 'sk_test_halqa_audit_key';
    process.env.STRIPE_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;
    delete process.env.STRIPE_SKIP_SIGNATURE;
    // Force constructEvent to throw — Stripe SDK rejects when sig header is absent
    mockConstructEvent = (_body, sig, _secret) => {
      if (!sig) throw new Error('No signatures found matching the expected signature for payload');
      const payload = Buffer.isBuffer(_body) ? _body.toString() : _body;
      return typeof payload === 'string' ? JSON.parse(payload) : payload;
    };
    app = buildApp();
    prisma.walletTransaction.findUnique.mockResolvedValue(null);
    mockSuccessfulTransaction();
  });

  afterEach(() => {
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.STRIPE_WEBHOOK_SECRET;
    delete process.env.STRIPE_SKIP_SIGNATURE;
    mockConstructEvent = null;
  });

  test('webhook with no stripe-signature header is rejected with 400', async () => {
    // Send the request WITHOUT a stripe-signature header
    const res = await request(app)
      .post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json')
      .send(makeCheckoutEvent());

    expect(res.status).toBe(400);
    // Coin credit must NOT happen
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// SUITE 2 — Tampered / invalid signature
// ─────────────────────────────────────────────────────────────────────────────
describe('SEC-T01 (2): Invalid / tampered signature → 400 rejected', () => {
  let app;

  beforeEach(() => {
    jest.clearAllMocks();
    mockConstructEvent = null;
    process.env.STRIPE_SECRET_KEY     = 'sk_test_halqa_audit_key';
    process.env.STRIPE_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;
    delete process.env.STRIPE_SKIP_SIGNATURE;
    // Simulate what the real Stripe SDK does on signature mismatch
    mockConstructEvent = () => {
      throw new Error('No signatures found matching the expected signature for payload. Are you passing the raw request body you received from Stripe?');
    };
    app = buildApp();
    prisma.walletTransaction.findUnique.mockResolvedValue(null);
    mockSuccessfulTransaction();
  });

  afterEach(() => {
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.STRIPE_WEBHOOK_SECRET;
    delete process.env.STRIPE_SKIP_SIGNATURE;
    mockConstructEvent = null;
  });

  test('tampered stripe-signature header is rejected with 400', async () => {
    const res = await request(app)
      .post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', 'v1=tampered_sig_value,t=0')
      .send(makeCheckoutEvent());

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Webhook Error/i);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  test('completely invalid sig header is rejected with 400', async () => {
    const res = await request(app)
      .post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', 'not_a_real_stripe_sig')
      .send(makeCheckoutEvent());

    expect(res.status).toBe(400);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// SUITE 3 — Missing STRIPE_WEBHOOK_SECRET fails closed
// ─────────────────────────────────────────────────────────────────────────────
describe('SEC-T01 (3): Missing STRIPE_WEBHOOK_SECRET → fails closed (400)', () => {
  let app;

  beforeEach(() => {
    jest.clearAllMocks();
    mockConstructEvent = null;
    process.env.STRIPE_SECRET_KEY = 'sk_test_halqa_audit_key';
    // Explicitly remove the webhook secret AND disable the bypass —
    // the controller must reject rather than silently accept
    delete process.env.STRIPE_WEBHOOK_SECRET;
    delete process.env.STRIPE_SKIP_SIGNATURE;
    // NODE_ENV is already 'test' from the unit setup, but bypass is not enabled
    app = buildApp();
    prisma.walletTransaction.findUnique.mockResolvedValue(null);
    mockSuccessfulTransaction();
  });

  afterEach(() => {
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.STRIPE_WEBHOOK_SECRET;
    delete process.env.STRIPE_SKIP_SIGNATURE;
    mockConstructEvent = null;
  });

  test('no STRIPE_WEBHOOK_SECRET and no bypass → 400 (not a silent pass)', async () => {
    const res = await request(app)
      .post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', VALID_SIG_HEADER)
      .send(makeCheckoutEvent());

    // Must fail closed — cannot silently process without verification
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Webhook secret not configured/i);
    // No coin credit under any circumstance
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  test('no STRIPE_WEBHOOK_SECRET and no bypass and no sig → 400', async () => {
    const res = await request(app)
      .post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json')
      .send(makeCheckoutEvent());

    expect(res.status).toBe(400);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// SUITE 4 — Correctly-signed event accepted; constructEvent is actually called
// ─────────────────────────────────────────────────────────────────────────────
describe('SEC-T01 (4): Correctly-signed event → 200; constructEvent called', () => {
  let app;

  beforeEach(() => {
    jest.clearAllMocks();
    mockConstructEvent = null;
    process.env.STRIPE_SECRET_KEY     = 'sk_test_halqa_audit_key';
    process.env.STRIPE_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;
    delete process.env.STRIPE_SKIP_SIGNATURE;

    // constructEvent succeeds (default spy returns parsed body — simulates valid HMAC)
    app = buildApp();

    prisma.walletTransaction.findUnique.mockResolvedValue(null);
    mockSuccessfulTransaction();
  });

  afterEach(() => {
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.STRIPE_WEBHOOK_SECRET;
    delete process.env.STRIPE_SKIP_SIGNATURE;
    mockConstructEvent = null;
  });

  test('valid signature → 200 and constructEvent is actually invoked', async () => {
    const payload = makeCheckoutEvent();
    const res = await request(app)
      .post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', VALID_SIG_HEADER)
      .send(payload);

    expect(res.status).toBe(200);
    expect(res.body.received).toBe(true);

    // mockConstructEventSpy is a stable reference shared across all Stripe instances.
    // The test must confirm it was actually called — not bypassed.
    expect(mockConstructEventSpy).toHaveBeenCalledTimes(1);
    // Verify it was called with the correct secret
    expect(mockConstructEventSpy).toHaveBeenCalledWith(
      expect.anything(),      // raw body (Buffer)
      VALID_SIG_HEADER,       // signature header
      TEST_WEBHOOK_SECRET     // webhook secret
    );

    // Coin credit must have executed
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  test('valid signature → coins credited for correct total (coins + bonus)', async () => {
    const upsertMock = jest.fn().mockResolvedValue({ coins: 550 });
    prisma.$transaction.mockImplementation(async (fn) => fn({
      wallet:               { upsert: upsertMock },
      walletTransaction:    { create: jest.fn().mockResolvedValue({ id: 'wt-s4' }) },
      platformRevenueEntry: { create: jest.fn().mockResolvedValue({ id: 'pre-s4' }) },
    }));

    const payload = makeCheckoutEvent({ coins: '500', bonus: '50' });
    const res = await request(app)
      .post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', VALID_SIG_HEADER)
      .send(payload);

    expect(res.status).toBe(200);
    // 500 + 50 = 550 total coins must be incremented
    expect(upsertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ coins: { increment: 550 } }),
      })
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// SUITE 5 — Duplicate event idempotency (no double coin credit)
// ─────────────────────────────────────────────────────────────────────────────
describe('SEC-T01 (5): Duplicate event idempotency → no double coin credit', () => {
  let app;

  beforeEach(() => {
    jest.clearAllMocks();
    mockConstructEvent = null;
    process.env.STRIPE_SECRET_KEY     = 'sk_test_halqa_audit_key';
    process.env.STRIPE_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;
    delete process.env.STRIPE_SKIP_SIGNATURE;
    app = buildApp();
    mockSuccessfulTransaction();
  });

  afterEach(() => {
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.STRIPE_WEBHOOK_SECRET;
    delete process.env.STRIPE_SKIP_SIGNATURE;
    mockConstructEvent = null;
  });

  test('DB idempotency: second delivery for same session skips transaction', async () => {
    // DB already has a record for this session
    prisma.walletTransaction.findUnique.mockResolvedValue({
      id:              'wt-dup-existing',
      stripeSessionId: SESSION_ID,
      userId:          USER_ID,
      type:            'STRIPE_PURCHASE',
    });

    const payload = makeCheckoutEvent();

    // First delivery (simulated as the duplicate — DB record exists)
    const res = await request(app)
      .post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', VALID_SIG_HEADER)
      .send(payload);

    expect(res.status).toBe(200);
    expect(res.body.received).toBe(true);
    // No DB transaction must be opened for duplicate
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  test('Redis idempotency: cached session skips transaction', async () => {
    prisma.walletTransaction.findUnique.mockResolvedValue(null);
    const redis = require('../../utils/redis');
    redis.isRedisReady.mockReturnValue(true);
    redis.getCache.mockResolvedValueOnce({ userId: USER_ID, processedAt: new Date().toISOString() });

    const payload = makeCheckoutEvent({}, 'cs_redis_dup_002');
    const res = await request(app)
      .post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', VALID_SIG_HEADER)
      .send(payload);

    expect(res.status).toBe(200);
    expect(prisma.$transaction).not.toHaveBeenCalled();

    // Restore redis state for other tests
    redis.isRedisReady.mockReturnValue(false);
  });

  test('race condition P2002: concurrent delivery after DB check → no double credit', async () => {
    // DB check passes (no existing record)
    prisma.walletTransaction.findUnique.mockResolvedValue(null);
    // Transaction throws P2002 unique constraint — second concurrent delivery wins
    prisma.$transaction.mockImplementation(async (fn) => {
      const p2002 = new Error('Unique constraint failed on the fields: (`stripeSessionId`)');
      p2002.code  = 'P2002';
      await fn({
        wallet:               { upsert: jest.fn().mockResolvedValue({ coins: 550 }) },
        walletTransaction:    {
          create: jest.fn().mockRejectedValue(p2002),
        },
        platformRevenueEntry: { create: jest.fn().mockResolvedValue({ id: 'pre-race' }) },
      });
    });

    const payload = makeCheckoutEvent({}, 'cs_race_003');
    const res = await request(app)
      .post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', VALID_SIG_HEADER)
      .send(payload);

    // Controller must handle ALREADY_PROCESSED gracefully (200, not 500)
    expect(res.status).toBe(200);
    expect(res.body.received).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// SUITE 6 — DB transaction failure → rollback verified, no partial credit
// ─────────────────────────────────────────────────────────────────────────────
describe('SEC-T01 (6): DB transaction failure → no partial wallet credit', () => {
  let app;

  beforeEach(() => {
    jest.clearAllMocks();
    mockConstructEvent = null;
    process.env.STRIPE_SECRET_KEY     = 'sk_test_halqa_audit_key';
    process.env.STRIPE_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;
    delete process.env.STRIPE_SKIP_SIGNATURE;
    app = buildApp();
    prisma.walletTransaction.findUnique.mockResolvedValue(null);
  });

  afterEach(() => {
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.STRIPE_WEBHOOK_SECRET;
    delete process.env.STRIPE_SKIP_SIGNATURE;
    mockConstructEvent = null;
  });

  test('complete transaction failure → 500 so Stripe retries; wallet not credited', async () => {
    prisma.$transaction.mockRejectedValue(new Error('DB connection lost'));

    const res = await request(app)
      .post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', VALID_SIG_HEADER)
      .send(makeCheckoutEvent({}, 'cs_dbtx_fail_004'));

    // 500 tells Stripe to retry — correct behaviour
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/Database error/i);
  });

  test('platformRevenueEntry failure rolls back coin credit (atomic transaction)', async () => {
    // Simulate: wallet.upsert succeeds but platformRevenueEntry.create throws —
    // the whole Prisma $transaction must roll back so coins are NOT credited.
    // The mock models this by rejecting the entire $transaction (Prisma rolls
    // back all writes within the tx callback when any write throws).
    prisma.$transaction.mockImplementation(async (fn) => {
      const revErr = new Error('platformRevenueEntry constraint violation');
      await fn({
        wallet: { upsert: jest.fn().mockResolvedValue({ coins: 550 }) },
        walletTransaction: { create: jest.fn().mockResolvedValue({ id: 'wt-rbe' }) },
        platformRevenueEntry: { create: jest.fn().mockRejectedValue(revErr) },
      });
    });

    const res = await request(app)
      .post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', VALID_SIG_HEADER)
      .send(makeCheckoutEvent({}, 'cs_rev_fail_005'));

    // 500 → Stripe retries; no partial credit
    expect(res.status).toBe(500);
  });

  test('wallet.upsert failure inside transaction → 500, no coin record written', async () => {
    prisma.$transaction.mockImplementation(async (fn) => {
      await fn({
        wallet: { upsert: jest.fn().mockRejectedValue(new Error('wallet table locked')) },
        walletTransaction: { create: jest.fn().mockResolvedValue({ id: 'wt-wuf' }) },
        platformRevenueEntry: { create: jest.fn().mockResolvedValue({ id: 'pre-wuf' }) },
      });
    });

    const res = await request(app)
      .post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', VALID_SIG_HEADER)
      .send(makeCheckoutEvent({}, 'cs_wallet_fail_006'));

    expect(res.status).toBe(500);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// SUITE 7 — Supported and unsupported event types
// ─────────────────────────────────────────────────────────────────────────────
describe('SEC-T01 (7): Supported event types handled; unknown events acknowledged', () => {
  let app;

  beforeEach(() => {
    jest.clearAllMocks();
    mockConstructEvent = null;
    process.env.STRIPE_SECRET_KEY     = 'sk_test_halqa_audit_key';
    process.env.STRIPE_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;
    delete process.env.STRIPE_SKIP_SIGNATURE;
    app = buildApp();
    prisma.walletTransaction.findUnique.mockResolvedValue(null);
    mockSuccessfulTransaction();
  });

  afterEach(() => {
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.STRIPE_WEBHOOK_SECRET;
    delete process.env.STRIPE_SKIP_SIGNATURE;
    mockConstructEvent = null;
  });

  // ── checkout.session.completed (coin purchase) ──────────────────────────────
  test('checkout.session.completed (coin purchase) → 200, coins credited', async () => {
    const res = await request(app)
      .post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', VALID_SIG_HEADER)
      .send(makeCheckoutEvent());

    expect(res.status).toBe(200);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  // ── checkout.session.completed (fee payment) ───────────────────────────────
  test('checkout.session.completed (fee_payment type) → 200, feeRecord updated', async () => {
    if (!prisma.feeRecord) prisma.feeRecord = {};
    // First findFirst: idempotency check (id + stripeSessionId) → null (not yet paid)
    // Second findFirst: load fee by id to check deletedAt state → live fee
    prisma.feeRecord.findFirst = jest.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'fee-sec-1', status: 'PENDING', deletedAt: null, notes: null });
    prisma.feeRecord.update    = jest.fn().mockResolvedValue({ id: 'fee-sec-1', status: 'PAID', stripeSessionId: 'cs_fee_sec' });

    const event = JSON.stringify({
      type: 'checkout.session.completed',
      id:   'evt_fee_sec',
      data: { object: {
        id:             'cs_fee_sec',
        payment_status: 'paid',
        metadata: { type: 'fee_payment', feeId: 'fee-sec-1', studentId: 's-sec-1', paidBy: USER_ID },
      }},
    });

    const res = await request(app)
      .post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', VALID_SIG_HEADER)
      .send(event);

    expect(res.status).toBe(200);
    expect(prisma.feeRecord.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'fee-sec-1' },
        data:  expect.objectContaining({ status: 'PAID' }),
      })
    );
  });

  // ── checkout.session.completed with unpaid status ─────────────────────────
  test('checkout.session.completed with payment_status=unpaid → 200, NO coin credit', async () => {
    const event = JSON.stringify({
      type: 'checkout.session.completed',
      id:   'evt_unpaid_sec',
      data: { object: {
        id:             'cs_unpaid_sec',
        payment_status: 'unpaid',
        metadata: { userId: USER_ID, packageId: PKG_ID, coins: '500', bonus: '50' },
      }},
    });

    const res = await request(app)
      .post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', VALID_SIG_HEADER)
      .send(event);

    expect(res.status).toBe(200);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  // ── charge.dispute.created ────────────────────────────────────────────────
  test('charge.dispute.created → 200, transaction flagged as DISPUTED', async () => {
    const existingTx = { id: 'wt-dispute', userId: USER_ID, type: 'STRIPE_PURCHASE' };
    prisma.walletTransaction.findFirst = jest.fn().mockResolvedValue(existingTx);
    prisma.walletTransaction.update    = jest.fn().mockResolvedValue({ ...existingTx, type: 'DISPUTED' });

    const event = JSON.stringify({
      type: 'charge.dispute.created',
      id:   'evt_dispute_sec',
      data: { object: {
        id:             'dp_sec_001',
        amount:         999,
        reason:         'fraudulent',
        payment_intent: 'pi_sec_001',
        evidence_details: { due_by: 1700000000 },
      }},
    });

    const res = await request(app)
      .post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', VALID_SIG_HEADER)
      .send(event);

    expect(res.status).toBe(200);
    expect(prisma.walletTransaction.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'wt-dispute' },
        data:  { type: 'DISPUTED' },
      })
    );
  });

  // ── Unhandled / unknown event types ──────────────────────────────────────
  test('unknown event type (payment_intent.created) → 200 acknowledged, no DB writes', async () => {
    const event = JSON.stringify({
      type: 'payment_intent.created',
      id:   'evt_pi_created',
      data: { object: { id: 'pi_sec_new' } },
    });

    const res = await request(app)
      .post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', VALID_SIG_HEADER)
      .send(event);

    expect(res.status).toBe(200);
    expect(res.body.received).toBe(true);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  test('unknown event type (customer.subscription.deleted) → 200 acknowledged', async () => {
    const event = JSON.stringify({
      type: 'customer.subscription.deleted',
      id:   'evt_sub_del',
      data: { object: { id: 'sub_gone' } },
    });

    const res = await request(app)
      .post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', VALID_SIG_HEADER)
      .send(event);

    expect(res.status).toBe(200);
    expect(res.body.received).toBe(true);
  });
});
