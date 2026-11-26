'use strict';
/**
 * Group Chat C1 + C2 Regression Tests
 *
 * C1: Verify no unconditional LIVE_CLASS_SHARE group-chat POST remains in
 *     web or mobile source (static source analysis).
 *
 * C2: Verify sendGroupMessage signs media URLs in the socket payload (Prisma
 *     mocked — no real DB / Redis / Socket.IO required).
 */
const fs      = require('fs');
const path    = require('path');
const request = require('supertest');
const express = require('express');

// ── Mock all external dependencies ───────────────────────────────────────────
jest.mock('../utils/prisma');
jest.mock('../utils/redis', () => ({
  isRedisReady: jest.fn(() => false),
  getRedis:     jest.fn(),
  getCache:     jest.fn().mockResolvedValue(null),
  setCache:     jest.fn().mockResolvedValue(true),
}));
jest.mock('../utils/logger', () => ({
  info:  jest.fn(),
  warn:  jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));
jest.mock('../sockets', () => ({ getIo: jest.fn() }));
jest.mock('../utils/push', () => ({ sendPushMulti: jest.fn() }));
jest.mock('../utils/contentFilter', () => ({
  filterMiddleware: () => (_req, _res, next) => next(),
}));

// Storage mock — use jest.fn() inside the factory (no outer-scope variable).
// After the mock is set up, we require the module to get the fn references.
jest.mock('../utils/storage', () => ({
  STORAGE_TYPE:      'r2',
  generateSignedUrl: jest.fn(),
  extractKeyFromUrl: jest.fn((url) => `key/${url}`),
  isCloudStorage:    jest.fn(() => true),
}));

jest.mock('../middleware/auth.middleware', () => ({
  authenticate: jest.fn((req, res, next) => {
    if (!req._mockUser) return res.status(401).json({ success: false, message: 'Unauthorized' });
    req.user = req._mockUser;
    next();
  }),
  authorize:           (..._r) => (_q, _s, next) => next(),
  requireSchoolAccess: (_q, _s, next) => next(),
  optionalAuth:        (_q, _s, next) => next(),
}));

// ── Acquire mock references after jest.mock() calls ──────────────────────────
const { getIo }   = require('../sockets');
const prisma      = require('../utils/prisma');
const storage     = require('../utils/storage');

// ── Helpers ───────────────────────────────────────────────────────────────────
function buildApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.headers['x-mock-user']) req._mockUser = JSON.parse(req.headers['x-mock-user']);
    next();
  });
  app.use('/api/v1/group-chat', require('../routes/groupChat.routes'));
  app.use((err, _req, res, _next) => {
    res.status(err.statusCode || 500).json({ success: false, message: err.message });
  });
  return app;
}

function userHeader(user) { return JSON.stringify(user); }

const MEMBER_USER = { id: 'user-member', role: 'STUDENT', schoolId: 'school-1' };
const CONV_ID     = 'conv-c1c2-test';

// ── Standard Prisma scaffolding for sendGroupMessage ─────────────────────────
function setupSendMessageMocks({ mediaUrl = null, msgType = 'IMAGE' } = {}) {
  prisma.groupMember.findUnique.mockResolvedValue({
    id: 'gm-1', conversationId: CONV_ID, userId: MEMBER_USER.id,
    role: 'MEMBER', leftAt: null,
  });
  prisma.groupConversation.findUnique.mockResolvedValue({
    onlyAdminsCanSendMessages: false,
    onlyAdminsCanSendMedia:    false,
  });
  const created = {
    id: 'msg-1', conversationId: CONV_ID, senderId: MEMBER_USER.id,
    type: msgType, body: null, mediaUrl,
    mimeType: null, fileSize: null, fileName: null, duration: null,
    replyToId: null, refEntityType: null, refEntityId: null,
    createdAt: new Date(), updatedAt: new Date(),
    sender: { id: MEMBER_USER.id, firstName: 'Test', lastName: 'User', avatarUrl: null },
    replyTo: null,
  };
  prisma.groupMessage.create.mockResolvedValue(created);
  prisma.groupMessage.count.mockResolvedValue(1);
  prisma.groupConversation.update.mockResolvedValue({});
  prisma.groupMember.updateMany.mockResolvedValue({});
  prisma.groupMember.findMany.mockResolvedValue([]);
  return created;
}

let app;

