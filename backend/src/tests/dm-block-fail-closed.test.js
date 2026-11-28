/**
 * DM Block-Check Fail-Closed Security Tests
 * ─────────────────────────────────────────────────────────────────────────────
 * Covers DM-BLK-001, DM-BLK-002, DM-BLK-003 remediation.
 *
 * Policy under test:
 *   checkBlock() throws on any DB error → caller returns 503, NOT 200/201/403.
 *   A confirmed block → 403 (send/start) or 404 (history/search).
 *   No block (null) → normal operation proceeds.
 *
 * All external dependencies are mocked; no live DB, Redis, or Socket.IO.
 */

'use strict';

// ── Mocks ─────────────────────────────────────────────────────────────────────
jest.mock('../utils/prisma');
jest.mock('../utils/redis', () => ({
  isRedisReady: jest.fn(() => false),
  getCache:     jest.fn().mockResolvedValue(null),
  setCache:     jest.fn().mockResolvedValue(undefined),
  deleteCache:  jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../utils/logger', () => ({
  info:  jest.fn(),
  warn:  jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));
jest.mock('../sockets', () => ({ getIo: jest.fn(() => null) }));
jest.mock('../utils/push',    () => ({ sendPush: jest.fn() }));
jest.mock('../utils/storage', () => ({
  STORAGE_TYPE:      'local',
  generateSignedUrl: jest.fn(),
  extractKeyFromUrl: jest.fn((url) => url ? `key/${url}` : null),
  isCloudStorage:    jest.fn(() => false),
}));
jest.mock('../middleware/auth.middleware', () => ({
  authenticate: jest.fn((req, _res, next) => {
    if (!req._mockUser) return _res.status(401).json({ success: false, message: 'Unauthorized' });
    req.user = req._mockUser;
    next();
  }),
  authorize:           (..._r) => (_q, _s, next) => next(),
  requireSchoolAccess: (_q, _s, next) => next(),
  optionalAuth:        (_q, _s, next) => next(),
}));

// ── Imports ───────────────────────────────────────────────────────────────────
const request = require('supertest');
const express = require('express');
const prisma  = require('../utils/prisma');
const { getIo } = require('../sockets');
const logger  = require('../utils/logger');

// ── Test app builder ──────────────────────────────────────────────────────────
function buildApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.headers['x-mock-user']) req._mockUser = JSON.parse(req.headers['x-mock-user']);
    next();
  });
  app.use('/api/v1/dm', require('../routes/dm.routes'));
  app.use((err, _req, res, _next) => {
    res.status(err.statusCode || err.status || 500).json({ success: false, message: err.message });
  });
  return app;
}

function userHdr(u) { return JSON.stringify(u); }

// ── Shared fixtures ───────────────────────────────────────────────────────────
const USER_A   = { id: 'blk-user-a', role: 'MEMBER', firstName: 'Alice', lastName: 'A', avatarUrl: null };
const USER_B   = { id: 'blk-user-b', role: 'MEMBER', firstName: 'Bob',   lastName: 'B', avatarUrl: null };
const USER_C   = { id: 'blk-user-c', role: 'MEMBER', firstName: 'Carol', lastName: 'C', avatarUrl: null };
const CONV_ID  = 'blk-conv-1';
const MSG_ID   = 'blk-msg-1';

const baseConv = {
  id: CONV_ID, userAId: USER_A.id, userBId: USER_B.id,
  unreadA: 0, unreadB: 0,
  lastMessage: null, lastMessageAt: null, lastSenderId: null,
};
const baseMsg = {
  id: MSG_ID, conversationId: CONV_ID,
  senderId: USER_A.id, receiverId: USER_B.id,
  body: 'hello', msgType: 'TEXT',
  mediaUrl: null, thumbnail: null,
  status: 'SENT', createdAt: new Date(), updatedAt: new Date(),
  reactions: [], replyTo: null, replyToId: null,
  sender: USER_A,
  mimeType: null, fileSize: null, fileName: null,
  duration: null, width: null, height: null,
  refEntityType: null, refEntityId: null, clientMsgId: null,
  deletedBySender: false, deletedByReceiver: false,
};
// A block record (minimal — checkBlock only selects id)
const BLOCK_RECORD = { id: 'block-123' };

