'use strict';
/**
 * Group Chat P1 Security Regression Tests
 * Covers fixes: B-01, B-02, B-03, B-04, B-05, B-06, B-07, B-08, D-07, F-03, S-07, UC-01
 * All external deps mocked. No real DB/Redis/Socket.IO needed.
 */
const request = require('supertest');
const express = require('express');

// ── Mock all external dependencies ───────────────────────────────────────────
jest.mock('../utils/prisma');
jest.mock('../utils/redis', () => ({
  isRedisReady: jest.fn(() => false),
  getRedis: jest.fn(),
  getCache: jest.fn().mockResolvedValue(null),
  setCache: jest.fn().mockResolvedValue(true),
}));
jest.mock('../utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));
jest.mock('../sockets', () => ({ getIo: jest.fn(() => null) }));
jest.mock('../utils/push', () => ({ sendPushMulti: jest.fn() }));
jest.mock('../utils/contentFilter', () => ({
  filterMiddleware: () => (_req, _res, next) => next(),
}));
jest.mock('../utils/storage', () => ({
  STORAGE_TYPE: 'local',
  generateSignedUrl: jest.fn().mockResolvedValue('/signed-url'),
  extractKeyFromUrl: jest.fn((url) => url),
  isCloudStorage: jest.fn(() => false),
}));

// Provide a consistent authenticate mock — tests set req._mockUser via header
jest.mock('../middleware/auth.middleware', () => ({
  authenticate: jest.fn((req, res, next) => {
    if (!req._mockUser) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }
    req.user = req._mockUser;
    next();
  }),
  authorize: (..._r) => (_q, _s, next) => next(),
  requireSchoolAccess: (_q, _s, next) => next(),
  optionalAuth: (_q, _s, next) => next(),
}));

const prisma = require('../utils/prisma');

// ── App builder ───────────────────────────────────────────────────────────────
function buildApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.headers['x-mock-user']) {
      req._mockUser = JSON.parse(req.headers['x-mock-user']);
    }
    next();
  });
  app.use('/api/v1/group-chat', require('../routes/groupChat.routes'));
  app.use((err, _req, res, _next) => {
    res.status(err.statusCode || 500).json({ success: false, message: err.message });
  });
  return app;
}

function userHeader(user) {
  return JSON.stringify(user);
}

const OWNER_USER  = { id: 'user-owner',  role: 'TEACHER', schoolId: 'school-1' };
const ADMIN_USER  = { id: 'user-admin',  role: 'TEACHER', schoolId: 'school-1' };
const MEMBER_USER = { id: 'user-member', role: 'STUDENT', schoolId: 'school-1' };
const CONV_ID     = 'conv-aaa';
const MSG_ID_A    = '11111111-aaaa-4aaa-aaaa-aaaaaaaaaaaa'; // valid UUID, belongs to CONV_ID
const MSG_ID_B    = '22222222-bbbb-4bbb-bbbb-bbbbbbbbbbbb'; // valid UUID, different conversation

let app;
beforeEach(() => {
  // resetAllMocks clears Once queues (clearAllMocks does not) — prevents stale
  // mockResolvedValueOnce values from one test bleeding into the next.
  // We reset only the prisma mock (which uses Once queues heavily) and clear
  // the rest, to avoid resetting rate-limiter Redis mocks that would cause hangs.
  jest.clearAllMocks();
  // Manually reset prisma model mocks to clear stale Once queues
  if (prisma.groupMember?.findUnique?.mockReset) prisma.groupMember.findUnique.mockReset();
  if (prisma.groupMember?.findUnique?.mockReset) prisma.groupMember.findUnique.mockReset();
  if (prisma.groupConversation?.findUnique?.mockReset) prisma.groupConversation.findUnique.mockReset();
  if (prisma.groupMessage?.findUnique?.mockReset) prisma.groupMessage.findUnique.mockReset();
  if (prisma.groupMessage?.findMany?.mockReset) prisma.groupMessage.findMany.mockReset();
  if (prisma.groupMessage?.count?.mockReset) prisma.groupMessage.count.mockReset();
  if (prisma.groupMember?.update?.mockReset) prisma.groupMember.update.mockReset();
  if (prisma.groupMember?.create?.mockReset) prisma.groupMember.create.mockReset();
  if (prisma.groupMember?.count?.mockReset) prisma.groupMember.count.mockReset();
  if (prisma.groupConversation?.update?.mockReset) prisma.groupConversation.update.mockReset();
  if (prisma.groupMessageRead?.upsert?.mockReset) prisma.groupMessageRead.upsert.mockReset();
  if (prisma.groupMessage?.create?.mockReset) prisma.groupMessage.create.mockReset();
  if (prisma.schoolMembership?.findFirst?.mockReset) prisma.schoolMembership.findFirst.mockReset();
  if (prisma.$transaction?.mockReset) prisma.$transaction.mockReset();
  app = buildApp();
});

