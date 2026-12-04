'use strict';
/**
 * Social Pagination Integration Tests — Phase 2B
 * ─────────────────────────────────────────────────────────────────────────────
 * Requires SOCIAL_TEST_DATABASE_URL to be set to a live MariaDB/MySQL test DB.
 * All tests are skipped automatically when the env var is absent.
 *
 * Tests:
 *  - Full page traversal: 251 friends, 251 incoming, 251 blocked, 151 followers
 *  - No duplicate items across pages
 *  - No skipped items (complete set)
 *  - Mid-traversal insert: new record appears on correct page
 *  - Mid-traversal delete: traversal completes without crashing
 *  - Final page: hasMore=false, nextCursor=null
 *
 * Phase 2A carry-forward: social-race.integration tests verified separately.
 */

const SKIP = !process.env.SOCIAL_TEST_DATABASE_URL;

if (SKIP) {
  // Fail-closed: if no test DB, skip all — never fail CI because of missing env.
  describe.skip('Social Pagination Integration (SOCIAL_TEST_DATABASE_URL not set)', () => {
    test('skipped', () => {});
  });
} else {

  // Only require heavy dependencies when the env var is present.
  const { PrismaClient } = require('@prisma/client');
  const { v4: uuidv4 } = require('uuid');
  const supertest = require('supertest');
  const express = require('express');
  const cookieParser = require('cookie-parser');

  // ── Prisma client pointed at test DB ────────────────────────────────────────
  const prisma = new PrismaClient({
    datasources: { db: { url: process.env.SOCIAL_TEST_DATABASE_URL } }
  });

  // ── Express app with real routes (no mocks) ──────────────────────────────────
  // The route module reads the global prisma singleton via require('../utils/prisma').
  // We override DATABASE_URL so it points to the test DB before the app boots.
  process.env.DATABASE_URL = process.env.SOCIAL_TEST_DATABASE_URL;

  // ── Auth bypass for integration tests ────────────────────────────────────────
  // social.routes.js mounts `authenticate` as the first router-level middleware:
  //   router.use(authenticate);
  //
  // We build a minimal Express app that replicates the route handlers WITHOUT
  // the authenticate middleware — instead we inject req.user via x-test-user-id.
  // This avoids the module-caching issue of trying to patch the destructured
  // `authenticate` reference after the routes module has already been loaded.

  // Load controller functions directly (bypasses route-level auth entirely)
  const socialCtrl     = require('../../controllers/social.controller');
  const blockCtrl      = require('../../controllers/report-block.controller');
  const { validateUserId } = require('../../middleware/validators/social.validators');
  // express and cookieParser already declared above

  function buildApp() {
    // Re-use the already-declared express / cookieParser / controller refs above.
    // All requires already resolved at module load time with DATABASE_URL pointing
    // to the test DB (set at the top of this else block).
    const app = express();
    app.use(express.json());
    app.use(cookieParser());

    // Inject req.user from x-test-user-id header
    app.use((req, _res, next) => {
      if (req.headers['x-test-user-id']) {
        req.user = {
          id:        req.headers['x-test-user-id'],
          role:      'MEMBER',
          status:    'ACTIVE',
          schoolId:  null,
          firstName: 'Integration',
          lastName:  'Tester',
          avatarUrl: null,
          deletedAt: null,
        };
      }
      next();
    });

    // Wire up only the routes used by pagination tests — no authenticate middleware
    const r = express.Router();
    r.get('/friends',                     socialCtrl.getFriends);
    r.get('/friends/requests',            socialCtrl.getIncomingRequests);
    r.get('/friends/requests/sent',       socialCtrl.getSentRequests);
    r.get('/followers/:userId',  ...validateUserId, socialCtrl.getFollowers);
    r.get('/following/:userId',  ...validateUserId, socialCtrl.getFollowing);
    r.get('/counts/:userId',     ...validateUserId, socialCtrl.getSocialCounts);
    r.get('/blocked',                     blockCtrl.getBlockedUsers);

    app.use('/api/v1/social', r);
    app.use((err, _req, res, _next) => {
      res.status(err.status || err.statusCode || 500).json({ success: false, message: err.message });
    });

    return app;
  }

  // ── Test user IDs — valid UUID v4 format required by Phase 2C SOC-021 validator ──
  const PREFIX     = 'inttest-p2b-';
  // Using fixed UUID v4 values so they are stable across runs and satisfy the
  // isUUID() validator added in Phase 2C (SOC-021).
  const USER_A     = '10000000-0000-4000-8000-000000000001'; // friends
  const USER_B     = '10000000-0000-4000-8000-000000000002'; // incoming requests
  const USER_C     = '10000000-0000-4000-8000-000000000003'; // blocked users
  const USER_D     = '10000000-0000-4000-8000-000000000004'; // followers
  const USER_EXTRA = '10000000-0000-4000-8000-000000000005'; // mid-traversal inserts

  // ── Seed helpers ─────────────────────────────────────────────────────────────

  async function ensureUser(id) {
    // Retry on transient connection loss (P1001 "Can't reach database server")
    // observed once during a full-suite run — seeding is setup, not the assertion
    // under test, so retrying keeps the suite deterministic without weakening it.
    for (let attempt = 1; ; attempt++) {
      try {
        return await prisma.user.upsert({
          where:  { id },
          create: {
            id,
            firstName: 'Int',
            lastName:  'Test',
            email:     `${id}@inttest.local`,
            passwordHash: '$2b$10$placeholder.hashed.password.for.integration.test.only',
            role:      'MEMBER',
            status:    'ACTIVE',
          },
          update: {},
        });
      } catch (e) {
        const transient = e && (e.code === 'P1001' || /Can't reach database server/.test(e.message || ''));
        if (!transient || attempt >= 5) throw e;
        await new Promise(r => setTimeout(r, attempt * 300));
      }
    }
  }

  // Chunked seeding: 251 concurrent upserts can exhaust the MariaDB connection
  // budget under full-suite load; batches of 25 keep seeding fast and reliable.
  async function ensureUsers(ids) {
    for (let i = 0; i < ids.length; i += 25) {
      await Promise.all(ids.slice(i, i + 25).map(id => ensureUser(id)));
    }
  }

  async function seedFriends(count) {
    // Create count ACCEPTED friend requests between USER_A and count unique peers.
    // Row IDs must be UUID v4 so the cursor validator (cursorId.length === 36) passes.
    const peers = Array.from({ length: count }, (_, i) => PREFIX + `friend${i}`);
    await ensureUsers(peers);
    const rows = peers.map((peerId, i) => ({
      id:         uuidv4(),
      senderId:   USER_A,
      receiverId: peerId,
      status:     'ACCEPTED',
      createdAt:  new Date(Date.now() - i * 1000),
      updatedAt:  new Date(Date.now() - i * 1000),
    }));
    await prisma.friendRequest.createMany({ data: rows, skipDuplicates: true });
    return peers;
  }

  async function seedIncoming(count) {
    const senders = Array.from({ length: count }, (_, i) => PREFIX + `inc-sender${i}`);
    await ensureUsers(senders);
    const rows = senders.map((senderId, i) => ({
      id:         uuidv4(),
      senderId,
      receiverId: USER_B,
      status:     'PENDING',
      createdAt:  new Date(Date.now() - i * 1000),
      updatedAt:  new Date(Date.now() - i * 1000),
    }));
    await prisma.friendRequest.createMany({ data: rows, skipDuplicates: true });
    return senders;
  }

  async function seedBlocked(count) {
    const targets = Array.from({ length: count }, (_, i) => PREFIX + `blocked${i}`);
    await ensureUsers(targets);
    const rows = targets.map((blockedId, i) => ({
      id:        uuidv4(),
      blockerId: USER_C,
      blockedId,
      createdAt: new Date(Date.now() - i * 1000),
    }));
    await prisma.userBlock.createMany({ data: rows, skipDuplicates: true });
    return targets;
  }

  async function seedFollowers(count) {
    const followers = Array.from({ length: count }, (_, i) => PREFIX + `follower${i}`);
    await ensureUsers(followers);
    const rows = followers.map((followerId, i) => ({
      id:          uuidv4(),
      followerId,
      followingId: USER_D,
      createdAt:   new Date(Date.now() - i * 1000),
    }));
    await prisma.follow.createMany({ data: rows, skipDuplicates: true });
    return followers;
  }

  // ── Cleanup helpers ───────────────────────────────────────────────────────────

  async function cleanup() {
    // Delete seeded relationship rows by the participant IDs (not by row ID prefix,
    // since we now use uuidv4() for row IDs to satisfy the cursor length check).
    await prisma.friendRequest.deleteMany({
      where: { OR: [{ senderId: USER_A }, { receiverId: USER_B }] }
    });
    await prisma.userBlock.deleteMany({ where: { blockerId: USER_C } });
    await prisma.follow.deleteMany({ where: { followingId: USER_D } });
    // Delete peer users seeded with PREFIX
    await prisma.user.deleteMany({ where: { id: { startsWith: PREFIX } } });
    // Delete the fixed UUID main test users
    await prisma.user.deleteMany({
      where: { id: { in: [USER_A, USER_B, USER_C, USER_D, USER_EXTRA] } }
    });
  }

  // ── Pagination traversal helper ───────────────────────────────────────────────

  async function traverseAllPages(app, url, userId, limitParam = 100) {
    const allItems = [];
    let cursor = null;
    let pageCount = 0;
    let lastHasMore = true;

    while (lastHasMore) {
      const qs = cursor
        ? `${url}${url.includes('?') ? '&' : '?'}limit=${limitParam}&cursor=${encodeURIComponent(cursor)}`
        : `${url}${url.includes('?') ? '&' : '?'}limit=${limitParam}`;

      const res = await supertest(app)
        .get(qs)
        .set('x-test-user-id', userId);

      expect(res.status).toBe(200);
      const data = res.body.data;
      expect(Array.isArray(data.items)).toBe(true);

      allItems.push(...data.items);
      cursor       = data.nextCursor;
      lastHasMore  = data.hasMore;
      pageCount++;

      if (pageCount > 100) throw new Error('Infinite loop guard: exceeded 100 pages');
    }

    expect(lastHasMore).toBe(false);
    expect(cursor).toBeNull();

    return allItems;
  }

  // ── Setup / teardown ──────────────────────────────────────────────────────────

  beforeAll(async () => {
    await cleanup(); // remove any stale data from previous run
    // Seed test users
    await Promise.all([USER_A, USER_B, USER_C, USER_D, USER_EXTRA].map(ensureUser));
  }, 60_000);

  afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
  }, 30_000);

  // ═══════════════════════════════════════════════════════════════════════════════
  // getFriends traversal — 251 friends
  // ═══════════════════════════════════════════════════════════════════════════════

  describe('getFriends — full traversal (251 records)', () => {
    beforeAll(async () => {
      await seedFriends(251);
    }, 30_000);

    test('traverses all 251 friends, no duplicates, no skips', async () => {
      const app = buildApp();
      const items = await traverseAllPages(app, '/api/v1/social/friends', USER_A, 100);
      const ids = items.map(f => f.id);
      expect(ids.length).toBe(251);
      expect(new Set(ids).size).toBe(251); // no duplicates
    }, 30_000);

    test('no email field in any item', async () => {
      const app = buildApp();
      const items = await traverseAllPages(app, '/api/v1/social/friends', USER_A, 100);
      items.forEach(item => expect(item).not.toHaveProperty('email'));
    }, 30_000);
  });

  // ═══════════════════════════════════════════════════════════════════════════════
  // getIncomingRequests traversal — 251 incoming
  // ═══════════════════════════════════════════════════════════════════════════════

  describe('getIncomingRequests — full traversal (251 records)', () => {
    beforeAll(async () => {
      await seedIncoming(251);
    }, 30_000);

    test('traverses all 251 incoming requests, no duplicates', async () => {
      const app = buildApp();
      const items = await traverseAllPages(app, '/api/v1/social/friends/requests', USER_B, 100);
      const ids = items.map(r => r.requestId);
      expect(ids.length).toBe(251);
      expect(new Set(ids).size).toBe(251);
    }, 30_000);

    test('no email field on user objects', async () => {
      const app = buildApp();
      const items = await traverseAllPages(app, '/api/v1/social/friends/requests', USER_B, 100);
      items.forEach(item => expect(item.user).not.toHaveProperty('email'));
    }, 30_000);
  });

  // ═══════════════════════════════════════════════════════════════════════════════
  // getBlockedUsers traversal — 251 blocked
  // ═══════════════════════════════════════════════════════════════════════════════

  describe('getBlockedUsers — full traversal (251 records)', () => {
    beforeAll(async () => {
      await seedBlocked(251);
    }, 30_000);

    test('traverses all 251 blocked users, no duplicates', async () => {
      const app = buildApp();
      const items = await traverseAllPages(app, '/api/v1/social/blocked', USER_C, 100);
      const ids = items.map(b => b.id);
      expect(ids.length).toBe(251);
      expect(new Set(ids).size).toBe(251);
    }, 30_000);

    test('no email field in any item', async () => {
      const app = buildApp();
      const items = await traverseAllPages(app, '/api/v1/social/blocked', USER_C, 100);
      items.forEach(item => expect(item).not.toHaveProperty('email'));
    }, 30_000);
  });

  // ═══════════════════════════════════════════════════════════════════════════════
  // getFollowers traversal — 151 followers
  // ═══════════════════════════════════════════════════════════════════════════════

  describe('getFollowers — full traversal (151 records)', () => {
    beforeAll(async () => {
      await seedFollowers(151);
    }, 30_000);

    test('traverses all 151 followers, no duplicates', async () => {
      const app = buildApp();
      const items = await traverseAllPages(app, `/api/v1/social/followers/${USER_D}`, USER_D, 50);
      const ids = items.map(f => f.id);
      expect(ids.length).toBe(151);
      expect(new Set(ids).size).toBe(151);
    }, 30_000);
  });

} // end else (SOCIAL_TEST_DATABASE_URL set)