// DB error types for fail-closed tests
const DB_ERRORS = [
  ['connection error',    new Error('DB connection lost')],
  ['query timeout',       Object.assign(new Error('Query timed out'),       { code: 'P1008' })],
  ['missing table P2021', Object.assign(new Error('Table does not exist'),  { code: 'P2021', meta: { table: 'user_blocks' } })],
  ['P1001 unreachable',   Object.assign(new Error('Server not reachable'),  { code: 'P1001' })],
  ['unexpected error',    new Error('Something unexpected happened')],
];

let app;

beforeEach(() => {
  jest.clearAllMocks();
  getIo.mockReturnValue(null);

  // Ensure friendRequest and guardianStudent mocks exist for areFriends()
  if (!prisma.friendRequest)              prisma.friendRequest              = { findFirst: jest.fn() };
  else if (!prisma.friendRequest.findFirst) prisma.friendRequest.findFirst  = jest.fn();
  else                                    prisma.friendRequest.findFirst.mockReset();

  if (!prisma.guardianStudent)                prisma.guardianStudent              = { findFirst: jest.fn() };
  else if (!prisma.guardianStudent.findFirst) prisma.guardianStudent.findFirst    = jest.fn();
  else                                        prisma.guardianStudent.findFirst.mockReset();

  // schoolMembership for areFriends()
  if (!prisma.schoolMembership)               prisma.schoolMembership             = { findFirst: jest.fn() };
  else if (!prisma.schoolMembership.findFirst) prisma.schoolMembership.findFirst  = jest.fn();
  else                                         prisma.schoolMembership.findFirst.mockReset();

  // Default areFriends() path: friends via friendRequest
  prisma.user.findUnique.mockResolvedValue({ role: 'MEMBER' });
  prisma.schoolMembership.findFirst.mockResolvedValue(null);
  prisma.guardianStudent.findFirst.mockResolvedValue(null);
  prisma.friendRequest.findFirst.mockResolvedValue({ id: 'fr-1', status: 'ACCEPTED' });
  // DM-BLK-005: getConversations now calls userBlock.findMany — default to empty (no blocks)
  if (!prisma.userBlock.findMany) prisma.userBlock.findMany = jest.fn();
  prisma.userBlock.findMany.mockResolvedValue([]);

  app = buildApp();
});

