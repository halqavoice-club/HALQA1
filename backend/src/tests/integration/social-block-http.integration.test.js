'use strict';
/**
 * SOC-024 — Block Enforcement HTTP Integration Tests
 * ─────────────────────────────────────────────────────────────────────────────
 * Requires SOCIAL_TEST_DATABASE_URL to be set to a live MariaDB/MySQL test DB.
 * All tests are skipped automatically when the env var is absent.
 *
 * Tests:
 *  Case 1: A blocks B → B tries to follow A → 403, no Follow row
 *  Case 2: B blocks A → A tries to follow B → 403, no Follow row
 *  Case 3: No block between C and D → follow succeeds → 200, Follow row exists
 *  Case 4: A blocks B → B sends friend request to A → 403
 *
 * Uses the same auth-bypass pattern established by social-pagination.integration.test.js.
 */

const SKIP = !process.env.SOCIAL_TEST_DATABASE_URL;

if (SKIP) {
  describe.skip('Social Block HTTP Integration (SOCIAL_TEST_DATABASE_URL not set)', () => {
    test('skipped', () => {});
  });
} else {

  const { PrismaClient } = require('@prisma/client');
  const supertest        = require('supertest');
  const express          = require('express');
  const cookieParser     = require('cookie-parser');

  // ── Prisma client pointed at test DB ──────────────────────────────────────
  const prisma = new PrismaClient({
    datasources: { db: { url: process.env.SOCIAL_TEST_DATABASE_URL } }
  });

  // Override DATABASE_URL before loading app modules so the real Prisma
  // singleton inside the controllers connects to the test DB.
  process.env.DATABASE_URL = process.env.SOCIAL_TEST_DATABASE_URL;

  // ── Auth bypass (same pattern as social-pagination.integration.test.js) ───
  const socialCtrl         = require('../../controllers/social.controller');
  const { validateUserId } = require('../../middleware/validators/social.validators');

  function buildApp() {
    const app = express();
    app.use(express.json());
    app.use(cookieParser());

    // Inject req.user from x-test-user-id header — no JWT required
    app.use((req, _res, next) => {
      if (req.headers['x-test-user-id']) {
        req.user = {
          id:        req.headers['x-test-user-id'],
          role:      'MEMBER',
          status:    'ACTIVE',
          schoolId:  null,
          firstName: 'Test',
          lastName:  'User',
          avatarUrl: null,
          deletedAt: null,
        };
      }
      next();
    });

    const r = express.Router();
    r.post('/follow/:userId',          ...validateUserId, socialCtrl.followUser);
    r.post('/friends/request/:userId', ...validateUserId, socialCtrl.sendFriendRequest);
    app.use('/api/v1/social', r);

    app.use((err, _req, res, _next) => {
      res.status(err.status || err.statusCode || 500).json({ success: false, message: err.message });
    });

    return app;
  }

  // ── Test user IDs — different prefix from pagination test (10000000-…) ────
  // Using 10000010-… prefix to avoid collisions with other integration tests.
  const USER_A = '10000010-0000-4000-8000-000000000001';
  const USER_B = '10000010-0000-4000-8000-000000000002';
  const USER_C = '10000010-0000-4000-8000-000000000003';
  const USER_D = '10000010-0000-4000-8000-000000000004';

  // ── Seed helpers ───────────────────────────────────────────────────────────

  async function ensureUser(id) {
    return prisma.user.upsert({
      where:  { id },
      create: {
        id,
        firstName:    'Block',
        lastName:     'Test',
        email:        `${id}@blocktest.local`,
        passwordHash: '$2b$10$placeholder.hashed.password.for.integration.test.only',
        role:         'MEMBER',
        status:       'ACTIVE',
      },
      update: {},
    });
  }

  // ── Setup / teardown ───────────────────────────────────────────────────────

  beforeAll(async () => {
    // Seed test users
    await Promise.all([USER_A, USER_B, USER_C, USER_D].map(ensureUser));
  }, 30_000);

  afterAll(async () => {
    await prisma.follow.deleteMany({ where: { OR: [
      { followerId: USER_A }, { followerId: USER_B },
      { followerId: USER_C }, { followerId: USER_D },
    ]}});
    await prisma.userBlock.deleteMany({ where: { OR: [
      { blockerId: USER_A }, { blockerId: USER_B },
    ]}});
    await prisma.friendRequest.deleteMany({ where: { OR: [
      { senderId: USER_A }, { senderId: USER_B },
    ]}});
    await prisma.user.deleteMany({ where: { id: { in: [USER_A, USER_B, USER_C, USER_D] }}});
    await prisma.$disconnect();
  }, 30_000);

  // ── Clean slate before each test ──────────────────────────────────────────

  beforeEach(async () => {
    await prisma.follow.deleteMany({ where: { OR: [
      { followerId: USER_A }, { followerId: USER_B },
      { followerId: USER_C }, { followerId: USER_D },
    ]}});
    await prisma.userBlock.deleteMany({ where: { OR: [
      { blockerId: USER_A }, { blockerId: USER_B },
    ]}});
    await prisma.friendRequest.deleteMany({ where: { OR: [
      { senderId: USER_A }, { senderId: USER_B },
    ]}});
  }, 15_000);

  // ═══════════════════════════════════════════════════════════════════════════
  // Case 1: A blocks B → B tries to follow A → 403, no Follow row
  // ═══════════════════════════════════════════════════════════════════════════

  test('Case 1: A blocks B → B tries to follow A → 403, no Follow row created', async () => {
    // Create the block
    await prisma.userBlock.create({ data: { blockerId: USER_A, blockedId: USER_B } });

    const app = buildApp();
    const res = await supertest(app)
      .post(`/api/v1/social/follow/${USER_A}`)
      .set('x-test-user-id', USER_B);

    // Block enforcement must fire, not UUID validation
    expect(res.status).toBe(403);
    expect(res.body.message).not.toMatch(/uuid/i);

    // Verify no Follow row was created in MariaDB
    const follow = await prisma.follow.findFirst({
      where: { followerId: USER_B, followingId: USER_A },
    });
    expect(follow).toBeNull();
  }, 15_000);

  // ═══════════════════════════════════════════════════════════════════════════
  // Case 2: B blocks A → A tries to follow B → 403, no Follow row
  // ═══════════════════════════════════════════════════════════════════════════

  test('Case 2: B blocks A → A tries to follow B → 403, no Follow row created', async () => {
    // Create the reverse block
    await prisma.userBlock.create({ data: { blockerId: USER_B, blockedId: USER_A } });

    const app = buildApp();
    const res = await supertest(app)
      .post(`/api/v1/social/follow/${USER_B}`)
      .set('x-test-user-id', USER_A);

    expect(res.status).toBe(403);
    expect(res.body.message).not.toMatch(/uuid/i);

    // No A→B Follow row
    const follow = await prisma.follow.findFirst({
      where: { followerId: USER_A, followingId: USER_B },
    });
    expect(follow).toBeNull();
  }, 15_000);

  // ═══════════════════════════════════════════════════════════════════════════
  // Case 3 (positive control): No block C↔D → follow succeeds → 200, row exists
  // ═══════════════════════════════════════════════════════════════════════════

  test('Case 3 (positive): No block between C and D → follow succeeds → 200, Follow row exists', async () => {
    const app = buildApp();
    const res = await supertest(app)
      .post(`/api/v1/social/follow/${USER_D}`)
      .set('x-test-user-id', USER_C);

    expect(res.status).toBe(200);

    // Verify Follow row exists in MariaDB
    const follow = await prisma.follow.findFirst({
      where: { followerId: USER_C, followingId: USER_D },
    });
    expect(follow).not.toBeNull();
  }, 15_000);

  // ═══════════════════════════════════════════════════════════════════════════
  // Case 4: Friend-request blocked — A blocks B → B sends request to A → 403
  // ═══════════════════════════════════════════════════════════════════════════

  test('Case 4: A blocks B → B sends friend request to A → 403', async () => {
    await prisma.userBlock.create({ data: { blockerId: USER_A, blockedId: USER_B } });

    const app = buildApp();
    const res = await supertest(app)
      .post(`/api/v1/social/friends/request/${USER_A}`)
      .set('x-test-user-id', USER_B);

    expect(res.status).toBe(403);
    expect(res.body.message).not.toMatch(/uuid/i);

    // No FriendRequest row was created
    const fr = await prisma.friendRequest.findFirst({
      where: { senderId: USER_B, receiverId: USER_A },
    });
    expect(fr).toBeNull();
  }, 15_000);

} // end else (SOCIAL_TEST_DATABASE_URL set)
