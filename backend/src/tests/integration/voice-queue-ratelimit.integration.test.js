'use strict';
// ─── Mock livekit-server-sdk (same pattern as voice.integration.test.js) ──────
jest.mock('livekit-server-sdk', () => ({
  AccessToken: jest.fn().mockImplementation(() => ({
    addGrant: jest.fn(),
    toJwt:    jest.fn().mockResolvedValue('mock-livekit-jwt'),
  })),
  RoomServiceClient: jest.fn().mockImplementation(() => ({
    removeParticipant:  jest.fn().mockResolvedValue({}),
    updateParticipant:  jest.fn().mockResolvedValue({}),
  })),
  VideoGrant: jest.fn(),
}));
// ─── Mock optional OpenTelemetry instrumentation packages ────────────────────
jest.mock('@opentelemetry/instrumentation-prisma', () => ({
  PrismaInstrumentation: jest.fn().mockImplementation(() => ({})),
}), { virtual: true });
jest.mock('@opentelemetry/instrumentation-redis', () => ({
  RedisInstrumentation: jest.fn().mockImplementation(() => ({})),
}), { virtual: true });
/**
 * PHASE 6 — RL-I-01..04 — Voice queue raise/cancel rate-limit INTEGRATION tests
 *
 * Scope §1.1 entry 15 / report §5.4. Requires a real test database
 * (DATABASE_URL), MySQL and Redis via app.startServer(). Self-skips without
 * DATABASE_URL following the established DESTRUCTIVE_TESTS pattern.
 *
 * Verifies the queueRateLimiter contract end-to-end: 30 combined
 * raise/cancel admissions per user per rolling 60 s window, per-user
 * isolation, and memory-store enforcement on Redis EVAL failure.
 */
const request    = require('supertest');
const express    = require('express');
const bcrypt     = require('bcryptjs');
const prisma     = require('../../utils/prisma');
const { generateAccessToken } = require('../../utils/jwt');

