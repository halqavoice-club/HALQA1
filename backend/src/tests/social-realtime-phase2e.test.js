'use strict';
/**
 * Phase 2E — Social Realtime Unit Tests
 * ─────────────────────────────────────────────────────────────────────────────
 * Covers SOC-018 / SOC-019 / SOC-025 acceptance criteria:
 *
 *  1.  followUser emits social:followed with public fields (no email)
 *  2.  followUser does NOT emit when blocked (403 path)
 *  3.  sendFriendRequest emits social:friend_request to recipient
 *  4.  sendFriendRequest emits social:followed when allowPublicFollowers = true
 *  5.  sendFriendRequest does NOT emit social:followed when allowPublicFollowers = false
 *  6.  acceptFriendRequest emits social:request_accepted only after transaction commits
 *  7.  blockUser does NOT emit a social follow event
 *  8.  Payloads contain no email field
 *
 * All tests use mocked Prisma and mocked Socket.IO — no real DB or server required.
 * Note: social routes apply UUID validation; test IDs use valid UUID v4 strings.
 */

// @ts-ignore
jest.mock('../utils/prisma');
// @ts-ignore
jest.mock('../utils/redis', () => ({
  isRedisReady:       jest.fn(() => false),
  getCache:           jest.fn().mockResolvedValue(null),
  setCache:           jest.fn().mockResolvedValue(undefined),
  deleteCache:        jest.fn().mockResolvedValue(undefined),
  deleteCachePattern: jest.fn().mockResolvedValue(undefined),
}));
// @ts-ignore
jest.mock('../utils/jwt', () => ({ verifyAccessToken: jest.fn() }));
// @ts-ignore
jest.mock('../middleware/ipAllowlist', () => (req, res, next) => next());
// @ts-ignore
jest.mock('../utils/storage', () => ({
  saveFile:   jest.fn().mockResolvedValue({ url: '/uploads/test.jpg' }),
  deleteFile: jest.fn().mockResolvedValue(undefined),
}));
// @ts-ignore
jest.mock('../services/notification.service', () => ({
  notify: jest.fn().mockResolvedValue(undefined),
}));
// @ts-ignore
jest.mock('../utils/contentFilter', () => ({
  filterMiddleware: () => (req, res, next) => next(),
}));

// Mock Socket.IO — capture emit calls so we can assert on them
const mockIoTo = jest.fn();
const mockEmit = jest.fn();
// @ts-ignore
jest.mock('../sockets', () => ({
  getIo: jest.fn(() => ({
    to: mockIoTo.mockReturnValue({ emit: mockEmit }),
  })),
}));

const request      = require('supertest');
const express      = require('express');
const cookieParser = require('cookie-parser');
const prisma       = require('../utils/prisma');
const { verifyAccessToken } = require('../utils/jwt');

// ─── Valid UUID v4 test constants ─────────────────────────────────────────────
// Routes apply express-validator isUUID() — IDs must be valid UUID v4 strings.
const USER_A = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const USER_B = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';

// ─── App builder ──────────────────────────────────────────────────────────────
function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/v1/social', require('../routes/social.routes'));
  // @ts-ignore
  app.use((err, req, res, _next) => {
    res.status(err.status || err.statusCode || 500).json({ success: false, message: err.message });
  });
  return app;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function tok(id) { return `Bearer t-${id}`; }

function asUser(id, extra = {}) {
  const u = {
    id, role: 'MEMBER', status: 'ACTIVE', schoolId: null,
    firstName: 'Test', lastName: 'User', avatarUrl: null, deletedAt: null,
    ...extra,
  };
  verifyAccessToken.mockReturnValue({ userId: id, role: u.role, schoolId: null });
  prisma.user.findUnique.mockResolvedValue(u);
  return u;
}

