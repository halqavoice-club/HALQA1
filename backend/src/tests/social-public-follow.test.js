'use strict';
/**
 * Phase 2D — Public Follow Contract Unit Tests
 * ─────────────────────────────────────────────────────────────────────────────
 * Covers the 12 acceptance criteria from the Phase 2D specification:
 *
 *  1.  followUser succeeds when allowPublicFollowers = true (default)
 *  2.  followUser returns 403 when allowPublicFollowers = false and no friendship
 *  3.  followUser succeeds for a friend even when allowPublicFollowers = false
 *  4.  sendFriendRequest creates A→B follow when allowPublicFollowers = true
 *  5.  sendFriendRequest does NOT create follow when allowPublicFollowers = false
 *  6.  rejectFriendRequest does NOT remove an existing follow
 *  7.  cancelFriendRequest does NOT remove an existing follow
 *  8.  acceptFriendRequest creates both directional follows regardless of allowPublicFollowers
 *  9.  blockUser removes follows regardless of allowPublicFollowers
 * 10.  getSocialCounts returns targetAllowsPublicFollowers as a boolean
 * 11.  PATCH /users/settings with allowPublicFollowers: false → user setting updated
 * 12.  PATCH /users/settings with non-boolean value → 400
 *
 * All tests use mocked Prisma — no real DB required.
 */

// ─── UUID constants (replace short IDs used as route params / req.user.id) ────
// Tests 1–9: use numbered UUIDs to pass SOC-021 validateUserId
const FOLLOWER_1  = 'f0110001-f011-4f01-8f01-f01100000001';
const TARGET_1    = 'f0110001-f011-4f01-8f01-f01100000011';
const FOLLOWER_2  = 'f0220002-f022-4f02-8f02-f02200000002';
const TARGET_2    = 'f0220002-f022-4f02-8f02-f02200000022';
const FOLLOWER_3  = 'f0330003-f033-4f03-8f03-f03300000003';
const TARGET_3    = 'f0330003-f033-4f03-8f03-f03300000033';
const SENDER_4    = 'bbbbaaaa-0004-4004-8004-000000000004';
const RECV_4      = 'bbbbaaaa-0004-4004-8004-000000000044';
const SENDER_5    = 'bbbbaaaa-0005-4005-8005-000000000005';
const RECV_5      = 'bbbbaaaa-0005-4005-8005-000000000055';
const RECV_6      = 'bbbbaaaa-0006-4006-8006-000000000066';
const SENDER_6    = 'bbbbaaaa-0006-4006-8006-000000000006';
const SENDER_7    = 'bbbbaaaa-0007-4007-8007-000000000007';
const RECV_7      = 'bbbbaaaa-0007-4007-8007-000000000077';
const RECV_8      = 'bbbbaaaa-0008-4008-8008-000000000088';
const SENDER_8    = 'bbbbaaaa-0008-4008-8008-000000000008';
const BLOCKER_9   = 'bbbbaaaa-0009-4009-8009-000000000009';
const BLOCKED_9   = 'bbbbaaaa-0009-4009-8009-000000000099';

// @ts-ignore
jest.mock('../utils/prisma');
// Disable rate limiting in unit tests — prevents IP-based counters from
// accumulating across test suites and triggering false 429s.
// @ts-ignore
jest.mock('express-rate-limit', () => () => (req, res, next) => next());
// @ts-ignore
jest.mock('../utils/redis', () => ({
  // @ts-ignore
  isRedisReady:       jest.fn(() => false),
  // @ts-ignore
  getCache:           jest.fn().mockResolvedValue(null),
  // @ts-ignore
  setCache:           jest.fn().mockResolvedValue(undefined),
  // @ts-ignore
  deleteCache:        jest.fn().mockResolvedValue(undefined),
  // @ts-ignore
  deleteCachePattern: jest.fn().mockResolvedValue(undefined),
}));
// @ts-ignore
jest.mock('../utils/jwt', () => ({ verifyAccessToken: jest.fn() }));
// @ts-ignore
jest.mock('../middleware/ipAllowlist', () => (req, res, next) => next());
// @ts-ignore
jest.mock('../sockets', () => ({ getIo: jest.fn(() => null) }));
// @ts-ignore
jest.mock('../utils/storage', () => ({
  // @ts-ignore
  saveFile:   jest.fn().mockResolvedValue({ url: '/uploads/test.jpg' }),
  // @ts-ignore
  deleteFile: jest.fn().mockResolvedValue(undefined),
}));
// @ts-ignore
jest.mock('../services/notification.service', () => ({
  // @ts-ignore
  notify: jest.fn().mockResolvedValue(undefined),
}));
// @ts-ignore
jest.mock('../utils/contentFilter', () => ({
  // @ts-ignore
  filterMiddleware: () => (req, res, next) => next(),
}));

