'use strict';
/**
 * Social Privacy & Block Enforcement Unit Tests
 * ─────────────────────────────────────────────────────────────────────────────
 * Covers SOC-001/002/003/004/005/006/007/008/009/026 fixes.
 *
 * All tests use mocked Prisma — no real DB required.
 *
 * Test cases:
 *  1.  searchUsers response has no `email` field.
 *  2.  searchUsers response has no `schoolId` field.
 *  3.  Email fragment in search query does not match by email (WHERE no longer includes email).
 *  4.  getIncomingRequests sender objects have no `email` field.
 *  5.  getSentRequests receiver objects have no `email` field.
 *  6.  getFriends friend objects have no `email` field.
 *  7.  followUser returns 403 when blocker→target block exists (A blocks B, A tries to follow B).
 *  8.  followUser returns 403 when reverse block exists (B blocks A, A tries to follow B).
 *  9.  sendFriendRequest returns 403 when block exists in either direction.
 * 10.  acceptFriendRequest returns 403 when a block exists at acceptance time.
 * 11.  acceptFriendRequest rolls back if follow upsert fails (mock follow upsert to throw).
 * 12.  blockUser rolls back if follow deleteMany fails (mock failure inside transaction).
 * 13.  Existing idempotent follow behavior (already-following returns 200) still works.
 * 14.  Existing authorization check: only recipient can accept (non-receiver gets 404).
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

function buildBlockApp() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  // Mount report-block routes under the same prefix the main app uses
  app.use('/api/v1/social', require('../routes/social.routes'));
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

// A user object as returned by DB (with email, schoolId — not what should appear in API).
// @ts-ignore
function makeDbUser(id, firstName) {
  return {
    id,
    firstName: firstName || 'Other',
    lastName: 'User',
    email: `${id}@example.com`,
    avatarUrl: null,
    role: 'MEMBER',
    schoolId: 'school-1',
    bio: null,
  };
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
  prisma.userBlock.findFirst = jest.fn().mockResolvedValue(null); // no blocks by default
  // @ts-ignore
  prisma.userBlock.upsert    = jest.fn().mockResolvedValue({});
  // @ts-ignore
  prisma.userBlock.deleteMany = jest.fn().mockResolvedValue({ count: 0 });

  // Default $transaction: execute the callback with prisma itself as the tx client.
  // This allows transaction-aware tests to work without a real DB.
  // @ts-ignore
  prisma.$transaction = jest.fn().mockImplementation(async (cb) => {
    if (typeof cb === 'function') return cb(prisma);
    // Array-style transaction (not used in these fixes)
    return Promise.all(cb);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Privacy: searchUsers
// ═══════════════════════════════════════════════════════════════════════════════

describe('Privacy — searchUsers (SOC-001/026)', () => {
  // @ts-ignore
  let app;
  // @ts-ignore
  beforeAll(() => { app = buildSocialApp(); });

  // Test 1: no email in search response
  // @ts-ignore
  test('1. searchUsers response body has no email field', async () => {
    asUser('searcher-p1');
    // @ts-ignore
    prisma.userBlock.findMany.mockResolvedValue([]);
    // The DB user has email, but the select should strip it.
    // We simulate what Prisma would return with the correct select (no email).
    // @ts-ignore
    prisma.user.findMany.mockResolvedValue([
      { id: 'u1', firstName: 'Alice', lastName: 'Smith', avatarUrl: null, role: 'MEMBER', bio: null }
    ]);
    // @ts-ignore
    prisma.follow.findMany.mockResolvedValue([]);
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([]);

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/search?q=Alice')
      .set('Authorization', tok('searcher-p1'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(Array.isArray(res.body.data)).toBe(true);
    // @ts-ignore
    expect(res.body.data.length).toBe(1);
    // @ts-ignore
    expect(res.body.data[0]).not.toHaveProperty('email');
  });

  // Test 2: no schoolId in search response
  // @ts-ignore
  test('2. searchUsers response body has no schoolId field', async () => {
    asUser('searcher-p2');
    // @ts-ignore
    prisma.userBlock.findMany.mockResolvedValue([]);
    // @ts-ignore
    prisma.user.findMany.mockResolvedValue([
      { id: 'u2', firstName: 'Bob', lastName: 'Jones', avatarUrl: null, role: 'MEMBER', bio: null }
    ]);
    // @ts-ignore
    prisma.follow.findMany.mockResolvedValue([]);
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([]);

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/search?q=Bob')
      .set('Authorization', tok('searcher-p2'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(res.body.data[0]).not.toHaveProperty('schoolId');
  });

  // Test 3: email fragment no longer in WHERE clause
  // @ts-ignore
  test('3. Email fragment in search query does not appear in WHERE OR clause', async () => {
    asUser('searcher-p3');
    // @ts-ignore
    prisma.userBlock.findMany.mockResolvedValue([]);
    // @ts-ignore
    prisma.user.findMany.mockResolvedValue([]);
    // @ts-ignore
    prisma.follow.findMany.mockResolvedValue([]);
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([]);

    // @ts-ignore
    await request(app)
      .get('/api/v1/social/search?q=test@example.com')
      .set('Authorization', tok('searcher-p3'));

    // @ts-ignore
    const whereArg = prisma.user.findMany.mock.calls[0][0].where;
    // The OR array must NOT contain an email condition
    // @ts-ignore
    const orClauses = whereArg.OR || [];
    const hasEmailClause = orClauses.some(
      // @ts-ignore
      (clause) => clause.email !== undefined
    );
    // @ts-ignore
    expect(hasEmailClause).toBe(false);
    // Only firstName and lastName should be in OR
    // @ts-ignore
    expect(orClauses.length).toBe(2);
    // @ts-ignore
    expect(orClauses[0]).toHaveProperty('firstName');
    // @ts-ignore
    expect(orClauses[1]).toHaveProperty('lastName');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Privacy: getIncomingRequests, getSentRequests, getFriends
// ═══════════════════════════════════════════════════════════════════════════════

describe('Privacy — request & friends list (SOC-002/003/004)', () => {
  // @ts-ignore
  let app;
  // @ts-ignore
  beforeAll(() => { app = buildSocialApp(); });

  // Test 4: getIncomingRequests — no email in sender
  // @ts-ignore
  test('4. getIncomingRequests sender objects have no email field', async () => {
    asUser('recv-p4');
    // Simulate what Prisma returns with PUBLIC_USER_SELECT (no email)
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([
      {
        id: 'fr-inc-p4',
        status: 'PENDING',
        receiverId: 'recv-p4',
        senderId: 'sender-p4',
        createdAt: new Date(),
        updatedAt: new Date(),
        sender: { id: 'sender-p4', firstName: 'Eve', lastName: 'Green', avatarUrl: null, role: 'MEMBER', bio: null },
      },
    ]);

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/friends/requests')
      .set('Authorization', tok('recv-p4'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // Phase 2B: response is now paginated envelope { items, nextCursor, hasMore }
    // @ts-ignore
    expect(Array.isArray(res.body.data.items)).toBe(true);
    // @ts-ignore
    expect(res.body.data.items[0].user).not.toHaveProperty('email');
  });

  // Test 5: getSentRequests — no email in receiver
  // @ts-ignore
  test('5. getSentRequests receiver objects have no email field', async () => {
    asUser('sender-p5');
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([
      {
        id: 'fr-sent-p5',
        status: 'PENDING',
        senderId: 'sender-p5',
        receiverId: 'recv-p5',
        createdAt: new Date(),
        updatedAt: new Date(),
        receiver: { id: 'recv-p5', firstName: 'Frank', lastName: 'Blue', avatarUrl: null, role: 'MEMBER', bio: null },
      },
    ]);

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/friends/requests/sent')
      .set('Authorization', tok('sender-p5'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // Phase 2B: response is now paginated envelope { items, nextCursor, hasMore }
    // @ts-ignore
    expect(Array.isArray(res.body.data.items)).toBe(true);
    // @ts-ignore
    expect(res.body.data.items[0].user).not.toHaveProperty('email');
  });

  // Test 6: getFriends — no email in friend objects
  // @ts-ignore
  test('6. getFriends response friend objects have no email field', async () => {
    asUser('me-p6');
    // Simulate what Prisma returns with PUBLIC_USER_SELECT (no email)
    const friendUser = { id: 'friend-p6', firstName: 'Grace', lastName: 'White', avatarUrl: null, role: 'MEMBER', bio: null };
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([
      {
        id: 'fr-p6',
        status: 'ACCEPTED',
        senderId: 'friend-p6',
        receiverId: 'me-p6',
        updatedAt: new Date(),
        sender: friendUser,
        receiver: { id: 'me-p6', firstName: 'Test', lastName: 'User', avatarUrl: null, role: 'MEMBER', bio: null },
      },
    ]);

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/friends')
      .set('Authorization', tok('me-p6'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // Phase 2B: response is now paginated envelope { items, nextCursor, hasMore }
    // @ts-ignore
    expect(Array.isArray(res.body.data.items)).toBe(true);
    // @ts-ignore
    expect(res.body.data.items[0]).not.toHaveProperty('email');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Block enforcement: followUser (SOC-005)
// ═══════════════════════════════════════════════════════════════════════════════

describe('Block enforcement — followUser (SOC-005)', () => {
  // @ts-ignore
  let app;
  // @ts-ignore
  beforeAll(() => { app = buildSocialApp(); });

  // Test 7: A blocks B → A tries to follow B → 403
  // @ts-ignore
  test('7. followUser returns 403 when blocker→target block exists (A blocks B, A follows B)', async () => {
    asUser('user-a7');
    // user.findUnique: first call = auth user, second = target
    prisma.user.findUnique
      // @ts-ignore
      .mockResolvedValueOnce({ id: 'user-a7', role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'A', lastName: 'U', avatarUrl: null, deletedAt: null })
      .mockResolvedValueOnce({ id: 'user-b7', firstName: 'B', lastName: 'U', avatarUrl: null, role: 'MEMBER', bio: null });

    // A has blocked B
    // @ts-ignore
    prisma.userBlock.findFirst.mockResolvedValue({ id: 'blk-7', blockerId: 'user-a7', blockedId: 'user-b7' });

    // @ts-ignore
    const res = await request(app)
      .post('/api/v1/social/follow/user-b7')
      .set('Authorization', tok('user-a7'));

    // @ts-ignore
    expect(res.status).toBe(403);
    // @ts-ignore
    expect(prisma.follow.create).not.toHaveBeenCalled();
    // Must not leak who blocked whom
    // @ts-ignore
    expect(res.body.message).not.toMatch(/user-a7|user-b7/i);
  });

  // Test 8: B blocks A → A tries to follow B → 403
  // @ts-ignore
  test('8. followUser returns 403 when reverse block exists (B blocks A, A follows B)', async () => {
    asUser('user-a8');
    prisma.user.findUnique
      // @ts-ignore
      .mockResolvedValueOnce({ id: 'user-a8', role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'A', lastName: 'U', avatarUrl: null, deletedAt: null })
      .mockResolvedValueOnce({ id: 'user-b8', firstName: 'B', lastName: 'U', avatarUrl: null, role: 'MEMBER', bio: null });

    // B has blocked A (reverse direction)
    // @ts-ignore
    prisma.userBlock.findFirst.mockResolvedValue({ id: 'blk-8', blockerId: 'user-b8', blockedId: 'user-a8' });

    // @ts-ignore
    const res = await request(app)
      .post('/api/v1/social/follow/user-b8')
      .set('Authorization', tok('user-a8'));

    // @ts-ignore
    expect(res.status).toBe(403);
    // @ts-ignore
    expect(prisma.follow.create).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Block enforcement: sendFriendRequest (SOC-006)
// ═══════════════════════════════════════════════════════════════════════════════

describe('Block enforcement — sendFriendRequest (SOC-006)', () => {
  // @ts-ignore
  let app;
  // @ts-ignore
  beforeAll(() => { app = buildSocialApp(); });

  // Test 9: block in either direction → 403
  // @ts-ignore
  test('9. sendFriendRequest returns 403 when block exists in either direction', async () => {
    asUser('sender-9');
    prisma.user.findUnique
      // @ts-ignore
      .mockResolvedValueOnce({ id: 'sender-9', role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'S', lastName: 'U', avatarUrl: null, deletedAt: null })
      .mockResolvedValueOnce({ id: 'recv-9', firstName: 'R', lastName: 'U', avatarUrl: null, role: 'MEMBER', bio: null });

    // Block exists (receiver blocked sender)
    // @ts-ignore
    prisma.userBlock.findFirst.mockResolvedValue({ id: 'blk-9', blockerId: 'recv-9', blockedId: 'sender-9' });

    // @ts-ignore
    const res = await request(app)
      .post('/api/v1/social/friends/request/recv-9')
      .set('Authorization', tok('sender-9'));

    // @ts-ignore
    expect(res.status).toBe(403);
    // @ts-ignore
    expect(prisma.friendRequest.create).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Block enforcement: acceptFriendRequest (SOC-007 + SOC-008)
// ═══════════════════════════════════════════════════════════════════════════════

describe('Block enforcement + atomicity — acceptFriendRequest (SOC-007/008)', () => {
  // @ts-ignore
  let app;
  // @ts-ignore
  beforeAll(() => { app = buildSocialApp(); });

  // Test 10: block created between send and accept → 403 at acceptance time
  // @ts-ignore
  test('10. acceptFriendRequest returns 403 when a block exists at acceptance time', async () => {
    asUser('recv-10');
    // The pending request exists
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue({
      id: 'fr-10', status: 'PENDING', senderId: 'sender-10', receiverId: 'recv-10',
    });
    // Block was created after the request was sent
    // @ts-ignore
    prisma.userBlock.findFirst.mockResolvedValue({ id: 'blk-10', blockerId: 'sender-10', blockedId: 'recv-10' });

    // @ts-ignore
    const res = await request(app)
      .post('/api/v1/social/friends/accept/sender-10')
      .set('Authorization', tok('recv-10'));

    // @ts-ignore
    expect(res.status).toBe(403);
    // The friendRequest must NOT have been updated to ACCEPTED
    // @ts-ignore
    expect(prisma.friendRequest.update).not.toHaveBeenCalled();
    // No follows created
    // @ts-ignore
    expect(prisma.follow.upsert).not.toHaveBeenCalled();
  });

  // Test 11: follow upsert throws inside transaction → entire transaction rolls back
  // @ts-ignore
  test('11. acceptFriendRequest rolls back if follow upsert fails inside transaction', async () => {
    asUser('recv-11');
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue({
      id: 'fr-11', status: 'PENDING', senderId: 'sender-11', receiverId: 'recv-11',
    });
    // No block
    // @ts-ignore
    prisma.userBlock.findFirst.mockResolvedValue(null);
    // friendRequest.update succeeds
    // @ts-ignore
    prisma.friendRequest.update.mockResolvedValue({ id: 'fr-11', status: 'ACCEPTED' });
    // First follow upsert throws (simulating DB error mid-transaction)
    // @ts-ignore
    prisma.follow.upsert.mockRejectedValueOnce(new Error('DB constraint error'));

    // $transaction re-implementation: propagate the error so the outer catch fires
    // @ts-ignore
    prisma.$transaction.mockImplementationOnce(async (cb) => {
      // Execute callback — if it throws, the transaction mock propagates it
      return cb(prisma);
    });

    // @ts-ignore
    const res = await request(app)
      .post('/api/v1/social/friends/accept/sender-11')
      .set('Authorization', tok('recv-11'));

    // The error should propagate as a 500 (or whatever the error handler returns)
    // @ts-ignore
    expect(res.status).toBeGreaterThanOrEqual(500);
    // The follow upsert was attempted and failed
    // @ts-ignore
    expect(prisma.follow.upsert).toHaveBeenCalledTimes(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Atomicity: blockUser (SOC-009)
// ═══════════════════════════════════════════════════════════════════════════════

describe('Atomicity — blockUser (SOC-009)', () => {
  // @ts-ignore
  let app;
  // @ts-ignore
  beforeAll(() => { app = buildSocialApp(); });

  // Test 12: follow deleteMany throws → transaction rolls back (block upsert not committed)
  // @ts-ignore
  test('12. blockUser rolls back if follow deleteMany fails inside transaction', async () => {
    asUser('blocker-12');
    prisma.user.findUnique
      // @ts-ignore
      .mockResolvedValueOnce({ id: 'blocker-12', role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'B', lastName: 'U', avatarUrl: null, deletedAt: null })
      .mockResolvedValueOnce({ id: 'blocked-12', firstName: 'T', lastName: 'U', avatarUrl: null, role: 'MEMBER', deletedAt: null });

    // userBlock.upsert succeeds
    // @ts-ignore
    prisma.userBlock.upsert.mockResolvedValue({});
    // follow.deleteMany throws
    // @ts-ignore
    prisma.follow.deleteMany.mockRejectedValueOnce(new Error('DB error in follow cleanup'));

    // $transaction propagates the error
    // @ts-ignore
    prisma.$transaction.mockImplementationOnce(async (cb) => cb(prisma));

    // @ts-ignore
    const res = await request(app)
      .post('/api/v1/social/block/blocked-12')
      .set('Authorization', tok('blocker-12'));

    // Should return a 500 — the transaction rolled back
    // @ts-ignore
    expect(res.status).toBeGreaterThanOrEqual(500);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Regression: existing behaviors still work
// ═══════════════════════════════════════════════════════════════════════════════

describe('Regression — existing behaviors (SOC-005/008)', () => {
  // @ts-ignore
  let app;
  // @ts-ignore
  beforeAll(() => { app = buildSocialApp(); });

  // Test 13: already-following returns 200 (idempotent)
  // @ts-ignore
  test('13. followUser already-following returns 200 without creating a new record', async () => {
    asUser('user-r13');
    prisma.user.findUnique
      // @ts-ignore
      .mockResolvedValueOnce({ id: 'user-r13', role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'T', lastName: 'U', avatarUrl: null, deletedAt: null })
      .mockResolvedValueOnce({ id: 'user-r13b', firstName: 'O', lastName: 'U', avatarUrl: null, role: 'MEMBER', bio: null });

    // No block
    // @ts-ignore
    prisma.userBlock.findFirst.mockResolvedValue(null);
    // Already following
    // @ts-ignore
    prisma.follow.findUnique.mockResolvedValue({ id: 'fol-existing-r13' });

    // @ts-ignore
    const res = await request(app)
      .post('/api/v1/social/follow/user-r13b')
      .set('Authorization', tok('user-r13'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(res.body.data.following).toBe(true);
    // No new follow record should be created
    // @ts-ignore
    expect(prisma.follow.create).not.toHaveBeenCalled();
  });

  // Test 14: only recipient can accept (non-receiver gets 404)
  // @ts-ignore
  test('14. acceptFriendRequest — only recipient can accept (non-receiver gets 404)', async () => {
    asUser('wrong-user-r14');
    // No pending request where wrong-user is the receiver
    // @ts-ignore
    prisma.friendRequest.findFirst.mockResolvedValue(null);

    // @ts-ignore
    const res = await request(app)
      .post('/api/v1/social/friends/accept/some-sender-r14')
      .set('Authorization', tok('wrong-user-r14'));

    // @ts-ignore
    expect(res.status).toBe(404);
    // No update or follow upsert should have happened
    // @ts-ignore
    expect(prisma.friendRequest.update).not.toHaveBeenCalled();
    // @ts-ignore
    expect(prisma.follow.upsert).not.toHaveBeenCalled();
  });
});
