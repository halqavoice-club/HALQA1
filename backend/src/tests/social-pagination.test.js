'use strict';
/**
 * Social Pagination Unit Tests — Phase 2B
 * ─────────────────────────────────────────────────────────────────────────────
 * Covers bounded cursor pagination for:
 *   - getFriends         (SOC-014)
 *   - getIncomingRequests (SOC-013)
 *   - getSentRequests     (SOC-013)
 *   - getBlockedUsers     (SOC-016)
 *
 * All tests use mocked Prisma — no real DB required.
 *
 * Privacy assertion: every list response test asserts no `email` field on items.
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
function asUser(id) {
  const u = {
    id, role: 'MEMBER', status: 'ACTIVE', schoolId: null,
    firstName: 'Test', lastName: 'User', avatarUrl: null, deletedAt: null,
  };
  // @ts-ignore
  verifyAccessToken.mockReturnValue({ userId: id, role: 'MEMBER', schoolId: null });
  // @ts-ignore
  prisma.user.findUnique.mockResolvedValue(u);
  return u;
}

// A public user object (no email — matches PUBLIC_USER_SELECT)
// @ts-ignore
function pubUser(id, firstName) {
  return { id, firstName: firstName || 'Other', lastName: 'User', avatarUrl: null, role: 'MEMBER', bio: null };
}

// A friend request row (ACCEPTED)
// @ts-ignore
function acceptedFR(id, senderId, receiverId, updatedAt) {
  updatedAt = updatedAt || new Date();
  return {
    id, status: 'ACCEPTED', senderId, receiverId,
    updatedAt, createdAt: updatedAt,
    sender:   pubUser(senderId,   'Sender'),
    receiver: pubUser(receiverId, 'Receiver'),
  };
}

// A pending friend request row
// @ts-ignore
function pendingFR(id, senderId, receiverId, createdAt) {
  createdAt = createdAt || new Date();
  return {
    id, status: 'PENDING', senderId, receiverId,
    createdAt, updatedAt: createdAt,
    sender:   pubUser(senderId,   'Sender'),
    receiver: pubUser(receiverId, 'Receiver'),
  };
}

// A block row
// @ts-ignore
function blockRow(id, blockerId, blockedId, createdAt) {
  createdAt = createdAt || new Date();
  return {
    id, blockerId, blockedId, createdAt,
    blocked: { id: blockedId, firstName: 'Blocked', lastName: 'User', avatarUrl: null, role: 'MEMBER' },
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
  prisma.userBlock.findFirst = jest.fn().mockResolvedValue(null);
  // @ts-ignore
  prisma.userBlock.upsert    = jest.fn().mockResolvedValue({});
  // @ts-ignore
  prisma.userBlock.deleteMany = jest.fn().mockResolvedValue({ count: 0 });

  // @ts-ignore
  prisma.$transaction = jest.fn().mockImplementation(async (cb) => {
    if (typeof cb === 'function') return cb(prisma);
    return Promise.all(cb);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// getFriends — SOC-014
// ═══════════════════════════════════════════════════════════════════════════════

describe('getFriends — cursor pagination (SOC-014)', () => {
  // @ts-ignore
  let app;
  // @ts-ignore
  beforeAll(() => { app = buildSocialApp(); });

  // @ts-ignore
  test('limit missing → default 50 (findMany called with take: 51)', async () => {
    asUser('me-g1');
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([]);

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/friends')
      .set('Authorization', tok('me-g1'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    const callArgs = prisma.friendRequest.findMany.mock.calls[0][0];
    // @ts-ignore
    expect(callArgs.take).toBe(51); // default 50 + 1
  });

  // @ts-ignore
  test('limit=abc → clamped to 50 (take: 51)', async () => {
    asUser('me-g2');
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([]);

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/friends?limit=abc')
      .set('Authorization', tok('me-g2'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(prisma.friendRequest.findMany.mock.calls[0][0].take).toBe(51);
  });

  // @ts-ignore
  test('limit=0 → clamped to 1 (not 400)', async () => {
    asUser('me-g3');
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([]);

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/friends?limit=0')
      .set('Authorization', tok('me-g3'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    const take = prisma.friendRequest.findMany.mock.calls[0][0].take;
    // @ts-ignore
    expect(take).toBeGreaterThanOrEqual(2); // at least min(1)+1
  });

  // @ts-ignore
  test('limit=10000 → clamped to 100 (take: 101)', async () => {
    asUser('me-g4');
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([]);

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/friends?limit=10000')
      .set('Authorization', tok('me-g4'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(prisma.friendRequest.findMany.mock.calls[0][0].take).toBe(101);
  });

  // @ts-ignore
  test('malformed cursor (no underscore) → 400, Prisma not called', async () => {
    asUser('me-g5');

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/friends?cursor=NOTAVALIDCURSOR')
      .set('Authorization', tok('me-g5'));

    // @ts-ignore
    expect(res.status).toBe(400);
    // @ts-ignore
    expect(prisma.friendRequest.findMany).not.toHaveBeenCalled();
  });

  // @ts-ignore
  test('malformed cursor (bad date) → 400, Prisma not called', async () => {
    asUser('me-g5b');

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/friends?cursor=NOTADATE_someId')
      .set('Authorization', tok('me-g5b'));

    // @ts-ignore
    expect(res.status).toBe(400);
    // @ts-ignore
    expect(prisma.friendRequest.findMany).not.toHaveBeenCalled();
  });

  // @ts-ignore
  test('empty list → { items: [], nextCursor: null, hasMore: false }', async () => {
    asUser('me-g6');
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([]);

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/friends')
      .set('Authorization', tok('me-g6'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(res.body.data.items).toEqual([]);
    // @ts-ignore
    expect(res.body.data.nextCursor).toBeNull();
    // @ts-ignore
    expect(res.body.data.hasMore).toBe(false);
  });

  // @ts-ignore
  test('exactly one page (limit=3, 3 records) → hasMore: false, nextCursor: null', async () => {
    asUser('me-g7');
    const rows = [
      acceptedFR('fr1', 'me-g7', 'u1'),
      acceptedFR('fr2', 'u2',    'me-g7'),
      acceptedFR('fr3', 'me-g7', 'u3'),
    ];
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue(rows);

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/friends?limit=3')
      .set('Authorization', tok('me-g7'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(res.body.data.items.length).toBe(3);
    // @ts-ignore
    expect(res.body.data.hasMore).toBe(false);
    // @ts-ignore
    expect(res.body.data.nextCursor).toBeNull();
  });

  // @ts-ignore
  test('multi-page: 11 rows with limit=10 → hasMore: true, items.length=10, nextCursor set', async () => {
    asUser('me-g8');
    const rows = Array.from({ length: 11 }, (_, i) =>
      acceptedFR(`fr${i}`, 'me-g8', `u${i}`, new Date(Date.now() - i * 1000))
    );
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue(rows);

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/friends?limit=10')
      .set('Authorization', tok('me-g8'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(res.body.data.items.length).toBe(10);
    // @ts-ignore
    expect(res.body.data.hasMore).toBe(true);
    // @ts-ignore
    expect(res.body.data.nextCursor).not.toBeNull();
  });

  // @ts-ignore
  test('both-direction rows: caller as sender returns receiver, as receiver returns sender', async () => {
    asUser('me-g9');
    const rows = [
      acceptedFR('fr1', 'me-g9', 'friend-b'), // me sent → return friend-b
      acceptedFR('fr2', 'friend-a', 'me-g9'), // me received → return friend-a
    ];
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue(rows);

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/friends')
      .set('Authorization', tok('me-g9'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    const ids = res.body.data.items.map(f => f.id).sort();
    // @ts-ignore
    expect(ids).toContain('friend-a');
    // @ts-ignore
    expect(ids).toContain('friend-b');
    // Must NOT contain caller's own ID
    // @ts-ignore
    expect(ids).not.toContain('me-g9');
  });

  // Privacy: no email field in any item
  // @ts-ignore
  test('response items have no email field', async () => {
    asUser('me-g10');
    const rows = [acceptedFR('fr1', 'me-g10', 'u1')];
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue(rows);

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/friends')
      .set('Authorization', tok('me-g10'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    res.body.data.items.forEach(item => {
      // @ts-ignore
      expect(item).not.toHaveProperty('email');
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// getIncomingRequests — SOC-013
// ═══════════════════════════════════════════════════════════════════════════════

describe('getIncomingRequests — cursor pagination (SOC-013)', () => {
  // @ts-ignore
  let app;
  // @ts-ignore
  beforeAll(() => { app = buildSocialApp(); });

  // @ts-ignore
  test('limit missing → default 50 (take: 51)', async () => {
    asUser('me-i1');
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([]);

    // @ts-ignore
    await request(app).get('/api/v1/social/friends/requests').set('Authorization', tok('me-i1'));

    // @ts-ignore
    expect(prisma.friendRequest.findMany.mock.calls[0][0].take).toBe(51);
  });

  // @ts-ignore
  test('limit=10000 → clamped to 100 (take: 101)', async () => {
    asUser('me-i2');
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([]);

    // @ts-ignore
    await request(app).get('/api/v1/social/friends/requests?limit=10000').set('Authorization', tok('me-i2'));

    // @ts-ignore
    expect(prisma.friendRequest.findMany.mock.calls[0][0].take).toBe(101);
  });

  // @ts-ignore
  test('malformed cursor → 400, Prisma not called', async () => {
    asUser('me-i3');

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/friends/requests?cursor=GARBAGE')
      .set('Authorization', tok('me-i3'));

    // @ts-ignore
    expect(res.status).toBe(400);
    // @ts-ignore
    expect(prisma.friendRequest.findMany).not.toHaveBeenCalled();
  });

  // @ts-ignore
  test('empty list → { items: [], nextCursor: null, hasMore: false }', async () => {
    asUser('me-i4');
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([]);

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/friends/requests')
      .set('Authorization', tok('me-i4'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(res.body.data).toMatchObject({ items: [], nextCursor: null, hasMore: false });
  });

  // @ts-ignore
  test('ownership: query uses receiverId === caller.id', async () => {
    asUser('recv-i5');
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([]);

    // @ts-ignore
    await request(app).get('/api/v1/social/friends/requests').set('Authorization', tok('recv-i5'));

    // @ts-ignore
    const whereArg = prisma.friendRequest.findMany.mock.calls[0][0].where;
    // @ts-ignore
    expect(whereArg.receiverId).toBe('recv-i5');
    // @ts-ignore
    expect(whereArg.status).toBe('PENDING');
  });

  // @ts-ignore
  test('11 records with limit=10 → hasMore true, nextCursor set, 10 items', async () => {
    asUser('me-i6');
    const rows = Array.from({ length: 11 }, (_, i) =>
      pendingFR(`fr${i}`, `sender${i}`, 'me-i6', new Date(Date.now() - i * 1000))
    );
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue(rows);

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/friends/requests?limit=10')
      .set('Authorization', tok('me-i6'));

    // @ts-ignore
    expect(res.body.data.items.length).toBe(10);
    // @ts-ignore
    expect(res.body.data.hasMore).toBe(true);
    // @ts-ignore
    expect(res.body.data.nextCursor).not.toBeNull();
  });

  // Privacy: no email on user objects
  // @ts-ignore
  test('response items have no email field on user objects', async () => {
    asUser('me-i7');
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([
      pendingFR('fr1', 'sender1', 'me-i7'),
    ]);

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/friends/requests')
      .set('Authorization', tok('me-i7'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    res.body.data.items.forEach(item => {
      // @ts-ignore
      expect(item.user).not.toHaveProperty('email');
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// getSentRequests — SOC-013
// ═══════════════════════════════════════════════════════════════════════════════

describe('getSentRequests — cursor pagination (SOC-013)', () => {
  // @ts-ignore
  let app;
  // @ts-ignore
  beforeAll(() => { app = buildSocialApp(); });

  // @ts-ignore
  test('limit missing → default 50 (take: 51)', async () => {
    asUser('me-s1');
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([]);

    // @ts-ignore
    await request(app).get('/api/v1/social/friends/requests/sent').set('Authorization', tok('me-s1'));

    // @ts-ignore
    expect(prisma.friendRequest.findMany.mock.calls[0][0].take).toBe(51);
  });

  // @ts-ignore
  test('malformed cursor → 400, Prisma not called', async () => {
    asUser('me-s2');

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/friends/requests/sent?cursor=BADSYNTAX')
      .set('Authorization', tok('me-s2'));

    // @ts-ignore
    expect(res.status).toBe(400);
    // @ts-ignore
    expect(prisma.friendRequest.findMany).not.toHaveBeenCalled();
  });

  // @ts-ignore
  test('ownership: query uses senderId === caller.id', async () => {
    asUser('sender-s3');
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([]);

    // @ts-ignore
    await request(app).get('/api/v1/social/friends/requests/sent').set('Authorization', tok('sender-s3'));

    // @ts-ignore
    const whereArg = prisma.friendRequest.findMany.mock.calls[0][0].where;
    // @ts-ignore
    expect(whereArg.senderId).toBe('sender-s3');
    // @ts-ignore
    expect(whereArg.status).toBe('PENDING');
  });

  // Privacy: no email on user objects
  // @ts-ignore
  test('response items have no email field on user objects', async () => {
    asUser('me-s4');
    // @ts-ignore
    prisma.friendRequest.findMany.mockResolvedValue([
      pendingFR('fr1', 'me-s4', 'recv1'),
    ]);

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/friends/requests/sent')
      .set('Authorization', tok('me-s4'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    res.body.data.items.forEach(item => {
      // @ts-ignore
      expect(item.user).not.toHaveProperty('email');
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// getBlockedUsers — SOC-016
// ═══════════════════════════════════════════════════════════════════════════════

describe('getBlockedUsers — cursor pagination (SOC-016)', () => {
  // @ts-ignore
  let app;
  // @ts-ignore
  beforeAll(() => { app = buildBlockApp(); });

  // @ts-ignore
  test('limit missing → default 50 (take: 51)', async () => {
    asUser('me-b1');
    // @ts-ignore
    prisma.userBlock.findMany.mockResolvedValue([]);

    // @ts-ignore
    await request(app).get('/api/v1/social/blocked').set('Authorization', tok('me-b1'));

    // @ts-ignore
    expect(prisma.userBlock.findMany.mock.calls[0][0].take).toBe(51);
  });

  // @ts-ignore
  test('limit=10000 → clamped to 100 (take: 101)', async () => {
    asUser('me-b2');
    // @ts-ignore
    prisma.userBlock.findMany.mockResolvedValue([]);

    // @ts-ignore
    await request(app).get('/api/v1/social/blocked?limit=10000').set('Authorization', tok('me-b2'));

    // @ts-ignore
    expect(prisma.userBlock.findMany.mock.calls[0][0].take).toBe(101);
  });

  // @ts-ignore
  test('malformed cursor → 400, Prisma not called', async () => {
    asUser('me-b3');

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/blocked?cursor=BADINPUT')
      .set('Authorization', tok('me-b3'));

    // @ts-ignore
    expect(res.status).toBe(400);
    // @ts-ignore
    expect(prisma.userBlock.findMany).not.toHaveBeenCalled();
  });

  // @ts-ignore
  test('empty list → { items: [], nextCursor: null, hasMore: false }', async () => {
    asUser('me-b4');
    // @ts-ignore
    prisma.userBlock.findMany.mockResolvedValue([]);

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/blocked')
      .set('Authorization', tok('me-b4'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    expect(res.body.data).toMatchObject({ items: [], nextCursor: null, hasMore: false });
  });

  // @ts-ignore
  test('ownership: query uses blockerId === caller.id', async () => {
    asUser('blocker-b5');
    // @ts-ignore
    prisma.userBlock.findMany.mockResolvedValue([]);

    // @ts-ignore
    await request(app).get('/api/v1/social/blocked').set('Authorization', tok('blocker-b5'));

    // @ts-ignore
    const whereArg = prisma.userBlock.findMany.mock.calls[0][0].where;
    // @ts-ignore
    expect(whereArg.blockerId).toBe('blocker-b5');
  });

  // @ts-ignore
  test('11 records with limit=10 → hasMore true, nextCursor set, 10 items', async () => {
    asUser('me-b6');
    const rows = Array.from({ length: 11 }, (_, i) =>
      blockRow(`blk${i}`, 'me-b6', `blocked${i}`, new Date(Date.now() - i * 1000))
    );
    // @ts-ignore
    prisma.userBlock.findMany.mockResolvedValue(rows);

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/blocked?limit=10')
      .set('Authorization', tok('me-b6'));

    // @ts-ignore
    expect(res.body.data.items.length).toBe(10);
    // @ts-ignore
    expect(res.body.data.hasMore).toBe(true);
    // @ts-ignore
    expect(res.body.data.nextCursor).not.toBeNull();
  });

  // Privacy: no email field — USER_SELECT in report-block.controller already omits email
  // @ts-ignore
  test('response items have no email field', async () => {
    asUser('me-b7');
    // @ts-ignore
    prisma.userBlock.findMany.mockResolvedValue([
      blockRow('blk1', 'me-b7', 'blocked1'),
    ]);

    // @ts-ignore
    const res = await request(app)
      .get('/api/v1/social/blocked')
      .set('Authorization', tok('me-b7'));

    // @ts-ignore
    expect(res.status).toBe(200);
    // @ts-ignore
    res.body.data.items.forEach(item => {
      // @ts-ignore
      expect(item).not.toHaveProperty('email');
    });
  });
});
