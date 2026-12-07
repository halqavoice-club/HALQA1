'use strict';
/**
 * SCHOOL-CREATION — transaction rollback (C-08 / C-09, unit)
 * ─────────────────────────────────────────────────────────────────────────────
 * A real-DB failure injection is not possible through the HTTP surface, so
 * rollback semantics are proven here with a mocked `prisma.$transaction`
 * that faithfully models Prisma's interactive-transaction behavior:
 *
 *   - every tx.* write goes into a PENDING buffer,
 *   - if the callback resolves, the buffer is "committed" to a persisted store,
 *   - if the callback rejects, the buffer is DISCARDED — nothing persists.
 *
 * Covered:
 *   C-08  Failure during SchoolSettings creation rolls back school + membership
 *         (+ class) — nothing persists, no post-commit steps run.
 *   C-09  Failure during SchoolMembership creation rolls back school + settings.
 *   U-01  Happy path: school + settings + membership + class all commit, and
 *         User.role is never written (legacy User.schoolId update only).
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
jest.mock('../controllers/auth.controller', () => ({
  deleteGetMeCache: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../sockets', () => ({ getIo: jest.fn(() => null) }));

const request = require('supertest');
const express = require('express');
const cookieParser = require('cookie-parser');
const prisma = require('../utils/prisma');
const { verifyAccessToken } = require('../utils/jwt');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/v1/school-memberships', require('../routes/schoolMembership.routes'));
  app.use((err, req, res, _next) => {
    res.status(err.status || err.statusCode || 500).json({ success: false, message: err.message });
  });
  return app;
}

const MEMBER_BASE = 'member-';
let memberSeq = 0;

function setupMemberUser() {
  const MEMBER_ID = `${MEMBER_BASE}${++memberSeq}`; // unique per test — the 2-per-24h
  // school-creation rate limit would otherwise reject the 3rd test's request
  const u = {
    id: MEMBER_ID, role: 'MEMBER', status: 'ACTIVE',
    schoolId: null,
    firstName: 'M', lastName: 'C', avatarUrl: null, deletedAt: null,
  };
  verifyAccessToken.mockReturnValue({ userId: MEMBER_ID });
  prisma.user.findUnique.mockImplementation(({ where }) => {
    if (where.id === MEMBER_ID) return Promise.resolve(u);
    return Promise.resolve(null);
  });
  return { user: u, id: MEMBER_ID };
}

/**
 * Install a Prisma-interactive-transaction simulator.
 * tx.* writes are staged; on callback success they are flushed into
 * `committed`, on rejection they are discarded — mirroring Prisma rollback.
 */
function installTxSimulator() {
  const committed = { school: [], schoolSettings: [], schoolMembership: [], class: [] };
  const userUpdates = [];

  const makeTx = (stage) => ({
    school:           { create: jest.fn(async (args) => { const r = { id: 'school-1', ...args.data }; stage.school.push(r); return r; }) },
    schoolSettings:   { create: jest.fn(async (args) => { const r = { id: 'settings-1', ...args.data }; stage.schoolSettings.push(r); return r; }) },
    schoolMembership: { create: jest.fn(async (args) => { const r = { id: 'membership-1', ...args.data }; stage.schoolMembership.push(r); return r; }) },
    class:            { create: jest.fn(async (args) => { const r = { id: 'class-1', ...args.data }; stage.class.push(r); return r; }) },
    user:             { findUnique: jest.fn(async () => ({ schoolId: null, role: 'MEMBER' })),
                        update:   jest.fn(async (args) => { userUpdates.push(args); return {}; }) },
  });

  prisma.$transaction.mockImplementation(async (fn) => {
    const stage = { school: [], schoolSettings: [], schoolMembership: [], class: [] };
    const tx = makeTx(stage);
    const result = await fn(tx);
    // Callback resolved — commit (copy staged writes into the persisted store)
    for (const key of Object.keys(committed)) committed[key].push(...stage[key]);
    return result;
  });

  return { committed, userUpdates };
}

function validBody() {
  return { name: 'Rollback Test School', slug: `rb-${Date.now()}`, type: 'school' };
}

beforeEach(() => {
  jest.clearAllMocks();
  prisma.school.findUnique.mockResolvedValue(null); // slug not taken
});