// ─── beforeEach ───────────────────────────────────────────────────────────────
beforeEach(() => {
  jest.clearAllMocks();
  mockIoTo.mockReturnValue({ emit: mockEmit });

  require('../utils/redis').isRedisReady.mockReturnValue(false);
  require('../utils/redis').getCache.mockResolvedValue(null);

  if (!prisma.schoolMembership) prisma.schoolMembership = {};
  prisma.schoolMembership.findFirst  = jest.fn().mockResolvedValue(null);
  prisma.schoolMembership.findUnique = jest.fn().mockResolvedValue(null);

  if (!prisma.auditLog) prisma.auditLog = {};
  prisma.auditLog.create = jest.fn().mockResolvedValue({});

  if (!prisma.user) prisma.user = {};
  prisma.user.findUnique = jest.fn();
  prisma.user.findMany   = jest.fn().mockResolvedValue([]);

  if (!prisma.friendRequest) prisma.friendRequest = {};
  prisma.friendRequest.findFirst  = jest.fn().mockResolvedValue(null);
  prisma.friendRequest.findMany   = jest.fn().mockResolvedValue([]);
  prisma.friendRequest.create     = jest.fn().mockResolvedValue({ id: 'cccccccc-cccc-4ccc-cccc-cccccccccccc', status: 'PENDING' });
  prisma.friendRequest.update     = jest.fn().mockResolvedValue({});
  prisma.friendRequest.delete     = jest.fn().mockResolvedValue({});
  prisma.friendRequest.deleteMany = jest.fn().mockResolvedValue({ count: 0 });
  prisma.friendRequest.count      = jest.fn().mockResolvedValue(0);

  if (!prisma.follow) prisma.follow = {};
  prisma.follow.findUnique  = jest.fn().mockResolvedValue(null);
  prisma.follow.findMany    = jest.fn().mockResolvedValue([]);
  prisma.follow.create      = jest.fn().mockResolvedValue({});
  prisma.follow.deleteMany  = jest.fn().mockResolvedValue({ count: 0 });
  prisma.follow.upsert      = jest.fn().mockResolvedValue({});
  prisma.follow.count       = jest.fn().mockResolvedValue(0);

  if (!prisma.userBlock) prisma.userBlock = {};
  prisma.userBlock.findMany   = jest.fn().mockResolvedValue([]);
  prisma.userBlock.findFirst  = jest.fn().mockResolvedValue(null);
  prisma.userBlock.upsert     = jest.fn().mockResolvedValue({});
  prisma.userBlock.deleteMany = jest.fn().mockResolvedValue({ count: 0 });

  if (!prisma.post) prisma.post = {};
  prisma.post.count = jest.fn().mockResolvedValue(0);

  // Default $transaction: execute the callback with prisma itself as tx client
  prisma.$transaction = jest.fn().mockImplementation(async (cb) => {
    if (typeof cb === 'function') return cb(prisma);
    return Promise.all(cb);
  });
});

// ─── Test: followUser emits social:followed with public fields ─────────────────
describe('followUser — socket emit', () => {
  test('emits social:followed to recipient after transaction commits', async () => {
    const app = buildApp();
    asUser(USER_A);

    // Target user: allows followers, not blocked, not already following
    prisma.user.findUnique
      .mockResolvedValueOnce({
        id: USER_A, role: 'MEMBER', status: 'ACTIVE', schoolId: null,
        firstName: 'Alice', lastName: 'A', avatarUrl: null, deletedAt: null,
      })
      .mockResolvedValueOnce({
        id: USER_B, firstName: 'Bob', lastName: 'B', avatarUrl: null, role: 'MEMBER', bio: null,
      })
      .mockResolvedValueOnce({ allowPublicFollowers: true });

    const res = await request(app)
      .post(`/api/v1/social/follow/${USER_B}`)
      .set('Authorization', tok(USER_A));

    expect(res.status).toBe(200);
    expect(mockIoTo).toHaveBeenCalledWith(`user:${USER_B}`);
    expect(mockEmit).toHaveBeenCalledWith('social:followed', expect.any(Object));

    // Verify no email in payload
    const payload = mockEmit.mock.calls.find(c => c[0] === 'social:followed')?.[1];
    expect(payload).toBeDefined();
    expect(payload.follower).toBeDefined();
    expect(payload.follower.email).toBeUndefined();
  });

  test('does NOT emit when target blocks follower', async () => {
    const app = buildApp();
    asUser(USER_A);

    prisma.userBlock.findFirst = jest.fn().mockResolvedValue({
      blockerId: USER_B, blockedId: USER_A,
    });
    prisma.user.findUnique
      .mockResolvedValueOnce({
        id: USER_A, role: 'MEMBER', status: 'ACTIVE', schoolId: null,
        firstName: 'Alice', lastName: 'A', avatarUrl: null, deletedAt: null,
      })
      .mockResolvedValueOnce({
        id: USER_B, firstName: 'Bob', lastName: 'B', avatarUrl: null, role: 'MEMBER', bio: null,
      });

    const res = await request(app)
      .post(`/api/v1/social/follow/${USER_B}`)
      .set('Authorization', tok(USER_A));

    expect(res.status).toBe(403);
    // No social:followed emitted
    const followEmit = mockEmit.mock.calls.find(c => c[0] === 'social:followed');
    expect(followEmit).toBeUndefined();
  });
});