const uid       = () => `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const testEmail = () => `voice-rl-integ-${uid()}@integration-test.halqa`;

const hasDatabase = !!process.env.DATABASE_URL;
const describeIntegration = hasDatabase ? describe : describe.skip;

async function createUser(extra = {}) {
  return prisma.user.create({
    data: Object.assign({
      email:         testEmail(),
      passwordHash:  await bcrypt.hash('Test1234!', 10),
      firstName:     'RlTest',
      lastName:      'User',
      role:          'MEMBER',
      status:        'ACTIVE',
      emailVerified: true,
    }, extra)
  });
}

function tok(user) {
  return 'Bearer ' + generateAccessToken({
    userId: user.id, role: user.role, schoolId: user.schoolId || null
  });
}

let app;
let host;
let roomId;

describeIntegration('PHASE 6 — RL-I: voice queue raise/cancel rate limiter (integration)', function () {
  beforeAll(async function () {
    process.env.PORT = '0';
    app = require('../../app');
    await app.startServer();
    host = await createUser({ role: 'MEMBER', schoolId: null });
    const created = await request(app)
      .post('/api/v1/voice')
      .set('Authorization', tok(host))
      .send({ title: `RlInteg ${uid()}`, privacy: 'PUBLIC' });
    roomId = created.body?.data?.id;
  }, 60000);

  afterAll(async function () {
    try {
      const jobScheduler = require('../../utils/jobScheduler');
      jobScheduler.shutdown();
    } catch { /* non-fatal */ }
    try {
      if (roomId) await prisma.voiceRoom.deleteMany({ where: { id: roomId } }).catch(() => {});
      if (host) {
        await prisma.user.deleteMany({ where: { email: host.email } }).catch(() => {});
      }
    } catch { /* ignore */ }
    await prisma.$disconnect();
    try {
      await require('../../app').shutdown('afterAll', { exitProcess: false });
    } catch { /* non-fatal */ }
  }, 40000);

  async function raise(user) {
    return request(app)
      .post(`/api/v1/voice/${roomId}/queue/raise`)
      .set('Authorization', tok(user));
  }

  async function cancel(user) {
    return request(app)
      .delete(`/api/v1/voice/${roomId}/queue/cancel`)
      .set('Authorization', tok(user));
  }

  test('RL-I-01 — 100 raise requests: exactly 30 admitted, 70 rejected with 429', async function () {
    const statuses = [];
    for (let i = 0; i < 100; i++) {
      statuses.push((await raise(host)).status);
    }
    expect(statuses.filter(s => s === 429)).toHaveLength(70);
    expect(statuses.filter(s => s !== 429)).toHaveLength(30);
  }, 240000);

  test('RL-I-02 — 20 raise + 20 cancel share ONE budget: 30 admitted, 10 rejected', async function () {
    // Uses a dedicated user so RL-I-01's exhausted 60 s window does not carry
    // over — the sliding-window log key is keyed by userId and RL-I-01 already
    // consumed the shared host's budget for this window.
    const user02 = await createUser({ role: 'MEMBER', schoolId: null });
    await request(app).post(`/api/v1/voice/${roomId}/join`).set('Authorization', tok(user02));
    try {
      const statuses = [];
      for (let i = 0; i < 20; i++) statuses.push((await request(app).post(`/api/v1/voice/${roomId}/queue/raise`).set('Authorization', tok(user02))).status);
      for (let i = 0; i < 20; i++) statuses.push((await request(app).delete(`/api/v1/voice/${roomId}/queue/cancel`).set('Authorization', tok(user02))).status);
      expect(statuses.filter(s => s === 429)).toHaveLength(10);
      expect(statuses.filter(s => s !== 429)).toHaveLength(30);
    } finally {
      await prisma.user.deleteMany({ where: { email: user02.email } }).catch(() => {});
    }
  }, 240000);

  test('RL-I-03 — per-user isolation: 10 users x 30 raise requests are ALL admitted', async function () {
    const users = await Promise.all(
      Array.from({ length: 10 }, () => createUser({ role: 'MEMBER', schoolId: null }))
    );
    try {
      for (const user of users) {
        await request(app).post(`/api/v1/voice/${roomId}/join`).set('Authorization', tok(user));
        for (let i = 0; i < 30; i++) {
          const r = await raise(user);
          expect(r.status).not.toBe(429);
        }
      }
    } finally {
      await prisma.user.deleteMany({
        where: { email: { in: users.map(u => u.email) } }
      }).catch(() => {});
    }
  }, 480000);

  test('RL-I-04 — Redis EVAL failure: memory fallback still enforces max 30 (no fail-open)', async function () {
    // Isolated fresh middleware module whose Redis client always fails EVAL,
    // exercising the degraded-store enforcement path for the queue-shaped
    // (slidingWindowLog) limiter against a per-process memory store.
    jest.resetModules();
    jest.doMock('../../utils/redis', () => ({
      isRedisReady: jest.fn(() => true),
      getRedis: () => ({ eval: () => Promise.reject(new Error('Integration Redis outage')) }),
      getCache: jest.fn(),
      setCache: jest.fn(),
    }));
    const { createCachedUserRateLimiter } = require('../../middleware/rateLimiter.user');
    const softQueueLimiter = createCachedUserRateLimiter('queueRateLimiter', {
      windowMs: 60 * 1000,
      max: 30,
      algorithm: 'slidingWindowLog',
      keyGenerator: () => 'rl-i-04-user',
    });
    const probeApp = express();
    probeApp.use(express.json());
    probeApp.post('/raise', softQueueLimiter, (_req, res) => res.json({ raised: true }));
    const statuses = [];
    for (let i = 0; i < 31; i++) {
      statuses.push((await request(probeApp).post('/raise')).status);
    }
    expect(statuses.filter(s => s === 200)).toHaveLength(30);
    expect(statuses.filter(s => s === 429)).toHaveLength(1);
    jest.resetModules();
    jest.unmock('../../utils/redis');
  }, 120000);
});