describe('SCHOOL-CREATION — $transaction rollback (mocked tx)', () => {
  test('U-01 happy path: school + settings + membership + class all commit; User.role untouched', async () => {
    const { id: MEMBER_ID } = setupMemberUser();
    const { committed, userUpdates } = installTxSimulator();

    const res = await request(buildApp())
      .post('/api/v1/school-memberships/create-school')
      .set('Authorization', `Bearer t-${MEMBER_ID}`)
      .send(validBody());

    expect(res.status).toBe(201);
    expect(res.body.data.school.id).toBe('school-1');
    expect(res.body.data.membership.role).toBe('SCHOOL_ADMIN');
    expect(res.body.data.membership.status).toBe('ACTIVE');
    expect(res.body.data.defaultClass.name).toBe('General');

    // Everything persisted in one transaction
    expect(committed.school).toHaveLength(1);
    expect(committed.schoolSettings).toHaveLength(1);
    expect(committed.schoolMembership).toHaveLength(1);
    expect(committed.class).toHaveLength(1);

    // The legacy-compat User update (inside the tx) sets schoolId only —
    // the global role is NEVER written
    expect(userUpdates).toHaveLength(1);
    expect(userUpdates[0].where).toEqual({ id: MEMBER_ID });
    expect(userUpdates[0].data).toEqual({ schoolId: 'school-1' }); // no role key
    expect('role' in userUpdates[0].data).toBe(false);
  });

  test('C-08: SchoolSettings failure rolls back school and membership — nothing persists', async () => {
    const { id: MEMBER_ID } = setupMemberUser();
    const { committed } = installTxSimulator();

    // Make the settings step fail inside the transaction
    prisma.$transaction.mockImplementation(async (fn) => {
      const stage = { school: [], schoolSettings: [], schoolMembership: [], class: [] };
      const tx = {
        school:           { create: jest.fn(async (args) => { const r = { id: 'school-1', ...args.data }; stage.school.push(r); return r; }) },
        schoolSettings:   { create: jest.fn(async () => { throw new Error('settings insert failed (unique/timeout)'); }) },
        schoolMembership: { create: jest.fn(async (args) => { const r = { id: 'membership-1', ...args.data }; stage.schoolMembership.push(r); return r; }) },
        class:            { create: jest.fn(async (args) => { const r = { id: 'class-1', ...args.data }; stage.class.push(r); return r; }) },
        user:             { findUnique: jest.fn(async () => ({ schoolId: null, role: 'MEMBER' })),
                            update:   jest.fn(async () => ({})) },
      };
      try {
        await fn(tx);
      } catch (e) {
        // Rejection — discard the staged buffer: NOTHING commits
        throw e;
      }
      for (const key of Object.keys(committed)) committed[key].push(...stage[key]);
    });

    const res = await request(buildApp())
      .post('/api/v1/school-memberships/create-school')
      .set('Authorization', `Bearer t-${MEMBER_ID}`)
      .send(validBody());

    // The handler surfaces the transaction failure as a 500 — and crucially
    // nothing has been persisted
    expect(res.status).toBe(500);
    expect(committed.school).toHaveLength(0);        // no School row persisted
    expect(committed.schoolSettings).toHaveLength(0);
    expect(committed.schoolMembership).toHaveLength(0); // no membership persisted
    expect(committed.class).toHaveLength(0);

    // Post-commit steps must NOT have run
    expect(prisma.$executeRawUnsafe).not.toHaveBeenCalled(); // description write skipped
  });

  test('C-09: membership failure rolls back school and settings', async () => {
    const { id: MEMBER_ID } = setupMemberUser();
    const { committed } = installTxSimulator();

    prisma.$transaction.mockImplementation(async (fn) => {
      const stage = { school: [], schoolSettings: [], schoolMembership: [], class: [] };
      const tx = {
        school:           { create: jest.fn(async (args) => { const r = { id: 'school-1', ...args.data }; stage.school.push(r); return r; }) },
        schoolSettings:   { create: jest.fn(async (args) => { const r = { id: 'settings-1', ...args.data }; stage.schoolSettings.push(r); return r; }) },
        schoolMembership: { create: jest.fn(async () => { throw new Error('membership insert failed'); }) },
        class:            { create: jest.fn(async (args) => { const r = { id: 'class-1', ...args.data }; stage.class.push(r); return r; }) },
        user:             { findUnique: jest.fn(async () => ({ schoolId: null, role: 'MEMBER' })),
                            update:   jest.fn(async () => ({})) },
      };
      try {
        await fn(tx);
      } catch (e) {
        throw e; // rollback — staged writes discarded
      }
      for (const key of Object.keys(committed)) committed[key].push(...stage[key]);
    });

    const res = await request(buildApp())
      .post('/api/v1/school-memberships/create-school')
      .set('Authorization', `Bearer t-${MEMBER_ID}`)
      .send(validBody());

    expect(res.status).toBe(500);
    expect(committed.school).toHaveLength(0);          // school rolled back
    expect(committed.schoolSettings).toHaveLength(0);  // settings rolled back
    expect(committed.class).toHaveLength(0);
    expect(prisma.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  test('C-08 additional: SUPER_ADMIN is blocked before the transaction runs', async () => {
    const { user: u, id: MEMBER_ID } = setupMemberUser();
    u.role = 'SUPER_ADMIN';
    prisma.$transaction.mockClear();

    const res = await request(buildApp())
      .post('/api/v1/school-memberships/create-school')
      .set('Authorization', `Bearer t-${MEMBER_ID}`)
      .send(validBody());

    expect(res.status).toBe(403);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
