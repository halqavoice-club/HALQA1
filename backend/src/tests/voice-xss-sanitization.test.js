/**
 * PHASE 6 — XSS-U-01..10 — Voice sendMessage validation + sanitization unit tests
 *
 * Scope §1.1 entry 8 / report §5.4. Exercises backend/src/controllers/voice.controller.js
 * sendMessage directly with fully mocked Prisma/Redis/logger/sockets — no DB, no network.
 *
 *   XSS-U-01..03 — the 422 validation rejections (non-string body, empty body,
 *                  raw-body length > 2000 measured BEFORE sanitization)
 *   XSS-U-04..10 — sanitization and preservation behavior, including Unicode,
 *                  emoji and Arabic-RTL content preserved, and tags/scripts/
 *                  event handlers/javascript:/data: URIs stripped.
 */

'use strict';

// ── Mocks (pattern mirrored from unit/voice-mic-status.test.js) ───────────────
jest.mock('../utils/prisma', () => ({
  $transaction: jest.fn(),
  $queryRaw: jest.fn(),
  $executeRaw: jest.fn(),
  user: { findUnique: jest.fn(), findFirst: jest.fn() },
  voiceRoom: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  voiceParticipant: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn(), findMany: jest.fn() },
  voiceMessage: { create: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn() },
  voiceRoomMember: { findUnique: jest.fn(), upsert: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
}));
jest.mock('../utils/response', () => ({
  successResponse: (res, data, message, status = 200) => {
    res.statusCode = status;
    res.body = { success: true, data, message };
    return res;
  },
  errorResponse: (res, message, status = 400) => {
    res.statusCode = status;
    res.body = { success: false, message };
    return res;
  },
  paginatedResponse: jest.fn(),
  getPagination: jest.fn(),
  buildPaginationMeta: jest.fn(),
}));
jest.mock('../utils/redis', () => ({
  getRedis: jest.fn(() => ({ eval: jest.fn() })),
  isRedisReady: jest.fn(() => false),
  setCache: jest.fn(),
  getCache: jest.fn(),
  deleteCache: jest.fn().mockResolvedValue(undefined),
  deleteCachePattern: jest.fn(),
}));
jest.mock('../utils/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));
jest.mock('../sockets', () => ({ getIo: () => null }));

// ── Requires (after mocks) ──────────────────────────────────────────────────
const prisma = require('../utils/prisma');
const logger = require('../utils/logger');
const voice = require('../controllers/voice.controller');

// ── Helpers ──────────────────────────────────────────────────────────────────
function reqRes(body) {
  const req = {
    params: { id: 'room-1' },
    user: { id: 'user-1', firstName: 'A', lastName: 'B', role: 'MEMBER' },
    body: { body },
  };
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  const next = jest.fn();
  return { req, res, next };
}

function primeHappyPath() {
  prisma.voiceRoom.findUnique.mockResolvedValue({
    status: 'LIVE', deletedAt: null, commentsEnabled: true, slowMode: false, messageType: 'all',
  });
  prisma.voiceParticipant.findUnique.mockResolvedValue({
    id: 'p1', roomId: 'room-1', userId: 'user-1', role: 'SPEAKER', isActive: true,
  });
  prisma.voiceMessage.create.mockImplementation(async ({ data }) => ({
    id: 'm1', roomId: data.roomId, userId: data.userId, body: data.body,
  }));
}

function persistedBody() {
  expect(prisma.voiceMessage.create).toHaveBeenCalledTimes(1);
  return prisma.voiceMessage.create.mock.calls[0][0].data.body;
}

function securityLogCalls() {
  return logger.warn.mock.calls.filter(
    (args) => args[1] && args[1].event === 'xss_sanitized'
  );
}

// ── Tests ────────────────────────────────────────────────────────────────────
describe('PHASE 6 — XSS-U: voice sendMessage validation and sanitization', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    primeHappyPath();
  });

  test('XSS-U-01 — non-string body is rejected with 422 before sanitization or persistence', async () => {
    for (const bad of [undefined, 123, { html: '<b>x</b>' }, ['array']]) {
      jest.clearAllMocks();
      primeHappyPath();
      const { req, res, next } = reqRes(bad);
      await voice.sendMessage(req, res, next);
      expect(res.statusCode).toBe(422);
      expect(res.body.success).toBe(false);
      expect(res.body.message).toMatch(/non-empty string/i);
      expect(prisma.voiceMessage.create).not.toHaveBeenCalled();
      expect(next).not.toHaveBeenCalled();
    }
  });

  test('XSS-U-02 — empty and whitespace-only bodies are rejected with 422', async () => {
    for (const bad of ['', '   ', '\t\n ']) {
      jest.clearAllMocks();
      primeHappyPath();
      const { req, res, next } = reqRes(bad);
      await voice.sendMessage(req, res, next);
      expect(res.statusCode).toBe(422);
      expect(res.body.success).toBe(false);
      expect(prisma.voiceMessage.create).not.toHaveBeenCalled();
      expect(next).not.toHaveBeenCalled();
    }
  });

  test('XSS-U-03 — raw body longer than 2000 characters is rejected with 422 BEFORE sanitization', async () => {
    const oversized = 'a'.repeat(2001);
    const { req, res, next } = reqRes(oversized);
    await voice.sendMessage(req, res, next);
    expect(res.statusCode).toBe(422);
    expect(res.body.message).toMatch(/2000/i);
    expect(prisma.voiceMessage.create).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
    // Exactly 2000 characters is still accepted (boundary is inclusive).
    jest.clearAllMocks();
    primeHappyPath();
    const boundary = reqRes('b'.repeat(2000));
    await voice.sendMessage(boundary.req, boundary.res, boundary.next);
    expect(boundary.res.statusCode).toBe(201);
  });

  test('XSS-U-04 — markup tags are stripped while the inner text survives', async () => {
    const { req, res, next } = reqRes('<p>hi</p>');
    await voice.sendMessage(req, res, next);
    expect(res.statusCode).toBe(201);
    expect(persistedBody()).toBe('hi');
    expect(prisma.voiceMessage.create.mock.calls[0][0].data.roomId).toBe('room-1');
    expect(prisma.voiceMessage.create.mock.calls[0][0].data.userId).toBe('user-1');
  });

  test('XSS-U-05 — script payloads (including their body) are stripped and the security log is emitted', async () => {
    const { req, res, next } = reqRes('<script>alert(1)</script>hello');
    await voice.sendMessage(req, res, next);
    expect(res.statusCode).toBe(201);
    const persisted = persistedBody();
    expect(persisted).toBe('hello');
    expect(persisted).not.toContain('<');
    expect(persisted).not.toContain('script');
    expect(persisted).not.toContain('alert');
    // Structured security log: lengths only — no message content, no tokens.
    const logs = securityLogCalls();
    expect(logs.length).toBeGreaterThanOrEqual(1);
    const meta = logs[logs.length - 1][1];
    expect(meta.userId).toBe('user-1');
    expect(meta.roomId).toBe('room-1');
    expect(meta.originalLength).toBe('<script>alert(1)</script>hello'.length);
    expect(typeof meta.sanitizedLength).toBe('number');
    expect(JSON.stringify(logs)).not.toContain('alert(1)');
  });

  test('XSS-U-06 — event-handler attributes (onerror) are stripped entirely', async () => {
    const { req, res, next } = reqRes('<img src=x onerror=alert(1)>ok');
    await voice.sendMessage(req, res, next);
    expect(res.statusCode).toBe(201);
    const persisted = persistedBody();
    expect(persisted).toBe('ok');
    expect(persisted).not.toContain('onerror');
    expect(persisted).not.toContain('alert');
    expect(persisted).not.toContain('<');
  });

  test('XSS-U-07 — javascript: URIs are stripped; the link label survives', async () => {
    const { req, res, next } = reqRes('<a href="javascript:alert(1)">click me</a>');
    await voice.sendMessage(req, res, next);
    expect(res.statusCode).toBe(201);
    const persisted = persistedBody();
    expect(persisted).toContain('click me');
    expect(persisted).not.toContain('javascript:');
    expect(persisted).not.toContain('href');
    expect(persisted).not.toContain('<');
  });

  test('XSS-U-08 — data: URIs (including base64 payloads) are stripped', async () => {
    const payload = '<a href="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">d</a>';
    const { req, res, next } = reqRes(payload);
    await voice.sendMessage(req, res, next);
    expect(res.statusCode).toBe(201);
    const persisted = persistedBody();
    expect(persisted).toBe('d');
    expect(persisted).not.toContain('data:');
    expect(persisted).not.toContain('base64');
    expect(persisted).not.toContain('script');
  });

  test('XSS-U-09 — Unicode, emoji and accented text pass through unchanged', async () => {
    const text = 'مرحبا 🎉 😀 Ünïcode—plain';
    const { req, res, next } = reqRes(text);
    await voice.sendMessage(req, res, next);
    expect(res.statusCode).toBe(201);
    expect(persistedBody()).toBe(text);
  });

  test('XSS-U-10 — Arabic-RTL content with emoji survives while embedded tags are removed', async () => {
    const { req, res, next } = reqRes('سلام <b>عليكم</b> 🌟');
    await voice.sendMessage(req, res, next);
    expect(res.statusCode).toBe(201);
    const persisted = persistedBody();
    expect(persisted).toContain('سلام');
    expect(persisted).toContain('عليكم');
    expect(persisted).toContain('🌟');
    expect(persisted).not.toContain('<');
    expect(persisted).not.toContain('<b>');
  });

  test('XSS-U-11 — pure script body (no visible text) is rejected with 422 after sanitization', async () => {
    const { req, res, next } = reqRes('<script>alert(1)</script>');
    await voice.sendMessage(req, res, next);
    expect(res.statusCode).toBe(422);
    expect(res.body.success).toBe(false);
    expect(res.body.message).toMatch(/valid content/i);
    expect(prisma.voiceMessage.create).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  test('XSS-U-12 — pure-tag body with no text content is rejected with 422 after sanitization', async () => {
    const { req, res, next } = reqRes('<b></b><i></i>');
    await voice.sendMessage(req, res, next);
    expect(res.statusCode).toBe(422);
    expect(res.body.success).toBe(false);
    expect(res.body.message).toMatch(/valid content/i);
    expect(prisma.voiceMessage.create).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });
});