// ─────────────────────────────────────────────────────────────────────────────
// B-04: ADMIN addGroupMember with role OWNER → sanitised to MEMBER
// The route validator isIn(['ADMIN','MEMBER']) rejects OWNER with 400 (project
// uses validate middleware that returns 400, not 422).
// ─────────────────────────────────────────────────────────────────────────────
describe('B-04: OWNER role injection via addGroupMember', () => {
  test('route validator rejects role OWNER with 400', async () => {
    const res = await request(app)
      .post(`/api/v1/group-chat/conversations/${CONV_ID}/members`)
      .set('x-mock-user', userHeader(ADMIN_USER))
      .send({ userId: 'user-new', role: 'OWNER' });

    // Validator returns 400 for invalid enum value
    expect(res.status).toBe(400);
    expect(prisma.groupMember.create).not.toHaveBeenCalled();
  });

  test('controller sanitises unlisted role to MEMBER (no role in body)', async () => {
    // Sending no role at all — controller defaults to MEMBER
    prisma.groupMember.findUnique
      .mockResolvedValueOnce({ id: 'gm-admin', conversationId: CONV_ID, userId: ADMIN_USER.id, role: 'ADMIN', leftAt: null })
      .mockResolvedValueOnce(null); // new member
    prisma.groupConversation.findUnique.mockResolvedValue({ maxMembers: 100, _count: { members: 5 } });
    prisma.groupMember.create.mockResolvedValue({ id: 'gm-new' });
    prisma.groupMember.count.mockResolvedValue(6);
    prisma.groupConversation.update.mockResolvedValue({});

    const res = await request(app)
      .post(`/api/v1/group-chat/conversations/${CONV_ID}/members`)
      .set('x-mock-user', userHeader(ADMIN_USER))
      .send({ userId: 'user-new' }); // no role → MEMBER

    expect(res.status).toBe(200);
    const createCall = prisma.groupMember.create.mock.calls[0]?.[0]?.data;
    expect(createCall?.role).toBe('MEMBER');
    expect(createCall?.role).not.toBe('OWNER');
  });

  test('ADMIN can add with explicit ADMIN role', async () => {
    prisma.groupMember.findUnique
      .mockResolvedValueOnce({ id: 'gm-admin', conversationId: CONV_ID, userId: ADMIN_USER.id, role: 'ADMIN', leftAt: null })
      .mockResolvedValueOnce(null);
    prisma.groupConversation.findUnique.mockResolvedValue({ maxMembers: 100, _count: { members: 5 } });
    prisma.groupMember.create.mockResolvedValue({ id: 'gm-new' });
    prisma.groupMember.count.mockResolvedValue(6);
    prisma.groupConversation.update.mockResolvedValue({});

    const res = await request(app)
      .post(`/api/v1/group-chat/conversations/${CONV_ID}/members`)
      .set('x-mock-user', userHeader(ADMIN_USER))
      .send({ userId: 'user-new', role: 'ADMIN' });

    expect(res.status).toBe(200);
    const createCall = prisma.groupMember.create.mock.calls[0]?.[0]?.data;
    expect(createCall?.role).toBe('ADMIN');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// B-03: Regular member POST /messages with type SYSTEM → rejected
// Validator removes SYSTEM from isIn list; validate middleware returns 400.
// ─────────────────────────────────────────────────────────────────────────────
describe('B-03: SYSTEM message injection', () => {
  test('type SYSTEM from client returns 400 (validator) or 403 (controller)', async () => {
    prisma.groupMember.findUnique.mockResolvedValue({
      id: 'gm-1', conversationId: CONV_ID, userId: MEMBER_USER.id,
      role: 'MEMBER', leftAt: null
    });

    const res = await request(app)
      .post(`/api/v1/group-chat/conversations/${CONV_ID}/messages`)
      .set('x-mock-user', userHeader(MEMBER_USER))
      .send({ type: 'SYSTEM', body: 'injected system message' });

    // Validator (400) or controller guard (403) — both are correct rejections
    expect([400, 403]).toContain(res.status);
    expect(prisma.groupMessage.create).not.toHaveBeenCalled();
  });

  test('type SYSTEM from admin client also rejected', async () => {
    prisma.groupMember.findUnique.mockResolvedValue({
      id: 'gm-admin', conversationId: CONV_ID, userId: ADMIN_USER.id,
      role: 'ADMIN', leftAt: null
    });

    const res = await request(app)
      .post(`/api/v1/group-chat/conversations/${CONV_ID}/messages`)
      .set('x-mock-user', userHeader(ADMIN_USER))
      .send({ type: 'SYSTEM', body: 'injected system message' });

    expect([400, 403]).toContain(res.status);
    expect(prisma.groupMessage.create).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// D-07: LIVE_CLASS_SHARE type in POST /messages → 400 (removed from validator)
// ─────────────────────────────────────────────────────────────────────────────
describe('D-07: LIVE_CLASS_SHARE removed from validator', () => {
  test('type LIVE_CLASS_SHARE returns 400 (validator rejects unknown enum)', async () => {
    prisma.groupMember.findUnique.mockResolvedValue({
      id: 'gm-1', conversationId: CONV_ID, userId: MEMBER_USER.id,
      role: 'MEMBER', leftAt: null
    });

    const res = await request(app)
      .post(`/api/v1/group-chat/conversations/${CONV_ID}/messages`)
      .set('x-mock-user', userHeader(MEMBER_USER))
      .send({ type: 'LIVE_CLASS_SHARE', body: 'sharing a live class' });

    expect(res.status).toBe(400);
    expect(prisma.groupMessage.create).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// B-01: markMessagesAsRead with cross-group messageIds → no record for other group
// ─────────────────────────────────────────────────────────────────────────────
describe('B-01: Cross-conversation read receipt injection', () => {
  test('cross-group messageId is filtered out — only valid ID is upserted', async () => {
    prisma.groupMember.findUnique.mockResolvedValue({
      id: 'gm-1', conversationId: CONV_ID, userId: MEMBER_USER.id,
      role: 'MEMBER', leftAt: null, lastReadAt: null
    });
    // Only MSG_ID_A belongs to CONV_ID — MSG_ID_B does not
    prisma.groupMessage.findMany.mockResolvedValue([{ id: MSG_ID_A }]);
    prisma.groupMessageRead.upsert.mockResolvedValue({ id: 'read-1' });
    prisma.groupMessage.count.mockResolvedValue(0);
    prisma.groupMember.update.mockResolvedValue({});

    const res = await request(app)
      .post(`/api/v1/group-chat/conversations/${CONV_ID}/read`)
      .set('x-mock-user', userHeader(MEMBER_USER))
      .send({ messageIds: [MSG_ID_A, MSG_ID_B] });

    expect(res.status).toBe(200);
    // upsert called only for the valid message (MSG_ID_A)
    expect(prisma.groupMessageRead.upsert).toHaveBeenCalledTimes(1);
    expect(prisma.groupMessageRead.upsert.mock.calls[0][0].where.messageId_userId.messageId)
      .toBe(MSG_ID_A);
  });

  test('all cross-group IDs results in zero upserts (empty validIds)', async () => {
    prisma.groupMember.findUnique.mockResolvedValue({
      id: 'gm-1', conversationId: CONV_ID, userId: MEMBER_USER.id,
      role: 'MEMBER', leftAt: null, lastReadAt: null
    });
    prisma.groupMessage.findMany.mockResolvedValue([]); // nothing valid in this conv
    prisma.groupMessage.count.mockResolvedValue(0);
    prisma.groupMember.update.mockResolvedValue({});

    const res = await request(app)
      .post(`/api/v1/group-chat/conversations/${CONV_ID}/read`)
      .set('x-mock-user', userHeader(MEMBER_USER))
      .send({ messageIds: [MSG_ID_B] });

    expect(res.status).toBe(200);
    expect(prisma.groupMessageRead.upsert).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// B-06: sendGroupMessage with cross-group replyToId → 400
// ─────────────────────────────────────────────────────────────────────────────
describe('B-06: Cross-conversation reply leakage', () => {
  test('replyToId from different conversation returns 400', async () => {
    // findUnique called twice: once for groupMember, once for replyTo message
    prisma.groupMember.findUnique.mockResolvedValue({
      id: 'gm-1', conversationId: CONV_ID, userId: MEMBER_USER.id,
      role: 'MEMBER', leftAt: null
    });
    prisma.groupConversation.findUnique.mockResolvedValue({
      onlyAdminsCanSendMessages: false, onlyAdminsCanSendMedia: false
    });
    // The reply message belongs to a different conversation
    prisma.groupMessage.findUnique.mockResolvedValue({
      id: MSG_ID_B, conversationId: 'other-conv', deletedAt: null
    });

    const res = await request(app)
      .post(`/api/v1/group-chat/conversations/${CONV_ID}/messages`)
      .set('x-mock-user', userHeader(MEMBER_USER))
      .send({ body: 'hello', replyToId: MSG_ID_B });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(prisma.groupMessage.create).not.toHaveBeenCalled();
  });

  test('replyToId pointing to deleted message returns 400', async () => {
    prisma.groupMember.findUnique.mockResolvedValue({
      id: 'gm-1', conversationId: CONV_ID, userId: MEMBER_USER.id,
      role: 'MEMBER', leftAt: null
    });
    prisma.groupConversation.findUnique.mockResolvedValue({
      onlyAdminsCanSendMessages: false, onlyAdminsCanSendMedia: false
    });
    prisma.groupMessage.findUnique.mockResolvedValue({
      id: MSG_ID_A, conversationId: CONV_ID, deletedAt: new Date()
    });

    const res = await request(app)
      .post(`/api/v1/group-chat/conversations/${CONV_ID}/messages`)
      .set('x-mock-user', userHeader(MEMBER_USER))
      .send({ body: 'hello', replyToId: MSG_ID_A });

    expect(res.status).toBe(400);
    expect(prisma.groupMessage.create).not.toHaveBeenCalled();
  });

  test('valid same-conversation replyToId proceeds normally', async () => {
    prisma.groupMember.findUnique.mockResolvedValue({
      id: 'gm-1', conversationId: CONV_ID, userId: MEMBER_USER.id,
      role: 'MEMBER', leftAt: null
    });
    prisma.groupConversation.findUnique.mockResolvedValue({
      onlyAdminsCanSendMessages: false, onlyAdminsCanSendMedia: false
    });
    // Valid reply message in same conversation
    prisma.groupMessage.findUnique.mockResolvedValue({
      id: MSG_ID_A, conversationId: CONV_ID, deletedAt: null
    });
    prisma.groupMessage.create.mockResolvedValue({
      id: 'msg-new', conversationId: CONV_ID, type: 'TEXT', body: 'hello',
      mediaUrl: null, refEntityId: null,
      sender: { id: MEMBER_USER.id, firstName: 'Test', lastName: 'User', avatarUrl: null },
      replyTo: null, senderId: MEMBER_USER.id
    });
    prisma.groupMessage.count.mockResolvedValue(1);
    prisma.groupConversation.update.mockResolvedValue({});
    prisma.groupMember.updateMany.mockResolvedValue({});
    prisma.groupMember.findMany.mockResolvedValue([]);

    const res = await request(app)
      .post(`/api/v1/group-chat/conversations/${CONV_ID}/messages`)
      .set('x-mock-user', userHeader(MEMBER_USER))
      .send({ body: 'hello', replyToId: MSG_ID_A });

    expect(res.status).toBe(201);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// F-03: Create SCHOOL_ONLY without school membership → 403
//        Create PUBLIC without school membership → 201 (no regression)
// ─────────────────────────────────────────────────────────────────────────────
describe('F-03: SCHOOL_ONLY/CLASS_ONLY membership validation', () => {
  const NON_SCHOOL_USER = { id: 'user-social', role: 'STUDENT', schoolId: null };

  test('SCHOOL_ONLY without membership returns 403', async () => {
    prisma.schoolMembership.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .post('/api/v1/group-chat/conversations')
      .set('x-mock-user', userHeader(NON_SCHOOL_USER))
      .send({ name: 'School Group', privacy: 'SCHOOL_ONLY', schoolId: 'school-1' });

    expect(res.status).toBe(403);
    expect(prisma.groupConversation.create).not.toHaveBeenCalled();
  });

  test('SCHOOL_ONLY without schoolId returns 400', async () => {
    const res = await request(app)
      .post('/api/v1/group-chat/conversations')
      .set('x-mock-user', userHeader(NON_SCHOOL_USER))
      .send({ name: 'School Group', privacy: 'SCHOOL_ONLY' });

    expect(res.status).toBe(400);
  });

  test('CLASS_ONLY without membership returns 403', async () => {
    prisma.schoolMembership.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .post('/api/v1/group-chat/conversations')
      .set('x-mock-user', userHeader(NON_SCHOOL_USER))
      .send({ name: 'Class Group', privacy: 'CLASS_ONLY', schoolId: 'school-1', classId: 'class-1' });

    expect(res.status).toBe(403);
  });

  test('PUBLIC group creation succeeds without school membership', async () => {
    prisma.$transaction.mockImplementation(async (fn) => fn({
      groupConversation: { create: jest.fn().mockResolvedValue({ id: 'conv-new' }) },
      groupMember: { create: jest.fn().mockResolvedValue({}) },
    }));
    prisma.groupConversation.findUnique.mockResolvedValue({
      id: 'conv-new', name: 'Public Group', privacy: 'PUBLIC',
      members: [{ userId: NON_SCHOOL_USER.id, user: { id: NON_SCHOOL_USER.id, firstName: 'A', lastName: 'B', avatarUrl: null } }]
    });

    const res = await request(app)
      .post('/api/v1/group-chat/conversations')
      .set('x-mock-user', userHeader(NON_SCHOOL_USER))
      .send({ name: 'Public Group', privacy: 'PUBLIC' });

    expect(res.status).toBe(201);
    // schoolMembership was never queried for PUBLIC
    expect(prisma.schoolMembership.findFirst).not.toHaveBeenCalled();
  });

  test('PRIVATE group creation succeeds without school membership', async () => {
    prisma.$transaction.mockImplementation(async (fn) => fn({
      groupConversation: { create: jest.fn().mockResolvedValue({ id: 'conv-new2' }) },
      groupMember: { create: jest.fn().mockResolvedValue({}) },
    }));
    prisma.groupConversation.findUnique.mockResolvedValue({
      id: 'conv-new2', name: 'Private Group', privacy: 'PRIVATE', members: []
    });

    const res = await request(app)
      .post('/api/v1/group-chat/conversations')
      .set('x-mock-user', userHeader(NON_SCHOOL_USER))
      .send({ name: 'Private Group', privacy: 'PRIVATE' });

    expect(res.status).toBe(201);
    expect(prisma.schoolMembership.findFirst).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// B-07: getGroupConversation — deleted messages absent from messages array
// ─────────────────────────────────────────────────────────────────────────────
describe('B-07: Deleted messages absent from conversation detail', () => {
  test('getGroupConversation messages include has deletedAt: null filter', async () => {
    prisma.groupConversation.findUnique.mockResolvedValue({
      id: CONV_ID, name: 'Test', privacy: 'PRIVATE', deletedAt: null,
      members: [{ userId: MEMBER_USER.id, user: { id: MEMBER_USER.id, firstName: 'A', lastName: 'B', avatarUrl: null }, leftAt: null }],
      messages: [
        { id: MSG_ID_A, type: 'TEXT', body: 'hello', deletedAt: null, mediaUrl: null,
          sender: { id: 'u1', firstName: 'A', lastName: 'B', avatarUrl: null }, replyTo: null }
      ]
    });

    const res = await request(app)
      .get(`/api/v1/group-chat/conversations/${CONV_ID}`)
      .set('x-mock-user', userHeader(MEMBER_USER));

    expect(res.status).toBe(200);
    // Verify the query included the deletedAt: null filter in messages where clause
    const findUniqueCall = prisma.groupConversation.findUnique.mock.calls[0][0];
    const messagesWhere = findUniqueCall?.include?.messages?.where;
    expect(messagesWhere).toBeDefined();
    expect(messagesWhere?.deletedAt).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// B-08: addGroupMember when at maxMembers → 409
// ─────────────────────────────────────────────────────────────────────────────
describe('B-08: maxMembers enforcement', () => {
  test('adding member to full group returns 409', async () => {
    prisma.groupMember.findUnique
      .mockResolvedValueOnce({ id: 'gm-owner', conversationId: CONV_ID, userId: OWNER_USER.id, role: 'OWNER', leftAt: null })
      .mockResolvedValueOnce(null); // new user not in group
    prisma.groupConversation.findUnique.mockResolvedValue({
      maxMembers: 5,
      _count: { members: 5 }
    });

    const res = await request(app)
      .post(`/api/v1/group-chat/conversations/${CONV_ID}/members`)
      .set('x-mock-user', userHeader(OWNER_USER))
      .send({ userId: 'user-new' });

    expect(res.status).toBe(409);
    expect(res.body.error?.message).toMatch(/maximum capacity/i);
    expect(prisma.groupMember.create).not.toHaveBeenCalled();
  });

  test('adding member to group with room succeeds', async () => {
    // Call order in addGroupMember:
    // 1. groupMember.findUnique — currentMember (owner)
    // 2. groupConversation.findUnique — capacity check  (B-08 fix)
    // 3. groupMember.findUnique — existingMember check
    prisma.groupMember.findUnique
      .mockResolvedValueOnce({ id: 'gm-owner', conversationId: CONV_ID, userId: OWNER_USER.id, role: 'OWNER', leftAt: null })
      .mockResolvedValueOnce(null); // new user not yet a member
    prisma.groupConversation.findUnique
      .mockResolvedValueOnce({ maxMembers: 100, _count: { members: 5 } }); // under limit
    prisma.groupMember.create.mockResolvedValue({ id: 'gm-new' });
    prisma.groupMember.count.mockResolvedValue(6);
    prisma.groupConversation.update.mockResolvedValue({});

    const res = await request(app)
      .post(`/api/v1/group-chat/conversations/${CONV_ID}/members`)
      .set('x-mock-user', userHeader(OWNER_USER))
      .send({ userId: 'user-new' });

    expect(res.status).toBe(200);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// B-05: Re-add removed ADMIN → role is reset to MEMBER (not retained)
// ─────────────────────────────────────────────────────────────────────────────
describe('B-05: Re-added members do not retain previous elevated role', () => {
  test('re-adding a former ADMIN resets their role to MEMBER', async () => {
    prisma.groupMember.findUnique
      .mockResolvedValueOnce({ id: 'gm-owner', conversationId: CONV_ID, userId: OWNER_USER.id, role: 'OWNER', leftAt: null })
      .mockResolvedValueOnce({
        id: 'gm-ex-admin', conversationId: CONV_ID, userId: 'user-ex-admin',
        role: 'ADMIN', leftAt: new Date('2026-01-01')
      });
    prisma.groupConversation.findUnique.mockResolvedValue({ maxMembers: 100, _count: { members: 3 } });
    prisma.groupMember.update.mockResolvedValue({ id: 'gm-ex-admin', role: 'MEMBER', leftAt: null });
    prisma.groupMember.count.mockResolvedValue(4);
    prisma.groupConversation.update.mockResolvedValue({});

    const res = await request(app)
      .post(`/api/v1/group-chat/conversations/${CONV_ID}/members`)
      .set('x-mock-user', userHeader(OWNER_USER))
      .send({ userId: 'user-ex-admin' }); // no role supplied → MEMBER

    expect(res.status).toBe(200);
    const updateCall = prisma.groupMember.update.mock.calls[0]?.[0]?.data;
    expect(updateCall?.role).toBe('MEMBER');
    expect(updateCall?.leftAt).toBeNull();
  });

  test('re-adding with explicit role ADMIN is stored as ADMIN', async () => {
    prisma.groupMember.findUnique
      .mockResolvedValueOnce({ id: 'gm-owner', conversationId: CONV_ID, userId: OWNER_USER.id, role: 'OWNER', leftAt: null })
      .mockResolvedValueOnce({
        id: 'gm-ex', conversationId: CONV_ID, userId: 'user-ex',
        role: 'MEMBER', leftAt: new Date('2026-01-01')
      });
    prisma.groupConversation.findUnique.mockResolvedValue({ maxMembers: 100, _count: { members: 3 } });
    prisma.groupMember.update.mockResolvedValue({ id: 'gm-ex', role: 'ADMIN', leftAt: null });
    prisma.groupMember.count.mockResolvedValue(4);
    prisma.groupConversation.update.mockResolvedValue({});

    const res = await request(app)
      .post(`/api/v1/group-chat/conversations/${CONV_ID}/members`)
      .set('x-mock-user', userHeader(OWNER_USER))
      .send({ userId: 'user-ex', role: 'ADMIN' });

    expect(res.status).toBe(200);
    const updateCall = prisma.groupMember.update.mock.calls[0]?.[0]?.data;
    expect(updateCall?.role).toBe('ADMIN');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// S-07: Deleted group HTTP check (socket handler also checks deletedAt — same path)
// ─────────────────────────────────────────────────────────────────────────────
describe('S-07: Deleted group access rejected', () => {
  test('getGroupConversation returns 410 for a deleted group', async () => {
    prisma.groupConversation.findUnique.mockResolvedValue({
      id: CONV_ID, deletedAt: new Date(), privacy: 'PRIVATE',
      members: [],
      messages: []
    });

    const res = await request(app)
      .get(`/api/v1/group-chat/conversations/${CONV_ID}`)
      .set('x-mock-user', userHeader(MEMBER_USER));

    expect(res.status).toBe(410);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// UC-01: Unread count uses count-based reset (not blind zero)
// ─────────────────────────────────────────────────────────────────────────────
describe('UC-01: Unread count count-based reset', () => {
  test('groupMember.update receives count-based unreadCount, not hardcoded 0', async () => {
    prisma.groupMember.findUnique.mockResolvedValue({
      id: 'gm-1', conversationId: CONV_ID, userId: MEMBER_USER.id,
      role: 'MEMBER', leftAt: null, lastReadAt: null
    });
    prisma.groupMessage.findMany.mockResolvedValue([{ id: MSG_ID_A }]);
    prisma.groupMessageRead.upsert.mockResolvedValue({ id: 'read-1' });
    // 3 remaining unread messages after this read batch
    prisma.groupMessage.count.mockResolvedValue(3);
    prisma.groupMember.update.mockResolvedValue({});

    await request(app)
      .post(`/api/v1/group-chat/conversations/${CONV_ID}/read`)
      .set('x-mock-user', userHeader(MEMBER_USER))
      .send({ messageIds: [MSG_ID_A] });

    const updateCall = prisma.groupMember.update.mock.calls[0]?.[0]?.data;
    expect(updateCall?.unreadCount).toBe(3);
  });

  test('unreadCount is 0 when no remaining unread', async () => {
    prisma.groupMember.findUnique.mockResolvedValue({
      id: 'gm-1', conversationId: CONV_ID, userId: MEMBER_USER.id,
      role: 'MEMBER', leftAt: null, lastReadAt: null
    });
    prisma.groupMessage.findMany.mockResolvedValue([{ id: MSG_ID_A }]);
    prisma.groupMessageRead.upsert.mockResolvedValue({ id: 'read-1' });
    prisma.groupMessage.count.mockResolvedValue(0);
    prisma.groupMember.update.mockResolvedValue({});

    await request(app)
      .post(`/api/v1/group-chat/conversations/${CONV_ID}/read`)
      .set('x-mock-user', userHeader(MEMBER_USER))
      .send({ messageIds: [MSG_ID_A] });

    const updateCall = prisma.groupMember.update.mock.calls[0]?.[0]?.data;
    expect(updateCall?.unreadCount).toBe(0);
  });
});
