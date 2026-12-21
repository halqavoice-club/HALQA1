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
 * PHASE 6 — XSS-I-01..06 — Voice sendMessage sanitization INTEGRATION tests
 *
 * Scope §1.1 entry 14 / report §5.4. Requires a real test database
 * (DATABASE_URL), MySQL and Redis via app.startServer(). The suite follows the
 * established DESTRUCTIVE_TESTS self-skip pattern: without DATABASE_URL the
 * entire file skips rather than silently passing.
 */
const request = require('supertest');
const bcrypt  = require('bcryptjs');
const prisma  = require('../../utils/prisma');
const logger  = require('../../utils/logger');
const { generateAccessToken } = require('../../utils/jwt');

const uid       = () => `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const testEmail = () => `voice-xss-integ-${uid()}@integration-test.halqa`;

const hasDatabase = !!process.env.DATABASE_URL;
const describeIntegration = hasDatabase ? describe : describe.skip;

async function createUser(extra = {}) {
  return prisma.user.create({
    data: Object.assign({
      email:         testEmail(),
      passwordHash:  await bcrypt.hash('Test1234!', 10),
      firstName:     'XssTest',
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
let host, recipient;
let roomId;

describeIntegration('PHASE 6 — XSS-I: voice message sanitization (integration)', function () {
  beforeAll(async function () {
    process.env.PORT = '0';
    app = require('../../app');
    await app.startServer();
    [host, recipient] = await Promise.all([
      createUser({ role: 'MEMBER', schoolId: null }),
      createUser({ role: 'MEMBER', schoolId: null }),
    ]);
    const created = await request(app)
      .post('/api/v1/voice')
      .set('Authorization', tok(host))
      .send({ title: `XssInteg ${uid()}`, privacy: 'PUBLIC' });
    roomId = created.body?.data?.id;
    // The recipient must be an active participant to read messages in any
    // privacy mode and to represent a second viewer of the sanitized body.
    await request(app).post(`/api/v1/voice/${roomId}/join`).set('Authorization', tok(recipient));
  }, 60000);

  afterAll(async function () {
    try {
      const jobScheduler = require('../../utils/jobScheduler');
      jobScheduler.shutdown();
    } catch { /* non-fatal */ }
    const emails = [host, recipient].filter(Boolean).map(u => u.email);
    try {
      if (roomId) await prisma.voiceRoom.deleteMany({ where: { id: roomId } }).catch(() => {});
      await prisma.user.deleteMany({ where: { email: { in: emails } } }).catch(() => {});
    } catch { /* ignore */ }
    await prisma.$disconnect();
    try {
      await require('../../app').shutdown('afterAll', { exitProcess: false });
    } catch { /* non-fatal */ }
  }, 40000);

  async function postMessage(sender, body) {
    return request(app)
      .post(`/api/v1/voice/${roomId}/messages`)
      .set('Authorization', tok(sender))
      .send({ body });
  }

  async function readMessages(reader) {
    return request(app)
      .get(`/api/v1/voice/${roomId}/messages`)
      .set('Authorization', tok(reader));
  }

  test('XSS-I-01 — a tagged body is stored sanitized and retrieved sanitized', async function () {
    const sent = await postMessage(host, 'hello <b>world</b>');
    expect([201, 200]).toContain(sent.status);
    const read = await readMessages(host);
    expect(read.status).toBe(200);
    const bodies = read.body.data.map(m => m.body);
    expect(bodies.some(b => b.includes('hello world'))).toBe(true);
    expect(bodies.every(b => !b.includes('<'))).toBe(true);
  });

  test('XSS-I-02 — an onerror payload is sanitized end-to-end', async function () {
    const payload = '<img src=x onerror=alert(1)>legit';
    const sent = await postMessage(host, payload);
    expect([201, 200]).toContain(sent.status);
    const read = await readMessages(host);
    const stored = read.body.data.find(m => m.body.includes('legit'));
    expect(stored).toBeTruthy();
    expect(stored.body).not.toContain('onerror');
    expect(stored.body).not.toContain('<');
  });

  test('XSS-I-03 — recipients see the sanitized body, never the raw markup', async function () {
    await postMessage(host, 'shared <script>alert(1)</script>message');
    const read = await readMessages(recipient);
    expect(read.status).toBe(200);
    const bodies = read.body.data.map(m => m.body);
    expect(bodies.some(b => b.includes('shared') && b.includes('message'))).toBe(true);
    expect(bodies.every(b => !b.includes('<script') && !b.includes('alert(1)'))).toBe(true);
  });

  test('XSS-I-04 — legitimate text plus emoji passes through unchanged end-to-end', async function () {
    const text = 'مرحبا 🎉 legit text 😀';
    const sent = await postMessage(host, text);
    expect([201, 200]).toContain(sent.status);
    const read = await readMessages(host);
    const stored = read.body.data.find(m => m.body.includes('مرحبا'));
    expect(stored).toBeTruthy();
    expect(stored.body).toBe(text);
  });

  test('XSS-I-05 — the structured xss_sanitized security log is emitted on write', async function () {
    const warnSpy = jest.spyOn(logger, 'warn');
    try {
      const sent = await postMessage(host, 'logged <i>payload</i>');
      expect([201, 200]).toContain(sent.status);
      const xssLogs = warnSpy.mock.calls.filter(
        (args) => args[1] && args[1].event === 'xss_sanitized'
      );
      expect(xssLogs.length).toBeGreaterThanOrEqual(1);
      const meta = xssLogs[xssLogs.length - 1][1];
      expect(meta.roomId).toBe(roomId);
      expect(typeof meta.originalLength).toBe('number');
      expect(typeof meta.sanitizedLength).toBe('number');
      expect(JSON.stringify(xssLogs)).not.toContain('<i>');
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('XSS-I-06 — the DB-persisted body carries no tags or script content', async function () {
    await postMessage(host, 'dbcheck <script>x</script>row');
    const rows = await prisma.voiceMessage.findMany({ where: { roomId } });
    expect(rows.length).toBeGreaterThan(0);
    rows.forEach(row => {
      expect(row.body).not.toContain('<');
      expect(row.body).not.toContain('script');
    });
  });

  test('XSS-I-07 — pure-script body is rejected with 400 at the global sanitization middleware', async function () {
    const before = await prisma.voiceMessage.findMany({ where: { roomId } });
    const res = await postMessage(host, '<script>alert(1)</script>');
    // The global sanitize middleware (src/middleware/sanitize.js) strips HTML tags
    // from req.body before validators run. For markup-only input '<script>alert(1)</script>',
    // stripHtml() returns '' (empty string). The Zod validator then rejects with HTTP 400
    // "Message body is required" before the controller's post-sanitization guard ever executes.
    // This is defense-in-depth: the middleware catches the attack before it reaches the controller.
    // The controller-level guard (voice.controller.js:2223) is verified by XSS-U-11 and XSS-U-12.
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.message).toBe('Validation failed');
    expect(res.body.errors).toBeDefined();
    expect(res.body.errors[0].field).toBe('body');
    expect(res.body.errors[0].message).toMatch(/body.*required/i);
    const after = await prisma.voiceMessage.findMany({ where: { roomId } });
    expect(after.length).toBe(before.length);
  });
});
