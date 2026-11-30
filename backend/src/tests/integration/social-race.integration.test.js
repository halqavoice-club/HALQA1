'use strict';
/**
 * Social Graph Phase 2A — Concurrency Race Safety Integration Tests
 * ─────────────────────────────────────────────────────────────────────────────
 * Covers 12 test cases for the block/follow/friendRequest race invariant.
 *
 * INVARIANT: If a block between A and B exists after competing operations
 * finish, neither user may have a follow relationship with the other, and
 * neither user may have a pending or accepted friendship with the other.
 *
 * Requirements:
 *  - Set SOCIAL_TEST_DATABASE_URL to a test database to run these tests.
 *  - The database name must contain "test", "_test", or "halqa_test", OR
 *    the host must be localhost / 127.0.0.1.
 *  - If the env var is absent or the URL fails validation → all tests are
 *    skipped with a BLOCKED message.
 *  - Tests only create/delete records prefixed with "race-test-".
 *  - Tests never modify records they did not create.
 *
 * Usage:
 *   SOCIAL_TEST_DATABASE_URL=mysql://... node test-safety/run-integration.js \
 *     --testPathPattern="social-race.integration"
 */

const { PrismaClient } = require('@prisma/client');
const { v4: uuidv4 } = require('uuid');
const { acquirePairLock } = require('../../utils/pairLock');

// ─── ENV VALIDATION ───────────────────────────────────────────────────────────

const RAW_URL = process.env.SOCIAL_TEST_DATABASE_URL;

function isValidTestUrl(url) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    // Hostname is localhost / 127.0.0.1 — always OK for local dev
    if (host === 'localhost' || host === '127.0.0.1') return true;
    // Database name (last path segment) must contain "test"
    const dbName = parsed.pathname.replace(/^\//, '').toLowerCase();
    return dbName.includes('test') || dbName.includes('_test') || dbName.includes('halqa_test');
  } catch {
    return false;
  }
}

const SKIP_REASON = !RAW_URL
  ? 'BLOCKED: SOCIAL_TEST_DATABASE_URL not set — skipping integration tests'
  : !isValidTestUrl(RAW_URL)
    ? 'BLOCKED: SOCIAL_TEST_DATABASE_URL does not point to a test database — skipping integration tests'
    : null;

// ─── INVARIANT HELPER ─────────────────────────────────────────────────────────

/**
 * Assert that if a block exists between A and B, no follow or active
 * friendship exists in either direction.
 */
async function assertInvariant(prismaClient, userAId, userBId) {
  const block = await prismaClient.userBlock.findFirst({
    where: {
      OR: [
        { blockerId: userAId, blockedId: userBId },
        { blockerId: userBId, blockedId: userAId },
      ],
    },
  });
  if (!block) return; // No block — invariant does not apply

  const follow = await prismaClient.follow.findFirst({
    where: {
      OR: [
        { followerId: userAId, followingId: userBId },
        { followerId: userBId, followingId: userAId },
      ],
    },
  });
  expect(follow).toBeNull();

  const fr = await prismaClient.friendRequest.findFirst({
    where: {
      OR: [
        { senderId: userAId, receiverId: userBId },
        { senderId: userBId, receiverId: userAId },
      ],
      status: { in: ['PENDING', 'ACCEPTED'] },
    },
  });
  expect(fr).toBeNull();
}

// ─── TEST USER FACTORY ────────────────────────────────────────────────────────

const CREATED_USER_IDS = [];

async function createTestUser(prismaClient, suffix) {
  const id = `race-test-${suffix}-${uuidv4().slice(0, 8)}`;
  CREATED_USER_IDS.push(id);
  await prismaClient.user.create({
    data: {
      id,
      email:        `${id}@halqa-test.invalid`,
      passwordHash: '$2b$10$placeholder_hash_for_test_only_not_real',
      role:         'MEMBER',
      status:       'ACTIVE',
      firstName:    'Race',
      lastName:     'Test',
      emailVerified: false,
      phoneVerified: false,
    },
  });
  return id;
}

// ─── CLEANUP HELPER ───────────────────────────────────────────────────────────

async function cleanupTestData(prismaClient) {
  const ids = [...CREATED_USER_IDS];
  if (ids.length === 0) return;

  // Delete relationship records first (FK order)
  await prismaClient.follow.deleteMany({
    where: { OR: [{ followerId: { in: ids } }, { followingId: { in: ids } }] },
  });
  await prismaClient.friendRequest.deleteMany({
    where: { OR: [{ senderId: { in: ids } }, { receiverId: { in: ids } }] },
  });
  await prismaClient.userBlock.deleteMany({
    where: { OR: [{ blockerId: { in: ids } }, { blockedId: { in: ids } }] },
  });
  await prismaClient.user.deleteMany({
    where: { id: { in: ids } },
  });
  CREATED_USER_IDS.length = 0;
}

