'use strict';
/**
 * Social Friends & Follow Unit Tests
 * ─────────────────────────────────────────────────────────────────────────────
 * Covers GAP-003 (Follow state machine) and GAP-005 (Friend Request state machine)
 * in social.controller.js.
 *
 * All tests use mocked Prisma — no real DB required.
 */

// ─── UUID constants ───────────────────────────────────────────────────────────
// All IDs that appear as :userId route params must be valid UUID v4 to pass
// the SOC-021 validateUserId middleware added in Phase 2C.
const USER_A      = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const USER_B      = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
const USER_C      = 'cccccccc-cccc-4ccc-aaaa-cccccccccccc';
const USER_D      = 'dddddddd-dddd-4ddd-aaaa-dddddddddddd';
const USER_E      = 'eeeeeeee-eeee-4eee-aaaa-eeeeeeeeeeee';
const USER_F      = 'ffffffff-ffff-4fff-aaaa-ffffffffffff';
const SELF_USER   = '5e1f5e1f-5e1f-4e1f-aaaa-5e1f5e1f5e1f';
const SENDER_1    = '00000001-0000-4000-8000-000000000001';
const RECV_1      = '00000001-1111-4111-8111-111111111111';
const SENDER_2    = '00000002-0000-4000-8000-000000000002';
const SENDER_3    = '00000003-0000-4000-8000-000000000003';
const RECV_3      = '00000003-1111-4111-8111-111111111133';
const SENDER_4    = '00000004-0000-4000-8000-000000000004';
const RECV_4      = '00000004-1111-4111-8111-111111111144';
const SENDER_5    = '00000005-0000-4000-8000-000000000005';
const RECV_5      = '00000005-1111-4111-8111-111111111155';
const SENDER_6    = '00000006-0000-4000-8000-000000000006';
const RECV_6      = '00000006-1111-4111-8111-111111111166';
const RECV_ACC    = 'aaaacccc-aaaa-4aaa-aaaa-aaaaaaaaaccc';
const SENDER_ACC  = 'bbbbcccc-bbbb-4bbb-bbbb-bbbbbbbbccc1';
const ME_REMOVE   = 'ccccdddd-cccc-4ccc-8ccc-ccccccccddd1';
const OTHER_REMOVE = 'ddddeeee-dddd-4ddd-8ddd-ddddddddeed1';
// acceptFriendRequest / rejectFriendRequest — wrong-user path
const WRONG_USER  = 'aaaabbbb-0000-4000-8000-000000000011';
const SENDER_X    = 'aaaabbbb-0000-4000-8000-000000000012';
// rejectFriendRequest paths
const NOT_RECV    = 'aaaabbbb-0000-4000-8000-000000000031';
const SOME_SENDER = 'aaaabbbb-0000-4000-8000-000000000032';
const RECV_REJ    = 'aaaabbbb-0000-4000-8000-000000000033';
const SENDER_REJ  = 'aaaabbbb-0000-4000-8000-000000000034';
// cancelFriendRequest paths
const NOT_SENDER  = 'aaaabbbb-0000-4000-8000-000000000041';
const SOME_RECV   = 'aaaabbbb-0000-4000-8000-000000000042';
const SENDER_CANCEL = 'aaaabbbb-0000-4000-8000-000000000043';
const RECV_CANCEL   = 'aaaabbbb-0000-4000-8000-000000000044';
// follower/following targets (used in GET route params)
const TARGET_USER = 'aaaabbbb-0000-4000-8000-000000000051';
const VIEWER_2    = 'aaaabbbb-0000-4000-8000-000000000052';
// getSocialCounts targets
const TARGET_CNT  = 'aaaabbbb-0000-4000-8000-000000000061';
const TARGET_2    = 'aaaabbbb-0000-4000-8000-000000000062';
const TARGET_3    = 'aaaabbbb-0000-4000-8000-000000000063';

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

const request    = require('supertest');
const express    = require('express');
const cookieParser = require('cookie-parser');
const prisma     = require('../utils/prisma');
const { verifyAccessToken } = require('../utils/jwt');

// ─── App builder ─────────────────────────────────────────────────────────────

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

// ─── Helpers ─────────────────────────────────────────────────────────────────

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