// ═══════════════════════════════════════════════════════════════════════════════
// SECTION 1 — getOrStartConversation (DM-BLK-001)
// ═══════════════════════════════════════════════════════════════════════════════
describe('DM-BLK-001: getOrStartConversation — block enforcement', () => {

  // ── Normal operation ────────────────────────────────────────────────────────

  test('1. No block → conversation returned (200)', async () => {
    prisma.user.findUnique.mockResolvedValue({ ...USER_B, role: 'MEMBER' });
    prisma.userBlock.findFirst.mockResolvedValue(null);           // no block
    prisma.dmConversation.upsert.mockResolvedValue(baseConv);

    const res = await request(app)
      .get(`/api/v1/dm/conversations/${USER_B.id}/with`)
      .set('x-mock-user', userHdr(USER_A));

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(prisma.userBlock.findFirst).toHaveBeenCalledTimes(1);
  });

  test('2. A blocks B → 403 (blocked)', async () => {
    prisma.user.findUnique.mockResolvedValue({ ...USER_B, role: 'MEMBER' });
    prisma.userBlock.findFirst.mockResolvedValue(BLOCK_RECORD);   // block exists

    const res = await request(app)
      .get(`/api/v1/dm/conversations/${USER_B.id}/with`)
      .set('x-mock-user', userHdr(USER_A));

    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/cannot message/i);
    // Conversation must NOT be created
    expect(prisma.dmConversation.upsert).not.toHaveBeenCalled();
  });

  test('3. B blocks A → 403 (reverse direction enforced)', async () => {
    prisma.user.findUnique.mockResolvedValue({ ...USER_B, role: 'MEMBER' });
    // B blocked A — checkBlock finds it regardless of direction
    prisma.userBlock.findFirst.mockResolvedValue({ id: 'block-reverse' });

    const res = await request(app)
      .get(`/api/v1/dm/conversations/${USER_B.id}/with`)
      .set('x-mock-user', userHdr(USER_A));

    expect(res.status).toBe(403);
    expect(prisma.dmConversation.upsert).not.toHaveBeenCalled();
  });

  // ── Fail-closed: DB errors must return 503, never create conversation ────────

  test.each(DB_ERRORS)(
    '4. Block lookup throws (%s) → 503, no conversation created',
    async (_label, dbError) => {
      prisma.user.findUnique.mockResolvedValue({ ...USER_B, role: 'MEMBER' });
      prisma.userBlock.findFirst.mockRejectedValue(dbError);

      const res = await request(app)
        .get(`/api/v1/dm/conversations/${USER_B.id}/with`)
        .set('x-mock-user', userHdr(USER_A));

      // Must be 503, not 200 (fail-open), not 403 (false block claim)
      expect(res.status).toBe(503);
      expect(res.body.success).toBe(false);
      expect(res.body.message).toBe('Service temporarily unavailable');

      // Core invariant: no conversation may be created after a failed block check
      expect(prisma.dmConversation.upsert).not.toHaveBeenCalled();

      // Error must be logged (not silently swallowed)
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('Block check failed'),
        expect.anything()
      );
    }
  );

  test('5. Response body does not expose internal DB error details', async () => {
    prisma.user.findUnique.mockResolvedValue({ ...USER_B, role: 'MEMBER' });
    prisma.userBlock.findFirst.mockRejectedValue(
      Object.assign(new Error('P2021: Table `user_blocks` does not exist'), { code: 'P2021' })
    );

    const res = await request(app)
      .get(`/api/v1/dm/conversations/${USER_B.id}/with`)
      .set('x-mock-user', userHdr(USER_A));

    expect(res.status).toBe(503);
    // Client response must not contain SQL/Prisma internals
    const body = JSON.stringify(res.body);
    expect(body).not.toMatch(/P2021/i);
    expect(body).not.toMatch(/user_blocks/i);
    expect(body).not.toMatch(/prisma/i);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// SECTION 2 — sendMessage (DM-BLK-002)
// ═══════════════════════════════════════════════════════════════════════════════
describe('DM-BLK-002: sendMessage — block enforcement', () => {

  // ── Normal operation ────────────────────────────────────────────────────────

  test('6. No block → message created (201)', async () => {
    prisma.dmConversation.findUnique.mockResolvedValue(baseConv);
    prisma.userBlock.findFirst.mockResolvedValue(null);           // no block
    prisma.directMessage.create.mockResolvedValue({
      ...baseMsg, createdAt: new Date()
    });
    prisma.directMessage.findFirst.mockResolvedValue(null);       // no idempotent duplicate
    prisma.dmConversation.update.mockResolvedValue({});

    const res = await request(app)
      .post(`/api/v1/dm/conversations/${CONV_ID}/messages`)
      .set('x-mock-user', userHdr(USER_A))
      .send({ body: 'Hello!' });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(prisma.directMessage.create).toHaveBeenCalledTimes(1);
  });

  test('7. A blocks B — A tries to send to B → 403', async () => {
    prisma.dmConversation.findUnique.mockResolvedValue(baseConv);
    prisma.userBlock.findFirst.mockResolvedValue(BLOCK_RECORD);

    const res = await request(app)
      .post(`/api/v1/dm/conversations/${CONV_ID}/messages`)
      .set('x-mock-user', userHdr(USER_A))
      .send({ body: 'Hello!' });

    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/cannot send/i);
    // No DB write, no socket emit
    expect(prisma.directMessage.create).not.toHaveBeenCalled();
  });

  test('8. B blocks A — A tries to send → 403 (reverse direction)', async () => {
    prisma.dmConversation.findUnique.mockResolvedValue(baseConv);
    prisma.userBlock.findFirst.mockResolvedValue({ id: 'rev-block' });

    const res = await request(app)
      .post(`/api/v1/dm/conversations/${CONV_ID}/messages`)
      .set('x-mock-user', userHdr(USER_A))
      .send({ body: 'Hello!' });

    expect(res.status).toBe(403);
    expect(prisma.directMessage.create).not.toHaveBeenCalled();
  });

  test('9. Both users block each other → 403, no message created', async () => {
    prisma.dmConversation.findUnique.mockResolvedValue(baseConv);
    // Bidirectional OR query — returns the first matching record
    prisma.userBlock.findFirst.mockResolvedValue({ id: 'mutual-block' });

    const res = await request(app)
      .post(`/api/v1/dm/conversations/${CONV_ID}/messages`)
      .set('x-mock-user', userHdr(USER_A))
      .send({ body: 'Still trying' });

    expect(res.status).toBe(403);
    expect(prisma.directMessage.create).not.toHaveBeenCalled();
  });

  // ── Fail-closed: DB errors → 503, no side effects ───────────────────────────

  test.each(DB_ERRORS)(
    '10. Block lookup throws (%s) → 503, no message created, no socket emit',
    async (_label, dbError) => {
      prisma.dmConversation.findUnique.mockResolvedValue(baseConv);
      prisma.userBlock.findFirst.mockRejectedValue(dbError);
      const mockIo = { to: jest.fn().mockReturnThis(), emit: jest.fn() };
      getIo.mockReturnValue(mockIo);

      const res = await request(app)
        .post(`/api/v1/dm/conversations/${CONV_ID}/messages`)
        .set('x-mock-user', userHdr(USER_A))
        .send({ body: 'Attack message' });

      expect(res.status).toBe(503);
      expect(res.body.message).toBe('Service temporarily unavailable');

      // Core invariants
      expect(prisma.directMessage.create).not.toHaveBeenCalled();
      expect(prisma.dmConversation.update).not.toHaveBeenCalled();
      expect(mockIo.emit).not.toHaveBeenCalled();

      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('Block check failed'),
        expect.anything()
      );
    }
  );

  test('11. 503 response body does not expose DB error internals', async () => {
    prisma.dmConversation.findUnique.mockResolvedValue(baseConv);
    prisma.userBlock.findFirst.mockRejectedValue(
      Object.assign(new Error('The table `user_blocks` does not exist in the current database.'), { code: 'P2021' })
    );

    const res = await request(app)
      .post(`/api/v1/dm/conversations/${CONV_ID}/messages`)
      .set('x-mock-user', userHdr(USER_A))
      .send({ body: 'test' });

    expect(res.status).toBe(503);
    const body = JSON.stringify(res.body);
    expect(body).not.toMatch(/P2021/i);
    expect(body).not.toMatch(/user_blocks/i);
    expect(body).not.toMatch(/prisma/i);
  });

  test('12. Failed block check: conversation snapshot NOT updated', async () => {
    prisma.dmConversation.findUnique.mockResolvedValue(baseConv);
    prisma.userBlock.findFirst.mockRejectedValue(new Error('DB timeout'));

    await request(app)
      .post(`/api/v1/dm/conversations/${CONV_ID}/messages`)
      .set('x-mock-user', userHdr(USER_A))
      .send({ body: 'test' });

    expect(prisma.dmConversation.update).not.toHaveBeenCalled();
  });

  test('13. Failed block check: dm:delivered not emitted', async () => {
    const mockIo = {
      to: jest.fn().mockReturnThis(),
      emit: jest.fn(),
      in: jest.fn().mockReturnThis(),
      fetchSockets: jest.fn().mockResolvedValue([{ id: 'sock1' }]),
    };
    getIo.mockReturnValue(mockIo);

    prisma.dmConversation.findUnique.mockResolvedValue(baseConv);
    prisma.userBlock.findFirst.mockRejectedValue(new Error('DB timeout'));

    await request(app)
      .post(`/api/v1/dm/conversations/${CONV_ID}/messages`)
      .set('x-mock-user', userHdr(USER_A))
      .send({ body: 'test' });

    // Neither dm:message nor dm:delivered should be emitted
    expect(mockIo.emit).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// SECTION 3 — getMessages (DM-BLK-003)
// ═══════════════════════════════════════════════════════════════════════════════
describe('DM-BLK-003: getMessages — block enforcement', () => {

  // ── Normal operation ────────────────────────────────────────────────────────

  test('14. No block → history returned (200)', async () => {
    prisma.dmConversation.findUnique.mockResolvedValue(baseConv);
    prisma.userBlock.findFirst.mockResolvedValue(null);           // no block
    prisma.directMessage.findMany.mockResolvedValue([baseMsg]);
    prisma.directMessage.updateMany.mockResolvedValue({ count: 0 });

    const res = await request(app)
      .get(`/api/v1/dm/conversations/${CONV_ID}/messages`)
      .set('x-mock-user', userHdr(USER_A));

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
  });

  test('15. Block exists → 404 (history denied, block status not revealed)', async () => {
    prisma.dmConversation.findUnique.mockResolvedValue(baseConv);
    prisma.userBlock.findFirst.mockResolvedValue(BLOCK_RECORD);

    const res = await request(app)
      .get(`/api/v1/dm/conversations/${CONV_ID}/messages`)
      .set('x-mock-user', userHdr(USER_A));

    // 404 (not 403) to avoid confirming block existence
    expect(res.status).toBe(404);
    expect(prisma.directMessage.findMany).not.toHaveBeenCalled();
  });

  test('16. Reverse block → 404 (bidirectional enforcement)', async () => {
    prisma.dmConversation.findUnique.mockResolvedValue(baseConv);
    prisma.userBlock.findFirst.mockResolvedValue({ id: 'rev-blk' });

    const res = await request(app)
      .get(`/api/v1/dm/conversations/${CONV_ID}/messages`)
      .set('x-mock-user', userHdr(USER_A));

    expect(res.status).toBe(404);
    expect(prisma.directMessage.findMany).not.toHaveBeenCalled();
  });

  // ── Fail-closed: DB errors → 503, no history returned ───────────────────────

  test.each(DB_ERRORS)(
    '17. Block lookup throws (%s) → 503, no history returned',
    async (_label, dbError) => {
      prisma.dmConversation.findUnique.mockResolvedValue(baseConv);
      prisma.userBlock.findFirst.mockRejectedValue(dbError);

      const res = await request(app)
        .get(`/api/v1/dm/conversations/${CONV_ID}/messages`)
        .set('x-mock-user', userHdr(USER_A));

      expect(res.status).toBe(503);
      expect(res.body.message).toBe('Service temporarily unavailable');

      // Core invariant: private messages must NOT be disclosed
      expect(prisma.directMessage.findMany).not.toHaveBeenCalled();

      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('Block check failed'),
        expect.anything()
      );
    }
  );

  test('18. 503 response does not expose DB internals', async () => {
    prisma.dmConversation.findUnique.mockResolvedValue(baseConv);
    prisma.userBlock.findFirst.mockRejectedValue(
      Object.assign(new Error('P2021: user_blocks missing'), { code: 'P2021' })
    );

    const res = await request(app)
      .get(`/api/v1/dm/conversations/${CONV_ID}/messages`)
      .set('x-mock-user', userHdr(USER_A));

    expect(res.status).toBe(503);
    const body = JSON.stringify(res.body);
    expect(body).not.toMatch(/P2021/i);
    expect(body).not.toMatch(/user_blocks/i);
    expect(body).not.toMatch(/prisma/i);
  });

  test('19. Non-participant still gets 404 (membership check unaffected)', async () => {
    // USER_C is not a member of this conversation
    const otherConv = { ...baseConv, userAId: USER_A.id, userBId: USER_B.id };
    prisma.dmConversation.findUnique.mockResolvedValue(otherConv);

    const res = await request(app)
      .get(`/api/v1/dm/conversations/${CONV_ID}/messages`)
      .set('x-mock-user', userHdr(USER_C));   // not in conversation

    expect(res.status).toBe(404);
    // userBlock should not even be queried — membership check fired first
    expect(prisma.userBlock.findFirst).not.toHaveBeenCalled();
    expect(prisma.directMessage.findMany).not.toHaveBeenCalled();
  });

  test('20. Delivery receipt NOT emitted after failed block check', async () => {
    const mockIo = { to: jest.fn().mockReturnThis(), emit: jest.fn() };
    getIo.mockReturnValue(mockIo);

    prisma.dmConversation.findUnique.mockResolvedValue(baseConv);
    prisma.userBlock.findFirst.mockRejectedValue(new Error('DB timeout'));

    await request(app)
      .get(`/api/v1/dm/conversations/${CONV_ID}/messages`)
      .set('x-mock-user', userHdr(USER_A));

    expect(mockIo.emit).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// SECTION 4 — searchMessages (DM-BLK-003 search path)
// ═══════════════════════════════════════════════════════════════════════════════
describe('DM-BLK-003 (search): searchMessages — block enforcement', () => {

  test('21. No block → search results returned', async () => {
    prisma.dmConversation.findUnique.mockResolvedValue(baseConv);
    prisma.userBlock.findFirst.mockResolvedValue(null);
    prisma.directMessage.findMany.mockResolvedValue([baseMsg]);

    const res = await request(app)
      .get(`/api/v1/dm/conversations/${CONV_ID}/search?q=hello`)
      .set('x-mock-user', userHdr(USER_A));

    expect(res.status).toBe(200);
    expect(prisma.directMessage.findMany).toHaveBeenCalledTimes(1);
  });

  test('22. Block exists → 404, no search results', async () => {
    prisma.dmConversation.findUnique.mockResolvedValue(baseConv);
    prisma.userBlock.findFirst.mockResolvedValue(BLOCK_RECORD);

    const res = await request(app)
      .get(`/api/v1/dm/conversations/${CONV_ID}/search?q=hello`)
      .set('x-mock-user', userHdr(USER_A));

    expect(res.status).toBe(404);
    expect(prisma.directMessage.findMany).not.toHaveBeenCalled();
  });

  test.each(DB_ERRORS)(
    '23. Block lookup throws (%s) → 503, no private content',
    async (_label, dbError) => {
      prisma.dmConversation.findUnique.mockResolvedValue(baseConv);
      prisma.userBlock.findFirst.mockRejectedValue(dbError);

      const res = await request(app)
        .get(`/api/v1/dm/conversations/${CONV_ID}/search?q=secret`)
        .set('x-mock-user', userHdr(USER_A));

      expect(res.status).toBe(503);
      expect(prisma.directMessage.findMany).not.toHaveBeenCalled();

      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('Block check failed'),
        expect.anything()
      );
    }
  );
});

// ═══════════════════════════════════════════════════════════════════════════════
// SECTION 5 — Regression: unaffected routes still work
// ═══════════════════════════════════════════════════════════════════════════════
describe('Regression: unaffected DM routes', () => {

  test('24. markRead succeeds for valid conversation member', async () => {
    prisma.dmConversation.findUnique.mockResolvedValue(baseConv);
    prisma.directMessage.updateMany.mockResolvedValue({ count: 2 });
    prisma.dmConversation.update.mockResolvedValue({});

    const res = await request(app)
      .patch(`/api/v1/dm/conversations/${CONV_ID}/read`)
      .set('x-mock-user', userHdr(USER_A));

    expect(res.status).toBe(200);
    expect(res.body.data.markedRead).toBe(2);
  });

  test('25. deleteMessage succeeds for sender', async () => {
    prisma.directMessage.findUnique.mockResolvedValue({
      ...baseMsg, senderId: USER_A.id
    });
    prisma.directMessage.update.mockResolvedValue(baseMsg);

    const res = await request(app)
      .delete(`/api/v1/dm/messages/${MSG_ID}`)
      .set('x-mock-user', userHdr(USER_A));

    expect(res.status).toBe(200);
  });

  test('26. editMessage rejected for non-sender', async () => {
    prisma.directMessage.findUnique.mockResolvedValue({
      ...baseMsg, senderId: USER_B.id  // USER_B is the sender, not USER_A
    });

    const res = await request(app)
      .patch(`/api/v1/dm/messages/${MSG_ID}`)
      .set('x-mock-user', userHdr(USER_A))
      .send({ body: 'edited' });

    expect(res.status).toBe(403);
  });

  test('27. getConversations returns filtered list (P2 fix — blocked conversations excluded)', async () => {
    prisma.dmConversation.findMany.mockResolvedValue([
      { ...baseConv, userA: USER_A, userB: USER_B }
    ]);
    prisma.directMessage.count.mockResolvedValue(0);
    prisma.dmConversation.findUnique.mockResolvedValue(baseConv);
    // P2 fix: getConversations now queries userBlock — mock no blocks
    prisma.userBlock.findMany.mockResolvedValue([]);

    const res = await request(app)
      .get('/api/v1/dm/conversations')
      .set('x-mock-user', userHdr(USER_A));

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
  });

  test('28. getUnreadCount is accessible (no block check required)', async () => {
    prisma.dmConversation.findMany.mockResolvedValue([
      { userAId: USER_A.id, unreadA: 3, unreadB: 0 }
    ]);

    const res = await request(app)
      .get('/api/v1/dm/unread-count')
      .set('x-mock-user', userHdr(USER_A));

    expect(res.status).toBe(200);
    expect(res.body.data.total).toBe(3);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// SECTION 6 — Bidirectional query shape verification
// ═══════════════════════════════════════════════════════════════════════════════
describe('Block query bidirectionality', () => {

  test('29. sendMessage: checkBlock uses both directions in OR clause', async () => {
    prisma.dmConversation.findUnique.mockResolvedValue(baseConv);
    prisma.userBlock.findFirst.mockResolvedValue(null);
    prisma.directMessage.create.mockResolvedValue({ ...baseMsg, createdAt: new Date() });
    prisma.directMessage.findFirst.mockResolvedValue(null);
    prisma.dmConversation.update.mockResolvedValue({});

    await request(app)
      .post(`/api/v1/dm/conversations/${CONV_ID}/messages`)
      .set('x-mock-user', userHdr(USER_A))
      .send({ body: 'test' });

    expect(prisma.userBlock.findFirst).toHaveBeenCalledTimes(1);
    const callArgs = prisma.userBlock.findFirst.mock.calls[0][0];
    const orConditions = callArgs.where.OR;
    expect(orConditions).toHaveLength(2);

    // Both directions must be present
    const directions = orConditions.map(c => `${c.blockerId}→${c.blockedId}`).sort();
    expect(directions).toContain(`${USER_A.id}→${USER_B.id}`);
    expect(directions).toContain(`${USER_B.id}→${USER_A.id}`);
  });

  test('30. getMessages: checkBlock uses both directions in OR clause', async () => {
    prisma.dmConversation.findUnique.mockResolvedValue(baseConv);
    prisma.userBlock.findFirst.mockResolvedValue(null);
    prisma.directMessage.findMany.mockResolvedValue([]);
    prisma.directMessage.updateMany.mockResolvedValue({ count: 0 });

    await request(app)
      .get(`/api/v1/dm/conversations/${CONV_ID}/messages`)
      .set('x-mock-user', userHdr(USER_A));

    expect(prisma.userBlock.findFirst).toHaveBeenCalledTimes(1);
    const callArgs = prisma.userBlock.findFirst.mock.calls[0][0];
    const orConditions = callArgs.where.OR;
    expect(orConditions).toHaveLength(2);

    const directions = orConditions.map(c => `${c.blockerId}→${c.blockedId}`).sort();
    expect(directions).toContain(`${USER_A.id}→${USER_B.id}`);
    expect(directions).toContain(`${USER_B.id}→${USER_A.id}`);
  });
});