beforeEach(() => {
  jest.clearAllMocks();
  if (prisma.groupMember?.findUnique?.mockReset)       prisma.groupMember.findUnique.mockReset();
  if (prisma.groupConversation?.findUnique?.mockReset) prisma.groupConversation.findUnique.mockReset();
  if (prisma.groupMessage?.create?.mockReset)          prisma.groupMessage.create.mockReset();
  if (prisma.groupMessage?.count?.mockReset)           prisma.groupMessage.count.mockReset();
  if (prisma.groupConversation?.update?.mockReset)     prisma.groupConversation.update.mockReset();
  if (prisma.groupMember?.updateMany?.mockReset)       prisma.groupMember.updateMany.mockReset();
  if (prisma.groupMember?.findMany?.mockReset)         prisma.groupMember.findMany.mockReset();

  // Reset STORAGE_TYPE to 'r2' for each test (C2 tests need r2)
  storage.STORAGE_TYPE = 'r2';
  storage.generateSignedUrl.mockReset();
  storage.extractKeyFromUrl.mockReset();
  storage.extractKeyFromUrl.mockImplementation((url) => `key/${url}`);

  // Default io mock with a captured emit spy
  const emitSpy = jest.fn();
  const toSpy   = jest.fn(() => ({ emit: emitSpy }));
  getIo.mockReturnValue({ to: toSpy });

  app = buildApp();
});

