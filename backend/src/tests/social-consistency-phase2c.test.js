'use strict';
/**
 * social-consistency-phase2c.test.js
 *
 * Tests for SOC-020 through SOC-023:
 *
 *   SOC-021 — UUID parameter validation on social routes
 *   SOC-022 — denyIfSuperAdmin exported from socialOwnership.middleware.js
 *   SOC-023 — getSocialCounts contract (pendingRequestsCount, sentRequestsCount,
 *              isFollowing=false for own profile, all fields numeric)
 *
 * SOC-020 (schema annotation removal) is a static change — verified by
 * `npx prisma validate` and confirmed in the final report; no runtime test needed.
 *
 * All tests use mocked Prisma — no real database required.
 */

jest.mock('../utils/prisma');
jest.mock('../utils/redis', () => ({
  isRedisReady:       jest.fn(() => false),
  getCache:           jest.fn().mockResolvedValue(null),
  setCache:           jest.fn().mockResolvedValue(undefined),
  deleteCache:        jest.fn().mockResolvedValue(undefined),
  deleteCachePattern: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../utils/jwt', () => ({ verifyAccessToken: jest.fn() }));
jest.mock('../middleware/ipAllowlist', () => (req, res, next) => next());
jest.mock('../sockets', () => ({ getIo: jest.fn(() => null) }));
jest.mock('../utils/storage', () => ({
  saveFile:   jest.fn().mockResolvedValue({ url: '/uploads/test.jpg' }),
  deleteFile: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../services/notification.service', () => ({
  notify: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../utils/contentFilter', () => ({
  filterMiddleware: () => (req, res, next) => next(),
}));

const request      = require('supertest');
const express      = require('express');
const cookieParser = require('cookie-parser');
const prisma       = require('../utils/prisma');
const { verifyAccessToken } = require('../utils/jwt');

// ─── App builder ──────────────────────────────────────────────────────────────
function buildSocialApp() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/v1/social', require('../routes/social.routes'));
  app.use((err, req, res, _next) => {
    res.status(err.status || err.statusCode || 500).json({ success: false, message: err.message });
  });
  return app;
}

// ─── Auth helpers ─────────────────────────────────────────────────────────────
function tok(id) { return `Bearer t-${id}`; }

function asUser(id, role = 'MEMBER', schoolId = null) {
  const u = { id, role, status: 'ACTIVE', schoolId, firstName: 'T', lastName: 'U', avatarUrl: null, deletedAt: null };
  verifyAccessToken.mockReturnValue({ userId: id, role, schoolId });
  prisma.user.findUnique.mockResolvedValue(u);
  return u;
}

// ─── Shared Prisma mock setup ─────────────────────────────────────────────────
beforeEach(() => {
  jest.clearAllMocks();
  require('../utils/redis').isRedisReady.mockReturnValue(false);
  require('../utils/redis').getCache.mockResolvedValue(null);
  if (!prisma.schoolMembership) prisma.schoolMembership = {};
  prisma.schoolMembership.findFirst  = jest.fn().mockResolvedValue(null);
  prisma.schoolMembership.findUnique = jest.fn().mockResolvedValue(null);
  if (!prisma.auditLog) prisma.auditLog = { create: jest.fn().mockResolvedValue({}) };
});

// ═════════════════════════════════════════════════════════════════════════════
// SOC-021 — UUID parameter validation
// ═════════════════════════════════════════════════════════════════════════════
describe('SOC-021: UUID parameter validation on social routes', () => {
  let app;
  beforeAll(() => { app = buildSocialApp(); });

  const VALID_UUID   = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
  const VALID_UUID_2 = 'b1ffcd00-ad1c-5fg9-cc7e-7cc0ce491b22'.replace('g', '0'); // valid hex

  // Helper: set up full mock chain for a counts request that should pass validation
  function mockCountsOk(meId) {
    asUser(meId);
    prisma.follow            = prisma.follow || {};
    prisma.follow.count      = jest.fn().mockResolvedValue(0);
    prisma.friendRequest     = prisma.friendRequest || {};
    prisma.friendRequest.count     = jest.fn().mockResolvedValue(0);
    prisma.friendRequest.findUnique = jest.fn().mockResolvedValue(null);
    prisma.friendRequest.findFirst  = jest.fn().mockResolvedValue(null);
    prisma.friendRequest.findMany   = jest.fn().mockResolvedValue([]);
    prisma.post              = prisma.post || {};
    prisma.post.count        = jest.fn().mockResolvedValue(0);
    prisma.follow.findUnique = jest.fn().mockResolvedValue(null);
  }

  test('valid UUID passes validation and reaches controller (200)', async () => {
    const meId = VALID_UUID;
    mockCountsOk(meId);
    const res = await request(app)
      .get(`/api/v1/social/counts/${VALID_UUID}`)
      .set('Authorization', tok(meId));
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  test('non-UUID string returns 400 without DB query', async () => {
    asUser('a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11');
    const res = await request(app)
      .get('/api/v1/social/counts/not-a-uuid')
      .set('Authorization', tok('a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'));
    expect(res.status).toBe(400);
    // No DB call should have been made
    expect(prisma.follow.count).not.toHaveBeenCalled();
  });

  test('truncated UUID returns 400', async () => {
    asUser(VALID_UUID);
    const res = await request(app)
      .get('/api/v1/social/counts/a0eebc99-9c0b-4ef8')
      .set('Authorization', tok(VALID_UUID));
    expect(res.status).toBe(400);
  });

  test('extra-segment UUID returns 400', async () => {
    asUser(VALID_UUID);
    const res = await request(app)
      .get(`/api/v1/social/counts/${VALID_UUID}-extra`)
      .set('Authorization', tok(VALID_UUID));
    expect(res.status).toBe(400);
  });

  test("SQL injection attempt returns 400", async () => {
    asUser(VALID_UUID);
    const injection = encodeURIComponent("' OR 1=1--");
    const res = await request(app)
      .get(`/api/v1/social/counts/${injection}`)
      .set('Authorization', tok(VALID_UUID));
    expect(res.status).toBe(400);
  });

  test('valid UUID on POST /follow/:userId passes validation', async () => {
    const meId = VALID_UUID;
    asUser(meId);
    // Mock the follow flow: target found, no block, no existing follow
    prisma.user.findUnique = jest.fn()
      .mockResolvedValueOnce({ id: meId, role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'M', lastName: 'U', avatarUrl: null, deletedAt: null })
      .mockResolvedValueOnce({ id: 'b2ffcd00-9c0b-4ef8-bb6d-6bb9bd380a22', firstName: 'T', lastName: 'U', role: 'MEMBER', schoolId: null, bio: null, avatarUrl: null });
    prisma.userBlock = { findFirst: jest.fn().mockResolvedValue(null) };
    prisma.follow    = { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 'f1' }) };
    prisma.$transaction = jest.fn().mockImplementation(fn => fn({
      user:        { findUnique: prisma.user.findUnique },
      userBlock:   prisma.userBlock,
      follow:      prisma.follow,
      friendRequest: { findFirst: jest.fn().mockResolvedValue(null) },
    }));
    const res = await request(app)
      .post('/api/v1/social/follow/b2ffcd00-9c0b-4ef8-bb6d-6bb9bd380a22')
      .set('Authorization', tok(meId));
    // Should not be a 400 from UUID validation
    expect(res.status).not.toBe(400);
  });

  test('invalid UUID on POST /follow/:userId returns 400', async () => {
    asUser(VALID_UUID);
    const res = await request(app)
      .post('/api/v1/social/follow/not-a-valid-uuid')
      .set('Authorization', tok(VALID_UUID));
    expect(res.status).toBe(400);
  });

  test('invalid UUID on POST /friends/request/:userId returns 400', async () => {
    asUser(VALID_UUID);
    const res = await request(app)
      .post('/api/v1/social/friends/request/not-a-uuid')
      .set('Authorization', tok(VALID_UUID));
    expect(res.status).toBe(400);
  });

  test('invalid UUID on POST /block/:userId returns 400', async () => {
    asUser(VALID_UUID);
    const res = await request(app)
      .post('/api/v1/social/block/not-a-uuid')
      .set('Authorization', tok(VALID_UUID));
    expect(res.status).toBe(400);
  });

  test('400 response does not reveal whether user exists', async () => {
    asUser(VALID_UUID);
    const res = await request(app)
      .get('/api/v1/social/counts/not-a-uuid')
      .set('Authorization', tok(VALID_UUID));
    expect(res.status).toBe(400);
    // Must not say "user not found" (would reveal existence check ran)
    expect(res.body.message).not.toMatch(/user not found/i);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// SOC-022 — denyIfSuperAdmin export contract
// ═════════════════════════════════════════════════════════════════════════════
describe('SOC-022: socialOwnership.middleware exports denyIfSuperAdmin', () => {
  test('denyIfSuperAdmin is exported as a function', () => {
    // Require directly — socialOwnership.middleware is not mocked, so this
    // always loads the real file. No resetModules() needed or safe here
    // (resetModules() would invalidate jwt/prisma mocks used by SOC-023).
    const mw = require('../middleware/socialOwnership.middleware');
    expect(typeof mw.denyIfSuperAdmin).toBe('function');
  });

  test('existing exports are still present alongside denyIfSuperAdmin', () => {
    const mw = require('../middleware/socialOwnership.middleware');
    expect(typeof mw.requireSocialSelf).toBe('function');
    expect(typeof mw.blockEducationRolesFromSocialMutation).toBe('function');
    expect(typeof mw.blockSuperAdminFromSocialEdit).toBe('function');
    expect(typeof mw.denyIfSuperAdmin).toBe('function');
  });

  test('denyIfSuperAdmin blocks SUPER_ADMIN (403)', () => {
    const { denyIfSuperAdmin } = require('../middleware/socialOwnership.middleware');
    const req = { user: { role: 'SUPER_ADMIN' } };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();
    // errorResponse calls res.status().json()
    denyIfSuperAdmin(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('denyIfSuperAdmin passes through non-SUPER_ADMIN roles', () => {
    const { denyIfSuperAdmin } = require('../middleware/socialOwnership.middleware');
    const next = jest.fn();
    const res  = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    denyIfSuperAdmin({ user: { role: 'MEMBER' } }, res, next);
    expect(next).toHaveBeenCalled();
    denyIfSuperAdmin({ user: { role: 'TEACHER' } }, res, next);
    expect(next).toHaveBeenCalledTimes(2);
  });

  // Regression: story.routes.js must import from socialOwnership.middleware, not define locally
  test('story.routes.js imports denyIfSuperAdmin from socialOwnership.middleware', () => {
    const fs   = require('fs');
    const path = require('path');
    const src  = fs.readFileSync(
      path.join(__dirname, '../routes/story.routes.js'), 'utf8'
    );
    // Must destructure denyIfSuperAdmin from socialOwnership.middleware
    expect(src).toMatch(/denyIfSuperAdmin/);
    expect(src).toMatch(/socialOwnership\.middleware/);
    // Must NOT define a local function named denyIfSuperAdmin
    expect(src).not.toMatch(/function denyIfSuperAdmin/);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// SOC-023 — getSocialCounts contract
// ═════════════════════════════════════════════════════════════════════════════
describe('SOC-023: getSocialCounts contract', () => {
  let app;
  const ME_ID     = 'aaaaaaaa-0000-4000-8000-000000000001';
  const TARGET_ID = 'bbbbbbbb-0000-4000-8000-000000000002';

  // Build fresh app before each test: SOC-022 calls jest.resetModules() which
  // invalidates cached route modules; rebuilding ensures the correct routes are loaded.
  beforeEach(() => { app = buildSocialApp(); });

  function setupCountMocks({
    followers = 0, following = 0, friends = 0, posts = 0,
    pendingIn = 0, pendingOut = 0,
    isFollowing = false,
    friendRequest = null,
    myFR = [], theirFR = [],
  } = {}) {
    // follow.count called with different where clauses — use mockResolvedValueOnce
    // in the order Promise.all fires them: followingId, followerId, (friendRequest), post, pendingIn, pendingOut
    if (!prisma.follow)        prisma.follow = {};
    if (!prisma.friendRequest) prisma.friendRequest = {};
    if (!prisma.post)          prisma.post = {};

    // Re-establish user mock (cleared by beforeEach's jest.clearAllMocks())
    const meUser = { id: ME_ID, role: 'MEMBER', status: 'ACTIVE', schoolId: null, firstName: 'T', lastName: 'U', avatarUrl: null, deletedAt: null };
    verifyAccessToken.mockReturnValue({ userId: ME_ID, role: 'MEMBER', schoolId: null });
    prisma.user.findUnique = jest.fn().mockResolvedValue(meUser);

    prisma.follow.count = jest.fn()
      .mockResolvedValueOnce(followers)   // followingId = userId
      .mockResolvedValueOnce(following);  // followerId  = userId

    prisma.friendRequest.count = jest.fn()
      .mockResolvedValueOnce(friends)     // ACCEPTED
      .mockResolvedValueOnce(pendingIn)   // receiverId = userId, PENDING
      .mockResolvedValueOnce(pendingOut); // senderId = userId,   PENDING

    prisma.post.count = jest.fn().mockResolvedValue(posts);

    prisma.follow.findUnique       = jest.fn().mockResolvedValue(isFollowing ? { id: 'f1' } : null);
    prisma.friendRequest.findFirst = jest.fn().mockResolvedValue(friendRequest);
    prisma.friendRequest.findMany  = jest.fn()
      .mockResolvedValueOnce(myFR)
      .mockResolvedValueOnce(theirFR);
  }

  test('response includes pendingRequestsCount as a number', async () => {
    asUser(ME_ID);
    setupCountMocks({ pendingIn: 3 });
    const res = await request(app)
      .get(`/api/v1/social/counts/${TARGET_ID}`)
      .set('Authorization', tok(ME_ID));
    expect(res.status).toBe(200);
    expect(typeof res.body.data.pendingRequestsCount).toBe('number');
  });

  test('pendingRequestsCount = 0 when no pending incoming requests', async () => {
    asUser(ME_ID);
    setupCountMocks({ pendingIn: 0 });
    const res = await request(app)
      .get(`/api/v1/social/counts/${TARGET_ID}`)
      .set('Authorization', tok(ME_ID));
    expect(res.status).toBe(200);
    expect(res.body.data.pendingRequestsCount).toBe(0);
  });

  test('pendingRequestsCount = N reflects DB count exactly', async () => {
    asUser(ME_ID);
    setupCountMocks({ pendingIn: 7 });
    const res = await request(app)
      .get(`/api/v1/social/counts/${TARGET_ID}`)
      .set('Authorization', tok(ME_ID));
    expect(res.status).toBe(200);
    expect(res.body.data.pendingRequestsCount).toBe(7);
  });

  test('sentRequestsCount is a number in response', async () => {
    asUser(ME_ID);
    setupCountMocks({ pendingOut: 4 });
    const res = await request(app)
      .get(`/api/v1/social/counts/${TARGET_ID}`)
      .set('Authorization', tok(ME_ID));
    expect(res.status).toBe(200);
    expect(typeof res.body.data.sentRequestsCount).toBe('number');
    expect(res.body.data.sentRequestsCount).toBe(4);
  });

  test('sentRequestsCount = 0 when no sent requests', async () => {
    asUser(ME_ID);
    setupCountMocks({ pendingOut: 0 });
    const res = await request(app)
      .get(`/api/v1/social/counts/${TARGET_ID}`)
      .set('Authorization', tok(ME_ID));
    expect(res.status).toBe(200);
    expect(res.body.data.sentRequestsCount).toBe(0);
  });

  test('isFollowing = false when viewing own profile', async () => {
    asUser(ME_ID);
    setupCountMocks();
    const res = await request(app)
      .get(`/api/v1/social/counts/${ME_ID}`)  // own profile
      .set('Authorization', tok(ME_ID));
    expect(res.status).toBe(200);
    expect(res.body.data.isFollowing).toBe(false);
  });

  test('all count fields are present and numeric', async () => {
    asUser(ME_ID);
    setupCountMocks({ followers: 10, following: 5, friends: 3, posts: 8, pendingIn: 2, pendingOut: 1 });
    const res = await request(app)
      .get(`/api/v1/social/counts/${TARGET_ID}`)
      .set('Authorization', tok(ME_ID));
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(typeof d.followers).toBe('number');
    expect(typeof d.following).toBe('number');
    expect(typeof d.friends).toBe('number');
    expect(typeof d.posts).toBe('number');
    expect(typeof d.pendingRequestsCount).toBe('number');
    expect(typeof d.sentRequestsCount).toBe('number');
    expect(typeof d.mutualFriends).toBe('number');
  });

  test('response does not expose email field', async () => {
    asUser(ME_ID);
    setupCountMocks();
    const res = await request(app)
      .get(`/api/v1/social/counts/${TARGET_ID}`)
      .set('Authorization', tok(ME_ID));
    expect(res.status).toBe(200);
    expect(res.body.data).not.toHaveProperty('email');
  });

  test('friendStatus = none when no relationship', async () => {
    asUser(ME_ID);
    setupCountMocks({ friendRequest: null });
    const res = await request(app)
      .get(`/api/v1/social/counts/${TARGET_ID}`)
      .set('Authorization', tok(ME_ID));
    expect(res.status).toBe(200);
    expect(res.body.data.friendStatus).toBe('none');
  });

  test('friendStatus = friends when ACCEPTED request exists', async () => {
    asUser(ME_ID);
    setupCountMocks({
      friendRequest: { id: 'fr-1', status: 'ACCEPTED', senderId: ME_ID, receiverId: TARGET_ID }
    });
    const res = await request(app)
      .get(`/api/v1/social/counts/${TARGET_ID}`)
      .set('Authorization', tok(ME_ID));
    expect(res.status).toBe(200);
    expect(res.body.data.friendStatus).toBe('friends');
  });

  test('friendStatus = pending_sent when ME sent request', async () => {
    asUser(ME_ID);
    setupCountMocks({
      friendRequest: { id: 'fr-2', status: 'PENDING', senderId: ME_ID, receiverId: TARGET_ID }
    });
    const res = await request(app)
      .get(`/api/v1/social/counts/${TARGET_ID}`)
      .set('Authorization', tok(ME_ID));
    expect(res.status).toBe(200);
    expect(res.body.data.friendStatus).toBe('pending_sent');
  });

  test('friendStatus = pending_received when TARGET sent request', async () => {
    asUser(ME_ID);
    setupCountMocks({
      friendRequest: { id: 'fr-3', status: 'PENDING', senderId: TARGET_ID, receiverId: ME_ID }
    });
    const res = await request(app)
      .get(`/api/v1/social/counts/${TARGET_ID}`)
      .set('Authorization', tok(ME_ID));
    expect(res.status).toBe(200);
    expect(res.body.data.friendStatus).toBe('pending_received');
  });
});
