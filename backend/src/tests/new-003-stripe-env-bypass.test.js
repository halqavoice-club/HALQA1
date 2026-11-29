'use strict';
/**
 * NEW-003: Stripe webhook signature bypass restricted to development/test only.
 * Verifies that staging, uat, qa, and production environments cannot use the bypass,
 * and that only NODE_ENV === 'development' or 'test' + STRIPE_SKIP_SIGNATURE=true is accepted.
 */
const request = require('supertest');
const express = require('express');

jest.mock('../utils/prisma');
jest.mock('../utils/redis', () => ({
  isRedisReady: jest.fn(() => false),
  getCache:     jest.fn().mockResolvedValue(null),
  setCache:     jest.fn().mockResolvedValue(true),
}));
jest.mock('../services/notification.service', () => ({
  notify: jest.fn().mockResolvedValue(true),
}));
jest.mock('../sockets', () => ({
  getIo: jest.fn(() => ({ to: jest.fn().mockReturnThis(), emit: jest.fn() })),
}));
// Shared hook (mock-prefixed, lazily consulted) so individual tests can
// override constructEvent behaviour for the instance the controller creates
// at request time. When null, constructEvent succeeds like a valid signature.
let mockConstructEvent = null;
jest.mock('stripe', () => {
  return jest.fn().mockImplementation(() => ({
    checkout: {
      sessions: {
        create: jest.fn().mockResolvedValue({ id: 'cs_mock', url: 'https://checkout.stripe.com/test' }),
      },
    },
    webhooks: {
      constructEvent: jest.fn((body, sig, secret) => {
        if (mockConstructEvent) return mockConstructEvent(body, sig, secret);
        // Simulate successful signature verification
        const payload = Buffer.isBuffer(body) ? body.toString() : body;
        return typeof payload === 'string' ? JSON.parse(payload) : payload;
      }),
    },
  }));
});
jest.mock('../middleware/auth.middleware', () => ({
  authenticate:        (req, _res, next) => { req.user = { id: 'user-1', email: 'test@halqa.app', firstName: 'Test', lastName: 'User', role: 'STUDENT' }; next(); },
  authorize:           (..._r) => (_q, _s, next) => next(),
  requireSchoolAccess: (_q, _s, next) => next(),
  optionalAuth:        (_q, _s, next) => next(),
  invalidateUserCache: jest.fn(),
  USER_SELECT: {},
}));

const prisma = require('../utils/prisma');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/stripe', require('../routes/stripe.routes'));
  return app;
}

function makeEvent() {
  return JSON.stringify({
    type: 'checkout.session.completed',
    id:   'evt_new003_test',
    data: { object: { id: 'cs_new003', payment_status: 'paid', metadata: {
      userId: 'user-1', packageId: 'pkg-1', coins: '500', bonus: '50',
    }}},
  });
}

describe('NEW-003: Stripe webhook bypass — NODE_ENV allowlist enforcement', () => {
  const ORIG_NODE_ENV = process.env.NODE_ENV;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.STRIPE_SECRET_KEY = 'sk_test_halqa_new003_key';
    delete process.env.STRIPE_WEBHOOK_SECRET;
    prisma.walletTransaction.findUnique.mockResolvedValue(null);
    prisma.$transaction.mockImplementation(async (fn) => fn({
      wallet: {
        upsert: jest.fn().mockResolvedValue({ coins: 550 }),
        update: jest.fn().mockResolvedValue({ coins: 550 }),
      },
      walletTransaction: { create: jest.fn().mockResolvedValue({ id: 'wt-new003' }) },
      platformRevenueEntry: { create: jest.fn().mockResolvedValue({ id: 'pre-new003' }) },
    }));
  });

  afterEach(() => {
    process.env.NODE_ENV = ORIG_NODE_ENV;
    delete process.env.STRIPE_SKIP_SIGNATURE;
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.STRIPE_WEBHOOK_SECRET;
    mockConstructEvent = null;
  });

  test('(1) staging + bypass=true → 400', async () => {
    process.env.NODE_ENV = 'staging';
    process.env.STRIPE_SKIP_SIGNATURE = 'true';
    const app = buildApp();
    const res = await request(app).post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json').send(makeEvent());
    expect(res.status).toBe(400);
  });

  test('(2) uat + bypass=true → 400', async () => {
    process.env.NODE_ENV = 'uat';
    process.env.STRIPE_SKIP_SIGNATURE = 'true';
    const app = buildApp();
    const res = await request(app).post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json').send(makeEvent());
    expect(res.status).toBe(400);
  });

  test('(3) qa + bypass=true → 400', async () => {
    process.env.NODE_ENV = 'qa';
    process.env.STRIPE_SKIP_SIGNATURE = 'true';
    const app = buildApp();
    const res = await request(app).post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json').send(makeEvent());
    expect(res.status).toBe(400);
  });

  test('(4) production + bypass=true → 400', async () => {
    process.env.NODE_ENV = 'production';
    process.env.STRIPE_SKIP_SIGNATURE = 'true';
    const app = buildApp();
    const res = await request(app).post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json').send(makeEvent());
    expect(res.status).toBe(400);
  });

  test('(5) development + bypass=true → 200', async () => {
    process.env.NODE_ENV = 'development';
    process.env.STRIPE_SKIP_SIGNATURE = 'true';
    const app = buildApp();
    const res = await request(app).post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json').send(makeEvent());
    expect(res.status).toBe(200);
  });

  test('(6) test + bypass=true → 200', async () => {
    process.env.NODE_ENV = 'test';
    process.env.STRIPE_SKIP_SIGNATURE = 'true';
    const app = buildApp();
    const res = await request(app).post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json').send(makeEvent());
    expect(res.status).toBe(200);
  });

  test('(7) production + no bypass → 400', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.STRIPE_SKIP_SIGNATURE;
    const app = buildApp();
    const res = await request(app).post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json').send(makeEvent());
    expect(res.status).toBe(400);
  });

  test('(8) production + invalid sig header + STRIPE_WEBHOOK_SECRET set + constructEvent throws → 400', async () => {
    process.env.NODE_ENV = 'production';
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_realproductionsecret';
    // Force constructEvent to throw — exercises the catch branch
    mockConstructEvent = () => {
      throw new Error('No signatures found matching the expected signature for payload');
    };
    const app = buildApp();
    const res = await request(app).post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', 'invalid_sig_value')
      .send(makeEvent());
    expect(res.status).toBe(400);
  });

  test('(9) development + valid sig + constructEvent succeeds → 200', async () => {
    process.env.NODE_ENV = 'development';
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_devtestsecret';
    // constructEvent succeeds by default (returns parsed body)
    const app = buildApp();
    const res = await request(app).post('/api/v1/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', 't=1234,v1=abc')
      .send(makeEvent());
    expect(res.status).toBe(200);
  });
});