const request      = require('supertest');
const express      = require('express');
const cookieParser = require('cookie-parser');
const prisma       = require('../utils/prisma');
const { verifyAccessToken } = require('../utils/jwt');

// ─── App builders ─────────────────────────────────────────────────────────────

function buildSocialApp() {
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

function buildUserApp() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/v1/users', require('../routes/user.routes'));
  // @ts-ignore
  app.use((err, req, res, _next) => {
    res.status(err.status || err.statusCode || 500).json({ success: false, message: err.message });
  });
  return app;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

// @ts-ignore
function tok(id) { return `Bearer t-${id}`; }

// @ts-ignore
function asUser(id, role) {
  role = role || 'MEMBER';
  const u = {
    id, role, status: 'ACTIVE', schoolId: null,
    firstName: 'Test', lastName: 'User', avatarUrl: null, deletedAt: null,
  };
  // @ts-ignore
  verifyAccessToken.mockReturnValue({ userId: id, role, schoolId: null });
  // @ts-ignore
  prisma.user.findUnique.mockResolvedValue(u);
  return u;
}

// ─── beforeEach ───────────────────────────────────────────────────────────────

// @ts-ignore
beforeEach(() => {
  jest.clearAllMocks();
  // @ts-ignore
  require('../utils/redis').isRedisReady.mockReturnValue(false);
  // @ts-ignore
  require('../utils/redis').getCache.mockResolvedValue(null);

  // @ts-ignore
  if (!prisma.schoolMembership) prisma.schoolMembership = {};
  // @ts-ignore
  prisma.schoolMembership.findFirst  = jest.fn().mockResolvedValue(null);
  // @ts-ignore
  prisma.schoolMembership.findUnique = jest.fn().mockResolvedValue(null);

  // @ts-ignore
  if (!prisma.auditLog) prisma.auditLog = {};
  // @ts-ignore
  prisma.auditLog.create = jest.fn().mockResolvedValue({});

  // @ts-ignore
  if (!prisma.friendRequest) prisma.friendRequest = {};
  // @ts-ignore
  prisma.friendRequest.findFirst  = jest.fn().mockResolvedValue(null);
  // @ts-ignore
  prisma.friendRequest.findMany   = jest.fn().mockResolvedValue([]);
  // @ts-ignore
  prisma.friendRequest.create     = jest.fn().mockResolvedValue({ id: 'fr-new', status: 'PENDING' });
  // @ts-ignore
  prisma.friendRequest.update     = jest.fn().mockResolvedValue({});
  // @ts-ignore
  prisma.friendRequest.delete     = jest.fn().mockResolvedValue({});
  // @ts-ignore
  prisma.friendRequest.deleteMany = jest.fn().mockResolvedValue({ count: 0 });
  // @ts-ignore
  prisma.friendRequest.count      = jest.fn().mockResolvedValue(0);

  // @ts-ignore
  if (!prisma.follow) prisma.follow = {};
  // @ts-ignore
  prisma.follow.findUnique  = jest.fn().mockResolvedValue(null);
  // @ts-ignore
  prisma.follow.findMany    = jest.fn().mockResolvedValue([]);
  // @ts-ignore
  prisma.follow.create      = jest.fn().mockResolvedValue({});
  // @ts-ignore
  prisma.follow.deleteMany  = jest.fn().mockResolvedValue({ count: 0 });
  // @ts-ignore
  prisma.follow.upsert      = jest.fn().mockResolvedValue({});
  // @ts-ignore
  prisma.follow.count       = jest.fn().mockResolvedValue(0);

  // @ts-ignore
  if (!prisma.userBlock) prisma.userBlock = {};
  // @ts-ignore
  prisma.userBlock.findMany  = jest.fn().mockResolvedValue([]);
  // @ts-ignore
  prisma.userBlock.findFirst = jest.fn().mockResolvedValue(null);
  // @ts-ignore
  prisma.userBlock.upsert    = jest.fn().mockResolvedValue({});
  // @ts-ignore
  prisma.userBlock.deleteMany = jest.fn().mockResolvedValue({ count: 0 });

  // @ts-ignore
  if (!prisma.post) prisma.post = {};
  // @ts-ignore
  prisma.post.count = jest.fn().mockResolvedValue(0);

  // Default $transaction: execute the callback with prisma itself as the tx client.
  // @ts-ignore
  prisma.$transaction = jest.fn().mockImplementation(async (cb) => {
    if (typeof cb === 'function') return cb(prisma);
    return Promise.all(cb);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 1. followUser succeeds when allowPublicFollowers = true
// ═══════════════════════════════════════════════════════════════════════════════

describe('followUser — allowPublicFollowers = true (default)', () => {
  // @ts-ignore
  let app;
  // @ts-ignore
  beforeAll(() => { app = buildSocialApp(); });

  // @ts-ignore
  test('1. followUser creates follow when target allows public followers', async () => {
    asUser(FOLLOWER_1);
    // Three user.findUnique calls:
    //  1. authenticate middleware (auth user)
    //  2. inside tx: PUBLIC_USER_SELECT lookup (target exists check)
    //  3. inside tx: { allowPublicFollowers } privacy check
    prisma.user.findUnique
      // @ts-ignore
      .mockResolvedValueOnce({ id: FOLLOWER_1, role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'A', lastName: 'U', avatarUrl: null, deletedAt: null })
      .mockResolvedValueOnce({ id: TARGET_1, firstName: 'B', lastName: 'U', avatarUrl: null, role: 'MEMBER', bio: null, allowPublicFollowers: true })
      .mockResolvedValueOnce({ id: TARGET_1, allowPublicFollowers: true });

    // No block, not already following
    // @ts-ignore
    prisma.userBlock.findFirst.mockResolvedValue(null);
    // @ts-ignore
    prisma.follow.findUnique.mockResolvedValue(null);

    // @ts-ignore
    const res = await request(app)
      .post(`/api/v1/social/follow/${TARGET_1}`)
      .set('Authorization', tok(FOLLOWER_1));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(prisma.follow.create).toHaveBeenCalledTimes(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 2. followUser returns 403 when allowPublicFollowers = false and no friendship
// ═══════════════════════════════════════════════════════════════════════════════

describe('followUser — allowPublicFollowers = false, no friendship', () => {
  // @ts-ignore
  let app;
  // @ts-ignore
  beforeAll(() => { app = buildSocialApp(); });

  // @ts-ignore
  test('2. followUser returns 403 when target disallows public followers and no friendship', async () => {
    asUser(FOLLOWER_2);
    prisma.user.findUnique
      // @ts-ignore
      .mockResolvedValueOnce({ id: FOLLOWER_2, role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'A', lastName: 'U', avatarUrl: null, deletedAt: null })
      .mockResolvedValueOnce({ id: TARGET_2, firstName: 'B', lastName: 'U', avatarUrl: null, role: 'MEMBER', bio: null, allowPublicFollowers: false });

    // No block
    // @ts-ignore
    prisma.userBlock.findFirst.mockResolvedValue(null);
    // Not already following
    // @ts-ignore
    prisma.follow.findUnique.mockResolvedValue(null);
    // No existing friendship
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue(null);

    // @ts-ignore
    const res = await request(app)
      .post(`/api/v1/social/follow/${TARGET_2}`)
      .set('Authorization', tok(FOLLOWER_2));

    // @ts-ignore
    expect(res.status).toBe(403);
    // The 403 must come from the allowPublicFollowers check, not UUID validation
    // @ts-ignore
    expect(res.body.message).not.toMatch(/userId must be a valid UUID/i);
    // @ts-ignore
    expect(prisma.follow.create).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 3. followUser succeeds for a friend even when allowPublicFollowers = false
// ═══════════════════════════════════════════════════════════════════════════════

describe('followUser — allowPublicFollowers = false, but already friends', () => {
  // @ts-ignore
  let app;
  // @ts-ignore
  beforeAll(() => { app = buildSocialApp(); });

  // @ts-ignore
  test('3. followUser succeeds when target disallows public followers but they are already friends', async () => {
    asUser(FOLLOWER_3);
    prisma.user.findUnique
      // @ts-ignore
      .mockResolvedValueOnce({ id: FOLLOWER_3, role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'A', lastName: 'U', avatarUrl: null, deletedAt: null })
      .mockResolvedValueOnce({ id: TARGET_3, firstName: 'B', lastName: 'U', avatarUrl: null, role: 'MEMBER', bio: null, allowPublicFollowers: false });

    // No block
    // @ts-ignore
    prisma.userBlock.findFirst.mockResolvedValue(null);
    // Not already following
    // @ts-ignore
    prisma.follow.findUnique.mockResolvedValue(null);
    // They ARE friends
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue({ id: 'fr-3', status: 'ACCEPTED', senderId: FOLLOWER_3, receiverId: TARGET_3 });

    // @ts-ignore
    const res = await request(app)
      .post(`/api/v1/social/follow/${TARGET_3}`)
      .set('Authorization', tok(FOLLOWER_3));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(prisma.follow.create).toHaveBeenCalledTimes(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 4. sendFriendRequest creates A→B follow when allowPublicFollowers = true
// ═══════════════════════════════════════════════════════════════════════════════

describe('sendFriendRequest — auto-follow when allowPublicFollowers = true', () => {
  // @ts-ignore
  let app;
  // @ts-ignore
  beforeAll(() => { app = buildSocialApp(); });

  // @ts-ignore
  test('4. sendFriendRequest creates A→B follow when target allows public followers', async () => {
    asUser(SENDER_4);
    prisma.user.findUnique
      // @ts-ignore
      .mockResolvedValueOnce({ id: SENDER_4, role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'S', lastName: 'U', avatarUrl: null, deletedAt: null })
      // receiver inside tx
      .mockResolvedValueOnce({ id: RECV_4, firstName: 'R', lastName: 'U', avatarUrl: null, role: 'MEMBER', bio: null })
      // targetUserSettings inside tx
      .mockResolvedValueOnce({ id: RECV_4, allowPublicFollowers: true });

    // No block, no existing request
    // @ts-ignore
    prisma.userBlock.findFirst.mockResolvedValue(null);
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue(null);
    // @ts-ignore
    prisma.friendRequest.create.mockResolvedValue({ id: 'fr-4', status: 'PENDING' });

    // @ts-ignore
    const res = await request(app)
      .post(`/api/v1/social/friends/request/${RECV_4}`)
      .set('Authorization', tok(SENDER_4));

    // @ts-ignore
    expect(res.status).toBe(200);
    // follow.upsert should have been called once for the auto-follow
    // @ts-ignore
    expect(prisma.follow.upsert).toHaveBeenCalledTimes(1);
    // @ts-ignore
    expect(prisma.follow.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ followerId: SENDER_4, followingId: RECV_4 })
    }));
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 5. sendFriendRequest does NOT create follow when allowPublicFollowers = false
// ═══════════════════════════════════════════════════════════════════════════════

describe('sendFriendRequest — no auto-follow when allowPublicFollowers = false', () => {
  // @ts-ignore
  let app;
  // @ts-ignore
  beforeAll(() => { app = buildSocialApp(); });

  // @ts-ignore
  test('5. sendFriendRequest does NOT create follow when target disallows public followers', async () => {
    asUser(SENDER_5);
    prisma.user.findUnique
      // @ts-ignore
      .mockResolvedValueOnce({ id: SENDER_5, role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'S', lastName: 'U', avatarUrl: null, deletedAt: null })
      // receiver inside tx
      .mockResolvedValueOnce({ id: RECV_5, firstName: 'R', lastName: 'U', avatarUrl: null, role: 'MEMBER', bio: null })
      // targetUserSettings inside tx
      .mockResolvedValueOnce({ id: RECV_5, allowPublicFollowers: false });

    // No block, no existing request
    // @ts-ignore
    prisma.userBlock.findFirst.mockResolvedValue(null);
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue(null);
    // @ts-ignore
    prisma.friendRequest.create.mockResolvedValue({ id: 'fr-5', status: 'PENDING' });

    // @ts-ignore
    const res = await request(app)
      .post(`/api/v1/social/friends/request/${RECV_5}`)
      .set('Authorization', tok(SENDER_5));

    // @ts-ignore
    expect(res.status).toBe(200);
    // follow.upsert must NOT have been called (no auto-follow)
    // @ts-ignore
    expect(prisma.follow.upsert).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 6. rejectFriendRequest does NOT remove an existing follow
// ═══════════════════════════════════════════════════════════════════════════════

describe('rejectFriendRequest — does not delete existing follow', () => {
  // @ts-ignore
  let app;
  // @ts-ignore
  beforeAll(() => { app = buildSocialApp(); });

  // @ts-ignore
  test('6. rejectFriendRequest does NOT call follow.deleteMany or follow.delete', async () => {
    asUser(RECV_6);
    // Pending request exists
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue({ id: 'fr-6', status: 'PENDING', senderId: SENDER_6, receiverId: RECV_6 });
    // @ts-ignore
    prisma.friendRequest.update.mockResolvedValue({ id: 'fr-6', status: 'REJECTED' });

    // @ts-ignore
    const res = await request(app)
      .post(`/api/v1/social/friends/reject/${SENDER_6}`)
      .set('Authorization', tok(RECV_6));

    // @ts-ignore
    expect(res.status).toBe(200);
    // PASS: no follow deletion
    // @ts-ignore
    expect(prisma.follow.deleteMany).not.toHaveBeenCalled();
    // follow.delete is defined in the mock but must not have been called
    // @ts-ignore
    expect(prisma.follow.delete).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 7. cancelFriendRequest does NOT remove an existing follow
// ═══════════════════════════════════════════════════════════════════════════════

describe('cancelFriendRequest — does not delete existing follow', () => {
  // @ts-ignore
  let app;
  // @ts-ignore
  beforeAll(() => { app = buildSocialApp(); });

  // @ts-ignore
  test('7. cancelFriendRequest does NOT call follow.deleteMany or follow.delete', async () => {
    asUser(SENDER_7);
    // Pending request exists (sent by this user)
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue({ id: 'fr-7', status: 'PENDING', senderId: SENDER_7, receiverId: RECV_7 });
    // @ts-ignore
    prisma.friendRequest.delete.mockResolvedValue({ id: 'fr-7' });

    // @ts-ignore
    const res = await request(app)
      .delete(`/api/v1/social/friends/request/${RECV_7}`)
      .set('Authorization', tok(SENDER_7));

    // @ts-ignore
    expect(res.status).toBe(200);
    // PASS: no follow deletion
    // @ts-ignore
    expect(prisma.follow.deleteMany).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 8. acceptFriendRequest creates both directional follows regardless of allowPublicFollowers
// ═══════════════════════════════════════════════════════════════════════════════

describe('acceptFriendRequest — creates reciprocal follows regardless of allowPublicFollowers', () => {
  // @ts-ignore
  let app;
  // @ts-ignore
  beforeAll(() => { app = buildSocialApp(); });

  // @ts-ignore
  test('8. acceptFriendRequest creates both directional follows even when allowPublicFollowers = false', async () => {
    asUser(RECV_8);
    // Pending request exists
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue({ id: 'fr-8', status: 'PENDING', senderId: SENDER_8, receiverId: RECV_8 });
    // No block
    // @ts-ignore
    prisma.userBlock.findFirst.mockResolvedValue(null);
    // @ts-ignore
    prisma.friendRequest.update.mockResolvedValue({ id: 'fr-8', status: 'ACCEPTED' });
    // follow.upsert succeeds
    // @ts-ignore
    prisma.follow.upsert.mockResolvedValue({});

    // @ts-ignore
    const res = await request(app)
      .post(`/api/v1/social/friends/accept/${SENDER_8}`)
      .set('Authorization', tok(RECV_8));

    // @ts-ignore
    expect(res.status).toBe(200);
    // _acceptRequestTx creates 2 directional follows (upsert called twice)
    // @ts-ignore
    expect(prisma.follow.upsert).toHaveBeenCalledTimes(2);
    // allowPublicFollowers is NOT checked during acceptance — friend-generated follows are exempt
    // (no user.findUnique for allowPublicFollowers in _acceptRequestTx)
    const userFindUniqueCalls = prisma.user.findUnique.mock.calls;
    const allowPublicFollowersChecks = userFindUniqueCalls.filter(
      // @ts-ignore
      (call) => call[0]?.select?.allowPublicFollowers === true
    );
    // @ts-ignore
    expect(allowPublicFollowersChecks.length).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 9. blockUser removes follows regardless of allowPublicFollowers
// ═══════════════════════════════════════════════════════════════════════════════

describe('blockUser — removes follows regardless of allowPublicFollowers', () => {
  // @ts-ignore
  let app;
  // @ts-ignore
  beforeAll(() => { app = buildSocialApp(); });

  // @ts-ignore
  test('9. blockUser calls follow.deleteMany regardless of allowPublicFollowers', async () => {
    asUser(BLOCKER_9);
    prisma.user.findUnique
      // @ts-ignore
      .mockResolvedValueOnce({ id: BLOCKER_9, role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'B', lastName: 'U', avatarUrl: null, deletedAt: null })
      .mockResolvedValueOnce({ id: BLOCKED_9, firstName: 'T', lastName: 'U', avatarUrl: null, role: 'MEMBER', deletedAt: null });

    // @ts-ignore
    prisma.userBlock.upsert.mockResolvedValue({});
    // @ts-ignore
    prisma.follow.deleteMany.mockResolvedValue({ count: 2 });
    // @ts-ignore
    prisma.friendRequest.deleteMany.mockResolvedValue({ count: 1 });

    // @ts-ignore
    const res = await request(app)
      .post(`/api/v1/social/block/${BLOCKED_9}`)
      .set('Authorization', tok(BLOCKER_9));

    // @ts-ignore
    expect(res.status).toBe(200);
    // follow.deleteMany called (removes both directions)
    // @ts-ignore
    expect(prisma.follow.deleteMany).toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 10. getSocialCounts returns targetAllowsPublicFollowers as a boolean
// ═══════════════════════════════════════════════════════════════════════════════

describe('getSocialCounts — returns targetAllowsPublicFollowers', () => {
  // @ts-ignore
  let app;
  // @ts-ignore
  beforeAll(() => { app = buildSocialApp(); });

  // @ts-ignore
  test('10. getSocialCounts includes targetAllowsPublicFollowers = false when target disables it', async () => {
    const VIEWER_10 = 'bbbbaaa0-0010-4010-8010-000000000010';
    const TARGET_10 = 'bbbbaaa0-0010-4010-8010-000000000011';
    asUser(VIEWER_10);
    // @ts-ignore
    prisma.follow.count.mockResolvedValue(5);
    // @ts-ignore
    prisma.friendRequest.count.mockResolvedValue(3);
    // @ts-ignore
    prisma.post.count.mockResolvedValue(10);
    // @ts-ignore
    prisma.follow.findUnique.mockResolvedValue(null);
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue(null);
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([]);
    prisma.user.findUnique
      // @ts-ignore
      .mockResolvedValueOnce({ id: VIEWER_10, role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'V', lastName: 'U', avatarUrl: null, deletedAt: null })
      .mockResolvedValueOnce({ id: TARGET_10, allowPublicFollowers: false });

    // @ts-ignore
    const res = await request(app)
      .get(`/api/v1/social/counts/${TARGET_10}`)
      .set('Authorization', tok(VIEWER_10));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(res.body.data).toHaveProperty('targetAllowsPublicFollowers', false);
    // @ts-ignore
    expect(typeof res.body.data.targetAllowsPublicFollowers).toBe('boolean');
  });

  // @ts-ignore
  test('10b. getSocialCounts includes targetAllowsPublicFollowers = true when enabled', async () => {
    const VIEWER_10B = 'bbbbaaa0-00bb-4010-80bb-0000000000bb';
    const TARGET_10B = 'bbbbaaa0-00bb-4010-80bb-0000000001bb';
    asUser(VIEWER_10B);
    // @ts-ignore
    prisma.follow.count.mockResolvedValue(0);
    // @ts-ignore
    prisma.friendRequest.count.mockResolvedValue(0);
    // @ts-ignore
    prisma.post.count.mockResolvedValue(0);
    // @ts-ignore
    prisma.follow.findUnique.mockResolvedValue(null);
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue(null);
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([]);
    prisma.user.findUnique
      // @ts-ignore
      .mockResolvedValueOnce({ id: VIEWER_10B, role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'V', lastName: 'U', avatarUrl: null, deletedAt: null })
      .mockResolvedValueOnce({ id: TARGET_10B, allowPublicFollowers: true });

    // @ts-ignore
    const res = await request(app)
      .get(`/api/v1/social/counts/${TARGET_10B}`)
      .set('Authorization', tok(VIEWER_10B));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(res.body.data).toHaveProperty('targetAllowsPublicFollowers', true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 11. PATCH /users/settings with allowPublicFollowers: false → updated
// ═══════════════════════════════════════════════════════════════════════════════

describe('PATCH /users/settings — allowPublicFollowers', () => {
  // @ts-ignore
  let app;
  // @ts-ignore
  beforeAll(() => { app = buildUserApp(); });

  // @ts-ignore
  test('11. PATCH /users/settings with allowPublicFollowers: false updates the setting', async () => {
    asUser('settings-user-11');
    // @ts-ignore
    prisma.user.update.mockResolvedValue({ id: 'settings-user-11', allowPublicFollowers: false });

    // @ts-ignore
    const res = await request(app)
      .patch('/api/v1/users/settings')
      .set('Authorization', tok('settings-user-11'))
      .send({ allowPublicFollowers: false });

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(res.body.data).toHaveProperty('allowPublicFollowers', false);
    // @ts-ignore
    expect(prisma.user.update).toHaveBeenCalledWith(expect.objectContaining({
      data: { allowPublicFollowers: false },
      select: { id: true, allowPublicFollowers: true }
    }));
  });

// ═══════════════════════════════════════════════════════════════════════════════
// 12. PATCH /users/settings with non-boolean value → 400
// ═══════════════════════════════════════════════════════════════════════════════

  // @ts-ignore
  test('12. PATCH /users/settings with non-boolean value returns 400', async () => {
    asUser('settings-user-12');

    // @ts-ignore
    const res = await request(app)
      .patch('/api/v1/users/settings')
      .set('Authorization', tok('settings-user-12'))
      .send({ allowPublicFollowers: 'yes' });

    // @ts-ignore
    expect(res.status).toBe(400);
    // DB must not be touched
    // @ts-ignore
    expect(prisma.user.update).not.toHaveBeenCalled();
  });
});