// ─────────────────────────────────────────────────────────────────────────────
// C1 — Static source checks
// ─────────────────────────────────────────────────────────────────────────────
describe('C1: No unconditional LIVE_CLASS_SHARE group-chat POST in source', () => {
  /**
   * Returns true if the file contains both a group-chat messages POST and a
   * LIVE_CLASS_SHARE type assignment — the combination that caused HTTP 400s.
   * After the C1 fix the api.post(...group-chat.../messages) call is gone;
   * only a toast remains, so the two patterns no longer appear together.
   */
  function sourceContainsUnguardedGroupChatLiveClassShare(filePath) {
    if (!fs.existsSync(filePath)) return false;
    const src = fs.readFileSync(filePath, 'utf8');
    const hasGroupChatPost      = /api\.post\([^)]*group-chat[^)]*messages/.test(src);
    const hasLiveClassShareType = /type\s*:\s*['"]LIVE_CLASS_SHARE['"]/.test(src);
    return hasGroupChatPost && hasLiveClassShareType;
  }

  test('web LiveClassShareSheet.tsx: no unconditional LIVE_CLASS_SHARE group-chat POST', () => {
    const filePath = path.resolve(
      __dirname,
      '../../../frontend/src/components/live-class/LiveClassShareSheet.tsx'
    );
    expect(fs.existsSync(filePath)).toBe(true);
    expect(sourceContainsUnguardedGroupChatLiveClassShare(filePath)).toBe(false);
  });

  test('mobile explore.tsx: no unconditional LIVE_CLASS_SHARE group-chat POST', () => {
    const filePath = path.resolve(
      __dirname,
      '../../../mobile/app/(tabs)/explore.tsx'
    );
    expect(fs.existsSync(filePath)).toBe(true);
    expect(sourceContainsUnguardedGroupChatLiveClassShare(filePath)).toBe(false);
  });

  test('mobile LiveClassShareModal.tsx: no unconditional LIVE_CLASS_SHARE group-chat POST', () => {
    const filePath = path.resolve(
      __dirname,
      '../../../mobile/src/components/live-class/LiveClassShareModal.tsx'
    );
    expect(fs.existsSync(filePath)).toBe(true);
    expect(sourceContainsUnguardedGroupChatLiveClassShare(filePath)).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// C2 — Socket payload URL signing
// ─────────────────────────────────────────────────────────────────────────────
describe('C2: group:message socket payload has signed mediaUrl (not raw)', () => {
  const RAW_URL    = 'https://r2.example.com/media/photo.jpg';
  const SIGNED_URL = 'https://r2.example.com/media/photo.jpg?X-Signature=abc123&Expires=9999';

  async function sendMessage(type, extraBody = {}) {
    return request(app)
      .post(`/api/v1/group-chat/conversations/${CONV_ID}/messages`)
      .set('x-mock-user', userHeader(MEMBER_USER))
      .send({ type, mediaUrl: RAW_URL, ...extraBody });
  }

  function captureSocketEmit() {
    const emitSpy = jest.fn();
    const toSpy   = jest.fn(() => ({ emit: emitSpy }));
    getIo.mockReturnValue({ to: toSpy });
    return { emitSpy };
  }

  test('IMAGE — socket payload mediaUrl is signed, not raw', async () => {
    setupSendMessageMocks({ mediaUrl: RAW_URL, msgType: 'IMAGE' });
    storage.generateSignedUrl.mockResolvedValue(SIGNED_URL);
    const { emitSpy } = captureSocketEmit();

    const res = await sendMessage('IMAGE');
    expect(res.status).toBe(201);

    expect(emitSpy).toHaveBeenCalledTimes(1);
    const payload = emitSpy.mock.calls[0][1];
    expect(payload.mediaUrl).toBe(SIGNED_URL);
    expect(payload.mediaUrl).not.toBe(RAW_URL);
  });

  test('VIDEO — socket payload mediaUrl is signed, not raw', async () => {
    setupSendMessageMocks({ mediaUrl: RAW_URL, msgType: 'VIDEO' });
    storage.generateSignedUrl.mockResolvedValue(SIGNED_URL);
    const { emitSpy } = captureSocketEmit();

    const res = await sendMessage('VIDEO');
    expect(res.status).toBe(201);

    const payload = emitSpy.mock.calls[0][1];
    expect(payload.mediaUrl).toBe(SIGNED_URL);
    expect(payload.mediaUrl).not.toBe(RAW_URL);
  });

  test('AUDIO — socket payload mediaUrl is signed, not raw', async () => {
    setupSendMessageMocks({ mediaUrl: RAW_URL, msgType: 'AUDIO' });
    storage.generateSignedUrl.mockResolvedValue(SIGNED_URL);
    const { emitSpy } = captureSocketEmit();

    const res = await sendMessage('AUDIO');
    expect(res.status).toBe(201);

    const payload = emitSpy.mock.calls[0][1];
    expect(payload.mediaUrl).toBe(SIGNED_URL);
    expect(payload.mediaUrl).not.toBe(RAW_URL);
  });

  test('FILE — socket payload mediaUrl is signed, not raw', async () => {
    setupSendMessageMocks({ mediaUrl: RAW_URL, msgType: 'FILE' });
    storage.generateSignedUrl.mockResolvedValue(SIGNED_URL);
    const { emitSpy } = captureSocketEmit();

    const res = await sendMessage('FILE');
    expect(res.status).toBe(201);

    const payload = emitSpy.mock.calls[0][1];
    expect(payload.mediaUrl).toBe(SIGNED_URL);
    expect(payload.mediaUrl).not.toBe(RAW_URL);
  });

  test('DOCUMENT — socket payload mediaUrl is signed, not raw', async () => {
    setupSendMessageMocks({ mediaUrl: RAW_URL, msgType: 'DOCUMENT' });
    storage.generateSignedUrl.mockResolvedValue(SIGNED_URL);
    const { emitSpy } = captureSocketEmit();

    const res = await sendMessage('DOCUMENT');
    expect(res.status).toBe(201);

    const payload = emitSpy.mock.calls[0][1];
    expect(payload.mediaUrl).toBe(SIGNED_URL);
    expect(payload.mediaUrl).not.toBe(RAW_URL);
  });

  test('signing failure → socket payload mediaUrl is null, NOT the raw URL (fail-closed)', async () => {
    setupSendMessageMocks({ mediaUrl: RAW_URL, msgType: 'IMAGE' });
    storage.generateSignedUrl.mockRejectedValue(new Error('R2 signing error'));
    const { emitSpy } = captureSocketEmit();

    const res = await sendMessage('IMAGE');
    expect(res.status).toBe(201);

    const payload = emitSpy.mock.calls[0][1];
    // Fail-closed: must be null, never the raw unsigned URL
    expect(payload.mediaUrl).toBeNull();
    expect(payload.mediaUrl).not.toBe(RAW_URL);
  });

  test('TEXT message (no mediaUrl) — socket payload is unaffected, signing not triggered', async () => {
    prisma.groupMember.findUnique.mockResolvedValue({
      id: 'gm-1', conversationId: CONV_ID, userId: MEMBER_USER.id,
      role: 'MEMBER', leftAt: null,
    });
    prisma.groupConversation.findUnique.mockResolvedValue({
      onlyAdminsCanSendMessages: false,
      onlyAdminsCanSendMedia:    false,
    });
    prisma.groupMessage.create.mockResolvedValue({
      id: 'msg-text', conversationId: CONV_ID, senderId: MEMBER_USER.id,
      type: 'TEXT', body: 'hello', mediaUrl: null,
      mimeType: null, fileSize: null, fileName: null, duration: null,
      replyToId: null, refEntityType: null, refEntityId: null,
      createdAt: new Date(), updatedAt: new Date(),
      sender: { id: MEMBER_USER.id, firstName: 'Test', lastName: 'User', avatarUrl: null },
      replyTo: null,
    });
    prisma.groupMessage.count.mockResolvedValue(1);
    prisma.groupConversation.update.mockResolvedValue({});
    prisma.groupMember.updateMany.mockResolvedValue({});
    prisma.groupMember.findMany.mockResolvedValue([]);

    const { emitSpy } = captureSocketEmit();

    const res = await request(app)
      .post(`/api/v1/group-chat/conversations/${CONV_ID}/messages`)
      .set('x-mock-user', userHeader(MEMBER_USER))
      .send({ type: 'TEXT', body: 'hello' });

    expect(res.status).toBe(201);

    // generateSignedUrl must NOT have been called — TEXT has no mediaUrl
    expect(storage.generateSignedUrl).not.toHaveBeenCalled();

    const payload = emitSpy.mock.calls[0][1];
    expect(payload.mediaUrl).toBeNull();
    expect(payload.type).toBe('TEXT');
    expect(payload.body).toBe('hello');
  });
});