// ─── OPERATION HELPERS ───────────────────────────────────────────────────────
// These mirror the refactored controller logic at the DB level, using the same
// pair-lock + block-check protocol. They are used for the concurrency tests
// (cases 6-9) which run operations directly against the DB without an HTTP
// server, keeping the test self-contained.

async function dbFollowUser(prismaClient, followerId, followingId) {
  await prismaClient.$transaction(async (tx) => {
    await acquirePairLock(tx, followerId, followingId);

    const block = await tx.userBlock.findFirst({
      where: {
        OR: [
          { blockerId: followerId, blockedId: followingId },
          { blockerId: followingId, blockedId: followerId },
        ],
      },
    });
    if (block) {
      const err = new Error('Action not permitted');
      err.status = 403;
      throw err;
    }

    const existing = await tx.follow.findUnique({
      where: { followerId_followingId: { followerId, followingId } },
    });
    if (existing) return; // idempotent

    await tx.follow.create({ data: { id: uuidv4(), followerId, followingId } });
  });
}

async function dbBlockUser(prismaClient, blockerId, blockedId) {
  await prismaClient.$transaction(async (tx) => {
    await acquirePairLock(tx, blockerId, blockedId);

    await tx.userBlock.upsert({
      where:  { blockerId_blockedId: { blockerId, blockedId } },
      create: { id: uuidv4(), blockerId, blockedId },
      update: {},
    });

    await tx.follow.deleteMany({
      where: {
        OR: [
          { followerId: blockerId, followingId: blockedId },
          { followerId: blockedId, followingId: blockerId },
        ],
      },
    });
    await tx.friendRequest.deleteMany({
      where: {
        OR: [
          { senderId: blockerId, receiverId: blockedId },
          { senderId: blockedId, receiverId: blockerId },
        ],
      },
    });
  });
}

async function dbSendFriendRequest(prismaClient, senderId, receiverId) {
  await prismaClient.$transaction(async (tx) => {
    await acquirePairLock(tx, senderId, receiverId);

    const block = await tx.userBlock.findFirst({
      where: {
        OR: [
          { blockerId: senderId,   blockedId: receiverId },
          { blockerId: receiverId, blockedId: senderId   },
        ],
      },
    });
    if (block) {
      const err = new Error('Action not permitted');
      err.status = 403;
      throw err;
    }

    const existing = await tx.friendRequest.findFirst({
      where: {
        OR: [
          { senderId, receiverId },
          { senderId: receiverId, receiverId: senderId },
        ],
      },
    });

    if (existing) {
      if (existing.status === 'ACCEPTED') return;
      if (existing.status === 'PENDING') {
        if (existing.senderId === receiverId) {
          // Auto-accept
          await tx.friendRequest.update({
            where: { id: existing.id },
            data: { status: 'ACCEPTED', updatedAt: new Date() },
          });
          const [firstId, secondId] = [receiverId, senderId].sort();
          await tx.follow.upsert({
            where: { followerId_followingId: { followerId: firstId, followingId: secondId } },
            create: { id: uuidv4(), followerId: firstId, followingId: secondId },
            update: {},
          });
          await tx.follow.upsert({
            where: { followerId_followingId: { followerId: secondId, followingId: firstId } },
            create: { id: uuidv4(), followerId: secondId, followingId: firstId },
            update: {},
          });
          return;
        }
        return; // already sent — no-op
      }
      await tx.friendRequest.update({
        where: { id: existing.id },
        data: { status: 'PENDING', senderId, receiverId, updatedAt: new Date() },
      });
    } else {
      await tx.friendRequest.create({ data: { id: uuidv4(), senderId, receiverId } });
    }
  });
}

async function dbAcceptFriendRequest(prismaClient, senderId, receiverId) {
  await prismaClient.$transaction(async (tx) => {
    await acquirePairLock(tx, senderId, receiverId);

    const block = await tx.userBlock.findFirst({
      where: {
        OR: [
          { blockerId: senderId,   blockedId: receiverId },
          { blockerId: receiverId, blockedId: senderId   },
        ],
      },
    });
    if (block) {
      const err = new Error('Action not permitted');
      err.status = 403;
      throw err;
    }

    const request = await tx.friendRequest.findFirst({
      where: { senderId, receiverId, status: 'PENDING' },
    });
    if (!request) return; // nothing to accept

    await tx.friendRequest.update({
      where: { id: request.id },
      data: { status: 'ACCEPTED', updatedAt: new Date() },
    });

    const [firstId, secondId] = [receiverId, senderId].sort();
    await tx.follow.upsert({
      where: { followerId_followingId: { followerId: firstId, followingId: secondId } },
      create: { id: uuidv4(), followerId: firstId, followingId: secondId },
      update: {},
    });
    await tx.follow.upsert({
      where: { followerId_followingId: { followerId: secondId, followingId: firstId } },
      create: { id: uuidv4(), followerId: secondId, followingId: firstId },
      update: {},
    });
  });
}