// ─── Test: sendFriendRequest socket emits ─────────────────────────────────────
describe('sendFriendRequest — socket emit', () => {
  test('emits social:friend_request to recipient', async () => {
    const app = buildApp();
    asUser(USER_A);

    prisma.user.findUnique
      .mockResolvedValueOnce({
        id: USER_A, role: 'MEMBER', status: 'ACTIVE', schoolId: null,
        firstName: 'Alice', lastName: 'A', avatarUrl: null, deletedAt: null,
      })
      .mockResolvedValueOnce({
        id: USER_B, firstName: 'Bob', lastName: 'B', avatarUrl: null, role: 'MEMBER', bio: null,
      })
      .mockResolvedValueOnce({ allowPublicFollowers: true });

    const res = await request(app)
      .post(`/api/v1/social/friends/request/${USER_B}`)
      .set('Authorization', tok(USER_A));

    expect(res.status).toBe(200);
    const reqEmit = mockEmit.mock.calls.find(c => c[0] === 'social:friend_request');
    expect(reqEmit).toBeDefined();
    expect(mockIoTo).toHaveBeenCalledWith(`user:${USER_B}`);
  });

  test('also emits social:followed when allowPublicFollowers = true', async () => {
    const app = buildApp();
    asUser(USER_A);

    prisma.user.findUnique
      .mockResolvedValueOnce({
        id: USER_A, role: 'MEMBER', status: 'ACTIVE', schoolId: null,
        firstName: 'Alice', lastName: 'A', avatarUrl: null, deletedAt: null,
      })
      .mockResolvedValueOnce({
        id: USER_B, firstName: 'Bob', lastName: 'B', avatarUrl: null, role: 'MEMBER', bio: null,
      })
      .mockResolvedValueOnce({ allowPublicFollowers: true });

    const res = await request(app)
      .post(`/api/v1/social/friends/request/${USER_B}`)
      .set('Authorization', tok(USER_A));

    expect(res.status).toBe(200);
    const followEmit = mockEmit.mock.calls.find(c => c[0] === 'social:followed');
    expect(followEmit).toBeDefined();
  });

  test('does NOT emit social:followed when allowPublicFollowers = false', async () => {
    const app = buildApp();
    asUser(USER_A);

    prisma.user.findUnique
      .mockResolvedValueOnce({
        id: USER_A, role: 'MEMBER', status: 'ACTIVE', schoolId: null,
        firstName: 'Alice', lastName: 'A', avatarUrl: null, deletedAt: null,
      })
      .mockResolvedValueOnce({
        id: USER_B, firstName: 'Bob', lastName: 'B', avatarUrl: null, role: 'MEMBER', bio: null,
      })
      .mockResolvedValueOnce({ allowPublicFollowers: false });

    const res = await request(app)
      .post(`/api/v1/social/friends/request/${USER_B}`)
      .set('Authorization', tok(USER_A));

    expect(res.status).toBe(200);
    const followEmit = mockEmit.mock.calls.find(c => c[0] === 'social:followed');
    expect(followEmit).toBeUndefined();
  });
});