// @ts-ignore
function makeUser(id, firstName) {
  firstName = firstName || 'Other';
  return {
    id, firstName, lastName: 'User', email: `${id}@test.com`,
    avatarUrl: null, role: 'MEMBER', schoolId: null, bio: null,
  };
}

// ─── beforeEach ──────────────────────────────────────────────────────────────

// @ts-ignore
beforeEach(() => {
  // @ts-ignore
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
  prisma.friendRequest.create     = jest.fn().mockResolvedValue({});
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
});

// ═══════════════════════════════════════════════════════════════════════════════
// 1. FOLLOW
// ═══════════════════════════════════════════════════════════════════════════════

// @ts-ignore
describe('Follow', () => {
  // @ts-ignore
  let app;
  // @ts-ignore
  beforeAll(() => { app = buildSocialApp(); });

  // @ts-ignore
  test('followUser — happy path returns { following: true }', async () => {
    asUser(USER_A);
    // Three user.findUnique calls:
    //  1. authenticate middleware
    //  2. inside tx: PUBLIC_USER_SELECT lookup
    //  3. inside tx: { allowPublicFollowers } privacy check
    prisma.user.findUnique
      // @ts-ignore
      .mockResolvedValueOnce({ id: USER_A, role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'Test', lastName: 'User', avatarUrl: null, deletedAt: null })
      .mockResolvedValueOnce(makeUser(USER_B))
      .mockResolvedValueOnce({ id: USER_B, allowPublicFollowers: true });
    // @ts-ignore
    prisma.follow.findUnique.mockResolvedValue(null);
    // @ts-ignore
    prisma.follow.create.mockResolvedValue({ id: 'fol-1' });

    // @ts-ignore
    const res = await request(app)
      .post(`/api/v1/social/follow/${USER_B}`)
      .set('Authorization', tok(USER_A));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(res.body.data.following).toBe(true);
    // @ts-ignore
    expect(prisma.follow.create).toHaveBeenCalledTimes(1);
    // @ts-ignore
    const createData = prisma.follow.create.mock.calls[0][0].data;
    // @ts-ignore
    expect(createData.followerId).toBe(USER_A);
    // @ts-ignore
    expect(createData.followingId).toBe(USER_B);
  });

  // @ts-ignore
  test('followUser — self-follow returns 400', async () => {
    asUser(SELF_USER);

    // @ts-ignore
    const res = await request(app)
      .post(`/api/v1/social/follow/${SELF_USER}`)
      .set('Authorization', tok(SELF_USER));

    // @ts-ignore
    expect(res.status).toBe(400);
    // @ts-ignore
    expect(prisma.follow.create).not.toHaveBeenCalled();
  });

  // @ts-ignore
  test('followUser — already following returns 200 idempotent (no new record)', async () => {
    asUser(USER_C);
    prisma.user.findUnique
      // @ts-ignore
      .mockResolvedValueOnce({ id: USER_C, role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'Test', lastName: 'User', avatarUrl: null, deletedAt: null })
      .mockResolvedValueOnce(makeUser(USER_D))
      .mockResolvedValueOnce({ id: USER_D, allowPublicFollowers: true });
    // @ts-ignore
    prisma.follow.findUnique.mockResolvedValue({ id: 'fol-existing' });

    // @ts-ignore
    const res = await request(app)
      .post(`/api/v1/social/follow/${USER_D}`)
      .set('Authorization', tok(USER_C));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(res.body.data.following).toBe(true);
    // @ts-ignore
    expect(prisma.follow.create).not.toHaveBeenCalled();
  });

  // @ts-ignore
  test('unfollowUser — returns { following: false } (idempotent)', async () => {
    asUser(USER_E);
    // @ts-ignore
    prisma.follow.deleteMany.mockResolvedValue({ count: 1 });

    // @ts-ignore
    const res = await request(app)
      .delete(`/api/v1/social/follow/${USER_F}`)
      .set('Authorization', tok(USER_E));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(res.body.data.following).toBe(false);
    // @ts-ignore
    const deleteWhere = prisma.follow.deleteMany.mock.calls[0][0].where;
    // @ts-ignore
    expect(deleteWhere.followerId).toBe(USER_E);
    // @ts-ignore
    expect(deleteWhere.followingId).toBe(USER_F);
  });

  // @ts-ignore
  test('getFollowers — returns paginated follower list with iFollowThem field', async () => {
    asUser('v1ewer100-0000-4000-8000-000000000071');
    prisma.follow.findMany
      // @ts-ignore
      .mockResolvedValueOnce([
        { id: 'follow-1', followerId: 'follower-a-id', createdAt: new Date(), follower: makeUser('follower-a-id', 'Alice') },
      ])
      .mockResolvedValueOnce([]); // viewer's following set

    // @ts-ignore
    const res = await request(app)
      .get(`/api/v1/social/followers/${TARGET_USER}`)
      .set('Authorization', tok('v1ewer100-0000-4000-8000-000000000071'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(Array.isArray(res.body.data.items)).toBe(true);
    // @ts-ignore
    expect(res.body.data.items[0]).toHaveProperty('iFollowThem');
    // @ts-ignore
    expect(res.body.data.items[0].id).toBe('follower-a-id');
    // @ts-ignore
    expect(res.body.data).toHaveProperty('nextCursor');
    // @ts-ignore
    expect(res.body.data).toHaveProperty('hasMore');
  });

  // @ts-ignore
  test('getFollowing — returns paginated following list', async () => {
    asUser(VIEWER_2);
    // @ts-ignore
    prisma.follow.findMany.mockResolvedValue([
      { id: 'follow-2', followingId: 'other-user-id', createdAt: new Date(), following: makeUser('other-user-id', 'Bob') },
    ]);

    // @ts-ignore
    const res = await request(app)
      .get(`/api/v1/social/following/${VIEWER_2}`)
      .set('Authorization', tok(VIEWER_2));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(Array.isArray(res.body.data.items)).toBe(true);
    // @ts-ignore
    expect(res.body.data.items[0].id).toBe('other-user-id');
    // @ts-ignore
    expect(res.body.data.items[0]).toHaveProperty('followedAt');
    // @ts-ignore
    expect(res.body.data).toHaveProperty('nextCursor');
    // @ts-ignore
    expect(res.body.data).toHaveProperty('hasMore');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 2. FRIEND REQUESTS
// ═══════════════════════════════════════════════════════════════════════════════

// @ts-ignore
describe('Friend Requests', () => {
  // @ts-ignore
  let app;
  // @ts-ignore
  beforeAll(() => { app = buildSocialApp(); });

  // ── sendFriendRequest ─────────────────────────────────────────────────────

  // @ts-ignore
  test('sendFriendRequest — happy path creates PENDING request', async () => {
    asUser(SENDER_1);
    prisma.user.findUnique
      // @ts-ignore
      .mockResolvedValueOnce({ id: SENDER_1, role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'S', lastName: 'D', avatarUrl: null, deletedAt: null })
      .mockResolvedValueOnce(makeUser(RECV_1));
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue(null);
    // @ts-ignore
    prisma.friendRequest.create.mockResolvedValue({ id: 'fr-1', status: 'PENDING', senderId: SENDER_1, receiverId: RECV_1 });

    // @ts-ignore
    const res = await request(app)
      .post(`/api/v1/social/friends/request/${RECV_1}`)
      .set('Authorization', tok(SENDER_1));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(res.body.data.status).toBe('pending');
    // @ts-ignore
    const createData = prisma.friendRequest.create.mock.calls[0][0].data;
    // @ts-ignore
    expect(createData.senderId).toBe(SENDER_1);
    // @ts-ignore
    expect(createData.receiverId).toBe(RECV_1);
  });

  // @ts-ignore
  test('sendFriendRequest — self-request returns 400', async () => {
    asUser(SELF_USER);

    // @ts-ignore
    const res = await request(app)
      .post(`/api/v1/social/friends/request/${SELF_USER}`)
      .set('Authorization', tok(SELF_USER));

    // @ts-ignore
    expect(res.status).toBe(400);
    // @ts-ignore
    expect(prisma.friendRequest.create).not.toHaveBeenCalled();
  });

  // @ts-ignore
  test('sendFriendRequest — user not found returns 404', async () => {
    asUser(SENDER_2);
    prisma.user.findUnique
      // @ts-ignore
      .mockResolvedValueOnce({ id: SENDER_2, role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'S', lastName: 'D', avatarUrl: null, deletedAt: null })
      .mockResolvedValueOnce(null); // target user not found

    // nonexistent-uuid as route param must still be a valid UUID to reach controller
    const NONEXISTENT = 'aaaabbbb-0000-4000-8000-000000000099';
    // @ts-ignore
    const res = await request(app)
      .post(`/api/v1/social/friends/request/${NONEXISTENT}`)
      .set('Authorization', tok(SENDER_2));

    // @ts-ignore
    expect(res.status).toBe(404);
    // @ts-ignore
    expect(prisma.friendRequest.create).not.toHaveBeenCalled();
  });

  // @ts-ignore
  test('sendFriendRequest — already friends returns 400', async () => {
    asUser(SENDER_3);
    prisma.user.findUnique
      // @ts-ignore
      .mockResolvedValueOnce({ id: SENDER_3, role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'S', lastName: 'D', avatarUrl: null, deletedAt: null })
      .mockResolvedValueOnce(makeUser(RECV_3));
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue({
      id: 'fr-existing', status: 'ACCEPTED', senderId: SENDER_3, receiverId: RECV_3,
    });

    // @ts-ignore
    const res = await request(app)
      .post(`/api/v1/social/friends/request/${RECV_3}`)
      .set('Authorization', tok(SENDER_3));

    // @ts-ignore
    expect(res.status).toBe(400);
    // @ts-ignore
    expect(res.body.message).toMatch(/already friends/i);
  });

  // @ts-ignore
  test('sendFriendRequest — already sent (PENDING) returns 400', async () => {
    asUser(SENDER_4);
    prisma.user.findUnique
      // @ts-ignore
      .mockResolvedValueOnce({ id: SENDER_4, role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'S', lastName: 'D', avatarUrl: null, deletedAt: null })
      .mockResolvedValueOnce(makeUser(RECV_4));
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue({
      id: 'fr-pending', status: 'PENDING', senderId: SENDER_4, receiverId: RECV_4,
    });

    // @ts-ignore
    const res = await request(app)
      .post(`/api/v1/social/friends/request/${RECV_4}`)
      .set('Authorization', tok(SENDER_4));

    // @ts-ignore
    expect(res.status).toBe(400);
    // @ts-ignore
    expect(res.body.message).toMatch(/already sent/i);
  });

  // @ts-ignore
  test('sendFriendRequest — re-send after rejection updates existing record', async () => {
    asUser(SENDER_5);
    prisma.user.findUnique
      // @ts-ignore
      .mockResolvedValueOnce({ id: SENDER_5, role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'S', lastName: 'D', avatarUrl: null, deletedAt: null })
      .mockResolvedValueOnce(makeUser(RECV_5));
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue({
      id: 'fr-rejected', status: 'REJECTED', senderId: SENDER_5, receiverId: RECV_5,
    });
    // @ts-ignore
    prisma.friendRequest.update.mockResolvedValue({ id: 'fr-rejected', status: 'PENDING' });

    // @ts-ignore
    const res = await request(app)
      .post(`/api/v1/social/friends/request/${RECV_5}`)
      .set('Authorization', tok(SENDER_5));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(res.body.data.status).toBe('pending');
    // @ts-ignore
    expect(prisma.friendRequest.update).toHaveBeenCalledTimes(1);
    // @ts-ignore
    expect(prisma.friendRequest.create).not.toHaveBeenCalled();
    // @ts-ignore
    const updateData = prisma.friendRequest.update.mock.calls[0][0].data;
    // @ts-ignore
    expect(updateData.status).toBe('PENDING');
  });

  // @ts-ignore
  test('sendFriendRequest — auto-accepts when receiver already sent a request', async () => {
    asUser(SENDER_6);
    prisma.user.findUnique
      // @ts-ignore
      .mockResolvedValueOnce({ id: SENDER_6, role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'S', lastName: 'D', avatarUrl: null, deletedAt: null })
      .mockResolvedValueOnce(makeUser(RECV_6));
    prisma.friendRequest.findFirst
      // @ts-ignore
      .mockResolvedValueOnce({
        id: 'fr-theirs', status: 'PENDING', senderId: RECV_6, receiverId: SENDER_6,
      })
      .mockResolvedValueOnce({
        id: 'fr-theirs', status: 'PENDING', senderId: RECV_6, receiverId: SENDER_6,
      });
    // @ts-ignore
    prisma.friendRequest.update.mockResolvedValue({ id: 'fr-theirs', status: 'ACCEPTED' });
    // @ts-ignore
    prisma.follow.upsert.mockResolvedValue({});

    // @ts-ignore
    const res = await request(app)
      .post(`/api/v1/social/friends/request/${RECV_6}`)
      .set('Authorization', tok(SENDER_6));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(res.body.data.status).toBe('accepted');
  });

  // ── acceptFriendRequest ───────────────────────────────────────────────────

  // @ts-ignore
  test('acceptFriendRequest — only receiver can accept (non-receiver gets 404)', async () => {
    asUser(WRONG_USER);
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue(null);

    // @ts-ignore
    const res = await request(app)
      .post(`/api/v1/social/friends/accept/${SENDER_X}`)
      .set('Authorization', tok(WRONG_USER));

    // @ts-ignore
    expect(res.status).toBe(404);
  });

  // @ts-ignore
  test('acceptFriendRequest — success sets ACCEPTED and auto-follows both users', async () => {
    asUser(RECV_ACC);
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue({
      id: 'fr-accept', status: 'PENDING', senderId: SENDER_ACC, receiverId: RECV_ACC,
    });
    // @ts-ignore
    prisma.friendRequest.update.mockResolvedValue({ id: 'fr-accept', status: 'ACCEPTED' });
    // @ts-ignore
    prisma.follow.upsert.mockResolvedValue({});

    // @ts-ignore
    const res = await request(app)
      .post(`/api/v1/social/friends/accept/${SENDER_ACC}`)
      .set('Authorization', tok(RECV_ACC));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(res.body.data.status).toBe('accepted');
    // @ts-ignore
    expect(prisma.follow.upsert).toHaveBeenCalledTimes(2);
    // @ts-ignore
    const upsertCalls = prisma.follow.upsert.mock.calls.map(c => c[0].create);
    // @ts-ignore
    const followerIds = upsertCalls.map(d => d.followerId).sort();
    // @ts-ignore
    expect(followerIds).toContain(RECV_ACC);
    // @ts-ignore
    expect(followerIds).toContain(SENDER_ACC);
  });

  // ── rejectFriendRequest ───────────────────────────────────────────────────

  // @ts-ignore
  test('rejectFriendRequest — non-receiver gets 404', async () => {
    asUser(NOT_RECV);
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue(null);

    // @ts-ignore
    const res = await request(app)
      .post(`/api/v1/social/friends/reject/${SOME_SENDER}`)
      .set('Authorization', tok(NOT_RECV));

    // @ts-ignore
    expect(res.status).toBe(404);
  });

  // @ts-ignore
  test('rejectFriendRequest — success sets REJECTED status', async () => {
    asUser(RECV_REJ);
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue({
      id: 'fr-rej', status: 'PENDING', senderId: SENDER_REJ, receiverId: RECV_REJ,
    });
    // @ts-ignore
    prisma.friendRequest.update.mockResolvedValue({ id: 'fr-rej', status: 'REJECTED' });

    // @ts-ignore
    const res = await request(app)
      .post(`/api/v1/social/friends/reject/${SENDER_REJ}`)
      .set('Authorization', tok(RECV_REJ));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(res.body.data.status).toBe('rejected');
    // @ts-ignore
    const updateData = prisma.friendRequest.update.mock.calls[0][0].data;
    // @ts-ignore
    expect(updateData.status).toBe('REJECTED');
  });

  // ── cancelFriendRequest ───────────────────────────────────────────────────

  // @ts-ignore
  test('cancelFriendRequest — non-sender gets 404', async () => {
    asUser(NOT_SENDER);
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue(null);

    // @ts-ignore
    const res = await request(app)
      .delete(`/api/v1/social/friends/request/${SOME_RECV}`)
      .set('Authorization', tok(NOT_SENDER));

    // @ts-ignore
    expect(res.status).toBe(404);
  });

  // @ts-ignore
  test('cancelFriendRequest — sender can cancel their own PENDING request', async () => {
    asUser(SENDER_CANCEL);
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue({
      id: 'fr-cancel', status: 'PENDING', senderId: SENDER_CANCEL, receiverId: RECV_CANCEL,
    });
    // @ts-ignore
    prisma.friendRequest.delete.mockResolvedValue({});

    // @ts-ignore
    const res = await request(app)
      .delete(`/api/v1/social/friends/request/${RECV_CANCEL}`)
      .set('Authorization', tok(SENDER_CANCEL));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(prisma.friendRequest.delete).toHaveBeenCalledTimes(1);
    // @ts-ignore
    const deleteWhere = prisma.friendRequest.delete.mock.calls[0][0].where;
    // @ts-ignore
    expect(deleteWhere.id).toBe('fr-cancel');
  });

  // ── removeFriend ──────────────────────────────────────────────────────────

  // @ts-ignore
  test('removeFriend — deletes ACCEPTED friend request record', async () => {
    asUser(ME_REMOVE);
    // @ts-ignore
    prisma.friendRequest.deleteMany.mockResolvedValue({ count: 1 });

    // @ts-ignore
    const res = await request(app)
      .delete(`/api/v1/social/friends/${OTHER_REMOVE}`)
      .set('Authorization', tok(ME_REMOVE));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    const deleteWhere = prisma.friendRequest.deleteMany.mock.calls[0][0].where;
    // @ts-ignore
    expect(deleteWhere.status).toBe('ACCEPTED');
    // @ts-ignore
    expect(deleteWhere.OR).toEqual(expect.arrayContaining([
      // @ts-ignore
      expect.objectContaining({ senderId: ME_REMOVE, receiverId: OTHER_REMOVE }),
      // @ts-ignore
      expect.objectContaining({ senderId: OTHER_REMOVE, receiverId: ME_REMOVE }),
    ]));
  });

  // ── getFriends ────────────────────────────────────────────────────────────

  // @ts-ignore
  test('getFriends — returns accepted friends list (paginated envelope)', async () => {
    asUser('me-fr1ends-0000-4000-8000-000000000081');
    const ME_FR = 'me-fr1ends-0000-4000-8000-000000000081';
    const FRIEND_A = 'fr1end-a00-0000-4000-8000-000000000082';
    const FRIEND_B = 'fr1end-b00-0000-4000-8000-000000000083';
    const sender = makeUser(FRIEND_A, 'Alice');
    const receiver = makeUser(FRIEND_B, 'Bob');
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([
      { id: 'fr-a1', status: 'ACCEPTED', senderId: ME_FR, receiverId: FRIEND_B, updatedAt: new Date(), sender: makeUser(ME_FR, 'Me'), receiver },
      { id: 'fr-a2', status: 'ACCEPTED', senderId: FRIEND_A, receiverId: ME_FR, updatedAt: new Date(), sender, receiver: makeUser(ME_FR, 'Me') },
    ]);

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/friends')
      .set('Authorization', tok(ME_FR));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(Array.isArray(res.body.data.items)).toBe(true);
    // @ts-ignore
    expect(res.body.data.items.length).toBe(2);
    // @ts-ignore
    expect(res.body.data).toHaveProperty('nextCursor');
    // @ts-ignore
    expect(res.body.data).toHaveProperty('hasMore');
    // @ts-ignore
    const ids = res.body.data.items.map(f => f.id).sort();
    // @ts-ignore
    expect(ids).toContain(FRIEND_A);
    // @ts-ignore
    expect(ids).toContain(FRIEND_B);
  });

  // ── getIncomingRequests ───────────────────────────────────────────────────

  // @ts-ignore
  test('getIncomingRequests — returns shape { requestId, user, sentAt } (paginated envelope)', async () => {
    asUser('me-1ncom1ng-0000-4000-8000-000000000091');
    const STRANGER_1 = 'stranger100-0000-4000-8000-000000000092';
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([
      { id: 'fr-inc-1', status: 'PENDING', receiverId: 'me-1ncom1ng-0000-4000-8000-000000000091', senderId: STRANGER_1, createdAt: new Date(), updatedAt: new Date(), sender: makeUser(STRANGER_1, 'Stranger') },
    ]);

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/friends/requests')
      .set('Authorization', tok('me-1ncom1ng-0000-4000-8000-000000000091'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(Array.isArray(res.body.data.items)).toBe(true);
    const item = res.body.data.items[0];
    // @ts-ignore
    expect(item).toHaveProperty('requestId', 'fr-inc-1');
    // @ts-ignore
    expect(item).toHaveProperty('user');
    // @ts-ignore
    expect(item).toHaveProperty('sentAt');
    // @ts-ignore
    expect(item.user.id).toBe(STRANGER_1);
  });

  // ── getSentRequests ───────────────────────────────────────────────────────

  // @ts-ignore
  test('getSentRequests — returns shape { requestId, user, sentAt } (paginated envelope)', async () => {
    asUser('me-sent1234-0000-4000-8000-000000000101');
    const TARGET_SENT = 'target-sent-0000-4000-8000-000000000102';
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([
      { id: 'fr-sent-1', status: 'PENDING', senderId: 'me-sent1234-0000-4000-8000-000000000101', receiverId: TARGET_SENT, createdAt: new Date(), updatedAt: new Date(), receiver: makeUser(TARGET_SENT, 'Target') },
    ]);

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/friends/requests/sent')
      .set('Authorization', tok('me-sent1234-0000-4000-8000-000000000101'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(Array.isArray(res.body.data.items)).toBe(true);
    const item = res.body.data.items[0];
    // @ts-ignore
    expect(item).toHaveProperty('requestId', 'fr-sent-1');
    // @ts-ignore
    expect(item).toHaveProperty('user');
    // @ts-ignore
    expect(item.user.id).toBe(TARGET_SENT);
  });

  // ── getSocialCounts — friendStatus field ──────────────────────────────────

  // @ts-ignore
  test('getSocialCounts — returns friendStatus "friends" when ACCEPTED', async () => {
    const COUNTER_1 = 'c0unter100-0000-4000-8000-000000000111';
    asUser(COUNTER_1);
    // @ts-ignore
    prisma.follow.count.mockResolvedValue(5);
    // @ts-ignore
    prisma.friendRequest.count.mockResolvedValue(3);
    // @ts-ignore
    prisma.follow.findUnique.mockResolvedValue({ id: 'fol-x' });
    prisma.friendRequest.findFirst
      // @ts-ignore
      .mockResolvedValueOnce({ id: 'fr-x', status: 'ACCEPTED', senderId: COUNTER_1, receiverId: TARGET_CNT })
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([]);

    // @ts-ignore
    const res = await request(app)
      .get(`/api/v1/social/counts/${TARGET_CNT}`)
      .set('Authorization', tok(COUNTER_1));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(res.body.data).toHaveProperty('friendStatus', 'friends');
    // @ts-ignore
    expect(res.body.data).toHaveProperty('followers');
    // @ts-ignore
    expect(res.body.data).toHaveProperty('following');
    // @ts-ignore
    expect(res.body.data).toHaveProperty('isFollowing');
  });

  // @ts-ignore
  test('getSocialCounts — returns friendStatus "pending_sent" when I sent request', async () => {
    const COUNTER_2 = 'c0unter200-0000-4000-8000-000000000112';
    asUser(COUNTER_2);
    // @ts-ignore
    prisma.follow.count.mockResolvedValue(0);
    // @ts-ignore
    prisma.friendRequest.count.mockResolvedValue(0);
    // @ts-ignore
    prisma.follow.findUnique.mockResolvedValue(null);
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValueOnce({
      id: 'fr-pending', status: 'PENDING', senderId: COUNTER_2, receiverId: TARGET_2,
    });
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([]);

    // @ts-ignore
    const res = await request(app)
      .get(`/api/v1/social/counts/${TARGET_2}`)
      .set('Authorization', tok(COUNTER_2));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(res.body.data.friendStatus).toBe('pending_sent');
  });

  // @ts-ignore
  test('getSocialCounts — returns friendStatus "pending_received" when they sent request', async () => {
    const COUNTER_3 = 'c0unter300-0000-4000-8000-000000000113';
    asUser(COUNTER_3);
    // @ts-ignore
    prisma.follow.count.mockResolvedValue(0);
    // @ts-ignore
    prisma.friendRequest.count.mockResolvedValue(0);
    // @ts-ignore
    prisma.follow.findUnique.mockResolvedValue(null);
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValueOnce({
      id: 'fr-theirpend', status: 'PENDING', senderId: TARGET_3, receiverId: COUNTER_3,
    });
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([]);

    // @ts-ignore
    const res = await request(app)
      .get(`/api/v1/social/counts/${TARGET_3}`)
      .set('Authorization', tok(COUNTER_3));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(res.body.data.friendStatus).toBe('pending_received');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// MF-002 — Block enforcement in searchUsers
// ═══════════════════════════════════════════════════════════════════════════════

// @ts-ignore
describe('Block enforcement — searchUsers', () => {
  // @ts-ignore
  let app;
  // @ts-ignore
  beforeAll(() => { app = buildSocialApp(); });

  // @ts-ignore
  function makeUserResult(id, firstName) {
    return {
      id, firstName, lastName: 'User', email: `${id}@example.com`,
      avatarUrl: null, role: 'MEMBER', schoolId: null, bio: null,
      username: id,
    };
  }

  // @ts-ignore
  test('searchUsers — no blocks: returns matching users', async () => {
    asUser('searcher-1');
    const alice = makeUserResult('alice-id', 'Alice');
    // @ts-ignore
    prisma.user.findMany.mockResolvedValue([alice]);
    // @ts-ignore
    prisma.userBlock.findMany.mockResolvedValue([]);
    // @ts-ignore
    prisma.follow.findMany.mockResolvedValue([]);
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([]);

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/search?q=Alice')
      .set('Authorization', tok('searcher-1'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(Array.isArray(res.body.data)).toBe(true);
    // @ts-ignore
    expect(prisma.userBlock.findMany).toHaveBeenCalledWith(
      // @ts-ignore
      expect.objectContaining({
        where: { OR: [{ blockerId: 'searcher-1' }, { blockedId: 'searcher-1' }] }
      })
    );
    // @ts-ignore
    expect(prisma.user.findMany).toHaveBeenCalledTimes(1);
  });

  // @ts-ignore
  test('searchUsers — requester blocked target: target excluded from results', async () => {
    asUser('searcher-2');
    // @ts-ignore
    prisma.userBlock.findMany.mockResolvedValue([
      { blockerId: 'searcher-2', blockedId: 'blocked-user-id' }
    ]);
    // @ts-ignore
    prisma.user.findMany.mockResolvedValue([]);
    // @ts-ignore
    prisma.follow.findMany.mockResolvedValue([]);
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([]);

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/search?q=blocked')
      .set('Authorization', tok('searcher-2'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    const whereArg = prisma.user.findMany.mock.calls[0][0].where;
    // @ts-ignore
    expect(whereArg).toHaveProperty('NOT');
    // @ts-ignore
    expect(whereArg.NOT).toMatchObject({ id: { in: ['blocked-user-id'] } });
  });

  // @ts-ignore
  test('searchUsers — target blocked requester: target excluded from results', async () => {
    asUser('searcher-3');
    // @ts-ignore
    prisma.userBlock.findMany.mockResolvedValue([
      { blockerId: 'blocking-user-id', blockedId: 'searcher-3' }
    ]);
    // @ts-ignore
    prisma.user.findMany.mockResolvedValue([]);
    // @ts-ignore
    prisma.follow.findMany.mockResolvedValue([]);
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([]);

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/search?q=blocking')
      .set('Authorization', tok('searcher-3'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    const whereArg = prisma.user.findMany.mock.calls[0][0].where;
    // @ts-ignore
    expect(whereArg).toHaveProperty('NOT');
    // @ts-ignore
    expect(whereArg.NOT).toMatchObject({ id: { in: ['blocking-user-id'] } });
  });

  // @ts-ignore
  test('searchUsers — multiple blocks: all excluded', async () => {
    asUser('searcher-4');
    // @ts-ignore
    prisma.userBlock.findMany.mockResolvedValue([
      { blockerId: 'searcher-4',  blockedId: 'blocked-a' },
      { blockerId: 'blocking-b',  blockedId: 'searcher-4' },
    ]);
    // @ts-ignore
    prisma.user.findMany.mockResolvedValue([]);
    // @ts-ignore
    prisma.follow.findMany.mockResolvedValue([]);
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([]);

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/search?q=test')
      .set('Authorization', tok('searcher-4'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    const whereArg = prisma.user.findMany.mock.calls[0][0].where;
    // @ts-ignore
    expect(whereArg.NOT.id.in).toEqual(expect.arrayContaining(['blocked-a', 'blocking-b']));
    // @ts-ignore
    expect(whereArg.NOT.id.in).toHaveLength(2);
  });

  // @ts-ignore
  test('searchUsers — short query: returns empty without hitting DB', async () => {
    asUser('searcher-5');

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/search?q=a')
      .set('Authorization', tok('searcher-5'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(res.body.data).toEqual([]);
    // @ts-ignore
    expect(prisma.userBlock.findMany).not.toHaveBeenCalled();
    // @ts-ignore
    expect(prisma.user.findMany).not.toHaveBeenCalled();
  });
});
