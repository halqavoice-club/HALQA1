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

// @ts-ignore
jest.mock('../utils/prisma');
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
    asUser('follower-1');
    // Auth user findUnique (first call) + target user findUnique (second call, inside tx)
    prisma.user.findUnique
      // @ts-ignore
      .mockResolvedValueOnce({ id: 'follower-1', role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'A', lastName: 'U', avatarUrl: null, deletedAt: null })
      .mockResolvedValueOnce({ id: 'target-1', firstName: 'B', lastName: 'U', avatarUrl: null, role: 'MEMBER', bio: null, allowPublicFollowers: true });

    // No block, not already following
    // @ts-ignore
    prisma.userBlock.findFirst.mockResolvedValue(null);
    // @ts-ignore
    prisma.follow.findUnique.mockResolvedValue(null);

    // @ts-ignore
    const res = await request(app)
      .post('/api/v1/social/follow/target-1')
      .set('Authorization', tok('follower-1'));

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
    asUser('follower-2');
    prisma.user.findUnique
      // @ts-ignore
      .mockResolvedValueOnce({ id: 'follower-2', role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'A', lastName: 'U', avatarUrl: null, deletedAt: null })
      .mockResolvedValueOnce({ id: 'target-2', firstName: 'B', lastName: 'U', avatarUrl: null, role: 'MEMBER', bio: null, allowPublicFollowers: false });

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
      .post('/api/v1/social/follow/target-2')
      .set('Authorization', tok('follower-2'));

    // @ts-ignore
    expect(res.status).toBe(403);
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
    asUser('follower-3');
    prisma.user.findUnique
      // @ts-ignore
      .mockResolvedValueOnce({ id: 'follower-3', role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'A', lastName: 'U', avatarUrl: null, deletedAt: null })
      .mockResolvedValueOnce({ id: 'target-3', firstName: 'B', lastName: 'U', avatarUrl: null, role: 'MEMBER', bio: null, allowPublicFollowers: false });

    // No block
    // @ts-ignore
    prisma.userBlock.findFirst.mockResolvedValue(null);
    // Not already following
    // @ts-ignore
    prisma.follow.findUnique.mockResolvedValue(null);
    // They ARE friends
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue({ id: 'fr-3', status: 'ACCEPTED', senderId: 'follower-3', receiverId: 'target-3' });

    // @ts-ignore
    const res = await request(app)
      .post('/api/v1/social/follow/target-3')
      .set('Authorization', tok('follower-3'));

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
    asUser('sender-4');
    prisma.user.findUnique
      // @ts-ignore
      .mockResolvedValueOnce({ id: 'sender-4', role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'S', lastName: 'U', avatarUrl: null, deletedAt: null })
      // receiver inside tx
      .mockResolvedValueOnce({ id: 'recv-4', firstName: 'R', lastName: 'U', avatarUrl: null, role: 'MEMBER', bio: null })
      // targetUserSettings inside tx
      .mockResolvedValueOnce({ id: 'recv-4', allowPublicFollowers: true });

    // No block, no existing request
    // @ts-ignore
    prisma.userBlock.findFirst.mockResolvedValue(null);
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue(null);
    // @ts-ignore
    prisma.friendRequest.create.mockResolvedValue({ id: 'fr-4', status: 'PENDING' });

    // @ts-ignore
    const res = await request(app)
      .post('/api/v1/social/friends/request/recv-4')
      .set('Authorization', tok('sender-4'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // follow.upsert should have been called once for the auto-follow
    // @ts-ignore
    expect(prisma.follow.upsert).toHaveBeenCalledTimes(1);
    // @ts-ignore
    expect(prisma.follow.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ followerId: 'sender-4', followingId: 'recv-4' })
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
    asUser('sender-5');
    prisma.user.findUnique
      // @ts-ignore
      .mockResolvedValueOnce({ id: 'sender-5', role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'S', lastName: 'U', avatarUrl: null, deletedAt: null })
      // receiver inside tx
      .mockResolvedValueOnce({ id: 'recv-5', firstName: 'R', lastName: 'U', avatarUrl: null, role: 'MEMBER', bio: null })
      // targetUserSettings inside tx
      .mockResolvedValueOnce({ id: 'recv-5', allowPublicFollowers: false });

    // No block, no existing request
    // @ts-ignore
    prisma.userBlock.findFirst.mockResolvedValue(null);
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue(null);
    // @ts-ignore
    prisma.friendRequest.create.mockResolvedValue({ id: 'fr-5', status: 'PENDING' });

    // @ts-ignore
    const res = await request(app)
      .post('/api/v1/social/friends/request/recv-5')
      .set('Authorization', tok('sender-5'));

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
    asUser('recv-6');
    // Pending request exists
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue({ id: 'fr-6', status: 'PENDING', senderId: 'sender-6', receiverId: 'recv-6' });
    // @ts-ignore
    prisma.friendRequest.update.mockResolvedValue({ id: 'fr-6', status: 'REJECTED' });

    // @ts-ignore
    const res = await request(app)
      .post('/api/v1/social/friends/reject/sender-6')
      .set('Authorization', tok('recv-6'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // PASS: no follow deletion
    // @ts-ignore
    expect(prisma.follow.deleteMany).not.toHaveBeenCalled();
    // @ts-ignore
    expect(prisma.follow.delete).toBeUndefined();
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
    asUser('sender-7');
    // Pending request exists (sent by this user)
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue({ id: 'fr-7', status: 'PENDING', senderId: 'sender-7', receiverId: 'recv-7' });
    // @ts-ignore
    prisma.friendRequest.delete.mockResolvedValue({ id: 'fr-7' });

    // @ts-ignore
    const res = await request(app)
      .delete('/api/v1/social/friends/request/recv-7')
      .set('Authorization', tok('sender-7'));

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
    asUser('recv-8');
    // Pending request exists
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue({ id: 'fr-8', status: 'PENDING', senderId: 'sender-8', receiverId: 'recv-8' });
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
      .post('/api/v1/social/friends/accept/sender-8')
      .set('Authorization', tok('recv-8'));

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
    asUser('blocker-9');
    prisma.user.findUnique
      // @ts-ignore
      .mockResolvedValueOnce({ id: 'blocker-9', role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'B', lastName: 'U', avatarUrl: null, deletedAt: null })
      .mockResolvedValueOnce({ id: 'blocked-9', firstName: 'T', lastName: 'U', avatarUrl: null, role: 'MEMBER', deletedAt: null });

    // @ts-ignore
    prisma.userBlock.upsert.mockResolvedValue({});
    // @ts-ignore
    prisma.follow.deleteMany.mockResolvedValue({ count: 2 });
    // @ts-ignore
    prisma.friendRequest.deleteMany.mockResolvedValue({ count: 1 });

    // @ts-ignore
    const res = await request(app)
      .post('/api/v1/social/block/blocked-9')
      .set('Authorization', tok('blocker-9'));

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
    asUser('viewer-10');
    // follow.count calls
    // @ts-ignore
    prisma.follow.count.mockResolvedValue(5);
    // @ts-ignore
    prisma.friendRequest.count.mockResolvedValue(3);
    // @ts-ignore
    prisma.post.count.mockResolvedValue(10);
    // follow.findUnique for isFollowing
    // @ts-ignore
    prisma.follow.findUnique.mockResolvedValue(null);
    // friendRequest.findFirst for friendStatus
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue(null);
    // findMany for mutual friends
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([]);
    // user.findUnique for targetUserSettings (allowPublicFollowers)
    // This is the LAST user.findUnique call in getSocialCounts
    prisma.user.findUnique
      // @ts-ignore
      .mockResolvedValueOnce({ id: 'viewer-10', role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'V', lastName: 'U', avatarUrl: null, deletedAt: null })
      // targetUserSettings
      .mockResolvedValueOnce({ id: 'target-10', allowPublicFollowers: false });

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/counts/target-10')
      .set('Authorization', tok('viewer-10'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(res.body.data).toHaveProperty('targetAllowsPublicFollowers', false);
    // @ts-ignore
    expect(typeof res.body.data.targetAllowsPublicFollowers).toBe('boolean');
  });

  // @ts-ignore
  test('10b. getSocialCounts includes targetAllowsPublicFollowers = true when enabled', async () => {
    asUser('viewer-10b');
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
      .mockResolvedValueOnce({ id: 'viewer-10b', role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'V', lastName: 'U', avatarUrl: null, deletedAt: null })
      .mockResolvedValueOnce({ id: 'target-10b', allowPublicFollowers: true });

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/counts/target-10b')
      .set('Authorization', tok('viewer-10b'));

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