// ─── Test: acceptFriendRequest emits AFTER transaction ────────────────────────
describe('acceptFriendRequest — post-commit emit ordering', () => {
  test('emits social:request_accepted only after transaction resolves', async () => {
    const app = buildApp();
    asUser(USER_B);  // receiver accepts

    prisma.friendRequest.findFirst = jest.fn().mockResolvedValue({
      id: 'cccccccc-cccc-4ccc-cccc-cccccccccccc',
      senderId: USER_A, receiverId: USER_B, status: 'PENDING',
    });

    // Track whether emit happens inside or outside tx
    let emitCalledInsideTx = false;
    let txResolved = false;

    prisma.$transaction = jest.fn().mockImplementation(async (cb) => {
      const result = await cb(prisma);
      txResolved = true;
      return result;
    });

    // The controller calls emitToUser after $transaction resolves.
    // Capture the call and verify txResolved=true at that point.
    mockEmit.mockImplementation((...args) => {
      if (args[0] === 'social:request_accepted') {
        emitCalledInsideTx = !txResolved;
      }
    });

    const res = await request(app)
      .post(`/api/v1/social/friends/accept/${USER_A}`)
      .set('Authorization', tok(USER_B));

    expect(res.status).toBe(200);
    const acceptEmit = mockEmit.mock.calls.find(c => c[0] === 'social:request_accepted');
    expect(acceptEmit).toBeDefined();
    // emitCalledInsideTx must be false — emit happened AFTER tx
    expect(emitCalledInsideTx).toBe(false);
  });
});

// ─── Test: blockUser does NOT emit follow events ──────────────────────────────
describe('blockUser — no follow events emitted', () => {
  test('blocking a user does not emit social:followed', async () => {
    const app = buildApp();
    asUser(USER_A);

    prisma.user.findUnique
      .mockResolvedValueOnce({
        id: USER_A, role: 'MEMBER', status: 'ACTIVE', schoolId: null,
        firstName: 'Alice', lastName: 'A', avatarUrl: null, deletedAt: null,
      })
      .mockResolvedValueOnce({
        id: USER_B, firstName: 'Bob', lastName: 'B', avatarUrl: null, role: 'MEMBER', bio: null,
      });

    const res = await request(app)
      .post(`/api/v1/social/block/${USER_B}`)
      .set('Authorization', tok(USER_A));

    // Block endpoint should succeed (200 or 201)
    expect(res.status).toBeLessThan(400);

    const followEmit = mockEmit.mock.calls.find(c => c[0] === 'social:followed');
    expect(followEmit).toBeUndefined();
  });
});

// ─── Test: payload privacy — no email fields ──────────────────────────────────
describe('payload privacy', () => {
  test('social:friend_request payload contains no email', async () => {
    const app = buildApp();
    asUser(USER_A);

    prisma.user.findUnique
      .mockResolvedValueOnce({
        id: USER_A, role: 'MEMBER', status: 'ACTIVE', schoolId: null,
        firstName: 'Alice', lastName: 'A', avatarUrl: null, deletedAt: null,
        email: 'alice@example.com',
      })
      .mockResolvedValueOnce({
        id: USER_B, firstName: 'Bob', lastName: 'B', avatarUrl: null, role: 'MEMBER', bio: null,
      })
      .mockResolvedValueOnce({ allowPublicFollowers: true });

    await request(app)
      .post(`/api/v1/social/friends/request/${USER_B}`)
      .set('Authorization', tok(USER_A));

    const reqEmit = mockEmit.mock.calls.find(c => c[0] === 'social:friend_request');
    expect(reqEmit).toBeDefined();
    const payload = reqEmit[1];
    expect(payload?.sender?.email).toBeUndefined();
  });

  test('social:request_accepted payload contains no email', async () => {
    const app = buildApp();
    asUser(USER_B);

    prisma.friendRequest.findFirst = jest.fn().mockResolvedValue({
      id: 'cccccccc-cccc-4ccc-cccc-cccccccccccc',
      senderId: USER_A, receiverId: USER_B, status: 'PENDING',
    });

    await request(app)
      .post(`/api/v1/social/friends/accept/${USER_A}`)
      .set('Authorization', tok(USER_B));

    const acceptEmit = mockEmit.mock.calls.find(c => c[0] === 'social:request_accepted');
    expect(acceptEmit).toBeDefined();
    const payload = acceptEmit[1];
    expect(payload?.friend?.email).toBeUndefined();
  });
});