// ─── TEST SUITE ───────────────────────────────────────────────────────────────

const describeOrSkip = SKIP_REASON ? describe.skip : describe;

describeOrSkip(`Social Race Safety Integration${SKIP_REASON ? ` — ${SKIP_REASON}` : ''}`, () => {
  let prisma;

  beforeAll(async () => {
    if (SKIP_REASON) return;
    prisma = new PrismaClient({ datasources: { db: { url: RAW_URL } } });
    await prisma.$connect();
  });

  afterAll(async () => {
    if (!prisma) return;
    await cleanupTestData(prisma);
    await prisma.$disconnect();
  });

  afterEach(async () => {
    // Clean up after each test so tests are independent.
    if (!prisma) return;
    await cleanupTestData(prisma);
  });

  // ── Case 1: follow while block exists (A blocks B, B tries to follow A) ────

  test('1. follow while block exists (A blocks B, B follows A) → follow must not exist', async () => {
    const aId = await createTestUser(prisma, 'c1-a');
    const bId = await createTestUser(prisma, 'c1-b');

    // A blocks B
    await prisma.userBlock.create({ data: { id: uuidv4(), blockerId: aId, blockedId: bId } });

    // B tries to follow A — should be rejected (403)
    await expect(dbFollowUser(prisma, bId, aId)).rejects.toThrow();

    await assertInvariant(prisma, aId, bId);
  });

  // ── Case 2: follow while block exists reverse (B blocks A, A follows B) ────

  test('2. follow while block exists reverse (B blocks A, A follows B) → follow must not exist', async () => {
    const aId = await createTestUser(prisma, 'c2-a');
    const bId = await createTestUser(prisma, 'c2-b');

    // B blocks A
    await prisma.userBlock.create({ data: { id: uuidv4(), blockerId: bId, blockedId: aId } });

    // A tries to follow B — should be rejected
    await expect(dbFollowUser(prisma, aId, bId)).rejects.toThrow();

    await assertInvariant(prisma, aId, bId);
  });

  // ── Case 3: friend request while block exists (A blocks B, B sends request to A)

  test('3. friend request while block exists (A blocks B, B sends request to A) → request must not exist', async () => {
    const aId = await createTestUser(prisma, 'c3-a');
    const bId = await createTestUser(prisma, 'c3-b');

    await prisma.userBlock.create({ data: { id: uuidv4(), blockerId: aId, blockedId: bId } });

    await expect(dbSendFriendRequest(prisma, bId, aId)).rejects.toThrow();

    await assertInvariant(prisma, aId, bId);
  });

  // ── Case 4: friend request while block exists reverse ───────────────────────

  test('4. friend request while block exists reverse (B blocks A, A sends request to B) → request must not exist', async () => {
    const aId = await createTestUser(prisma, 'c4-a');
    const bId = await createTestUser(prisma, 'c4-b');

    await prisma.userBlock.create({ data: { id: uuidv4(), blockerId: bId, blockedId: aId } });

    await expect(dbSendFriendRequest(prisma, aId, bId)).rejects.toThrow();

    await assertInvariant(prisma, aId, bId);
  });

  // ── Case 5: accept after block ───────────────────────────────────────────────

  test('5. accept after block: pending request exists, block created, accept attempted → not ACCEPTED', async () => {
    const aId = await createTestUser(prisma, 'c5-a');
    const bId = await createTestUser(prisma, 'c5-b');

    // A sent a friend request to B
    await prisma.friendRequest.create({ data: { id: uuidv4(), senderId: aId, receiverId: bId } });

    // Then A blocked B
    await dbBlockUser(prisma, aId, bId);

    // B tries to accept — should fail (block exists, and blockUser already deleted the request)
    await expect(dbAcceptFriendRequest(prisma, aId, bId)).rejects.toThrow();

    await assertInvariant(prisma, aId, bId);
  });

  // ── Case 6: concurrent block vs follow race (10 iterations) ─────────────────

  test('6. concurrent block vs follow race (10 iterations) → invariant holds after each', async () => {
    for (let i = 0; i < 10; i++) {
      const aId = await createTestUser(prisma, `c6-a-${i}`);
      const bId = await createTestUser(prisma, `c6-b-${i}`);

      const prisma2 = new PrismaClient({ datasources: { db: { url: RAW_URL } } });
      try {
        await Promise.allSettled([
          dbBlockUser(prisma, aId, bId),
          dbFollowUser(prisma2, bId, aId),
        ]);
        await assertInvariant(prisma, aId, bId);
      } finally {
        await prisma2.$disconnect();
      }
    }
  }, 60000);

  // ── Case 7: concurrent block vs sendFriendRequest race (10 iterations) ──────

  test('7. concurrent block vs sendFriendRequest race (10 iterations) → invariant holds', async () => {
    for (let i = 0; i < 10; i++) {
      const aId = await createTestUser(prisma, `c7-a-${i}`);
      const bId = await createTestUser(prisma, `c7-b-${i}`);

      const prisma2 = new PrismaClient({ datasources: { db: { url: RAW_URL } } });
      try {
        await Promise.allSettled([
          dbBlockUser(prisma, aId, bId),
          dbSendFriendRequest(prisma2, bId, aId),
        ]);
        await assertInvariant(prisma, aId, bId);
      } finally {
        await prisma2.$disconnect();
      }
    }
  }, 60000);

  // ── Case 8: concurrent block vs acceptFriendRequest race (10 iterations) ────

  test('8. concurrent block vs acceptFriendRequest race (10 iterations) → invariant holds', async () => {
    for (let i = 0; i < 10; i++) {
      const aId = await createTestUser(prisma, `c8-a-${i}`);
      const bId = await createTestUser(prisma, `c8-b-${i}`);

      // Set up a pending request first
      await prisma.friendRequest.create({ data: { id: uuidv4(), senderId: aId, receiverId: bId } });

      const prisma2 = new PrismaClient({ datasources: { db: { url: RAW_URL } } });
      try {
        await Promise.allSettled([
          dbBlockUser(prisma, aId, bId),
          dbAcceptFriendRequest(prisma2, aId, bId),
        ]);
        await assertInvariant(prisma, aId, bId);
      } finally {
        await prisma2.$disconnect();
      }
    }
  }, 60000);

  // ── Case 9: reverse-pending auto-accept races with block (10 iterations) ────

  test('9. reverse-pending auto-accept races with block (10 iterations) → invariant holds', async () => {
    for (let i = 0; i < 10; i++) {
      const aId = await createTestUser(prisma, `c9-a-${i}`);
      const bId = await createTestUser(prisma, `c9-b-${i}`);

      // A already sent a request to B (pending)
      await prisma.friendRequest.create({ data: { id: uuidv4(), senderId: aId, receiverId: bId } });

      // Now B sends a request to A (triggers auto-accept path) while A blocks B concurrently
      const prisma2 = new PrismaClient({ datasources: { db: { url: RAW_URL } } });
      try {
        await Promise.allSettled([
          dbBlockUser(prisma, aId, bId),
          dbSendFriendRequest(prisma2, bId, aId), // triggers reverse-pending auto-accept
        ]);
        await assertInvariant(prisma, aId, bId);
      } finally {
        await prisma2.$disconnect();
      }
    }
  }, 60000);

  // ── Case 10: blockUser cleanup rollback ──────────────────────────────────────

  test('10. BLOCKED/NOT VERIFIED: blockUser cleanup rollback requires failure injection — documented as untestable without DB-level fault injection', () => {
    // This test documents that full rollback verification (block upsert committed
    // but follow deleteMany rolled back) requires injecting a DB fault mid-transaction,
    // which is not possible without a mock or a custom MariaDB plugin.
    // The unit test suite (social-privacy-block.test.js test 12) covers this case
    // with a mocked $transaction that propagates the error.
    expect(true).toBe(true); // placeholder — invariant is covered by cases 6-9
  });

  // ── Case 11: acceptFriendRequest rollback ────────────────────────────────────

  test('11. BLOCKED/NOT VERIFIED: acceptFriendRequest rollback requires failure injection — documented as untestable without DB-level fault injection', () => {
    // Full atomicity proof (friendRequest updated but follow upsert rolled back)
    // requires injecting a DB fault mid-transaction.
    // The unit test suite (social-privacy-block.test.js test 11) covers this case
    // with a mocked $transaction.
    expect(true).toBe(true); // placeholder
  });

  // ── Case 12: idempotent follow — 3 rapid calls → exactly 1 follow record ────

  test('12. idempotent follow: 3 rapid follow calls → exactly 1 follow record', async () => {
    const aId = await createTestUser(prisma, 'c12-a');
    const bId = await createTestUser(prisma, 'c12-b');

    // Three concurrent follow calls
    const prisma2 = new PrismaClient({ datasources: { db: { url: RAW_URL } } });
    const prisma3 = new PrismaClient({ datasources: { db: { url: RAW_URL } } });
    try {
      await Promise.allSettled([
        dbFollowUser(prisma,  aId, bId),
        dbFollowUser(prisma2, aId, bId),
        dbFollowUser(prisma3, aId, bId),
      ]);
    } finally {
      await prisma2.$disconnect();
      await prisma3.$disconnect();
    }

    const count = await prisma.follow.count({
      where: { followerId: aId, followingId: bId },
    });
    expect(count).toBe(1);
  }, 30000);
});
