'use strict';
/**
 * HALQA Fees Module — P0/P1 Remediation Authorization Tests
 * ─────────────────────────────────────────────────────────────────────────────
 * FEE-P0-001 — Role-based fee visibility in GET /fees
 * FEE-P1-001 — Student school-ownership on POST /fees
 * FEE-P1-002 — PAID-fee deletion block + soft delete
 * FEE-P1-003 — School scoping on pay / waive / delete / checkout
 *
 * All Prisma / Redis / Stripe calls are mocked. No DB, no network.
 */

jest.mock('../utils/prisma', () => {
  const fee = (overrides = {}) => ({
    id: 'fee-1',
    schoolId: 'school-a',
    studentId: 'stu-1',
    feeType: 'TUITION',
    amount: 100,
    status: 'PENDING',
    dueDate: null,
    paidAt: null,
    deletedAt: null,
    createdAt: new Date('2026-01-01'),
    ...overrides,
  });

  return {
    user: {
      findUnique: jest.fn(),
    },
    schoolMembership: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
    },
    student: {
      findFirst: jest.fn(),
    },
    guardian: {
      findFirst: jest.fn(),
    },
    feeRecord: {
      findFirst: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn(),
      count: jest.fn().mockResolvedValue(0),
      aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      delete: jest.fn(),
    },
    $disconnect: jest.fn(),
    __feeFactory: fee,
  };
});

jest.mock('../utils/redis', () => ({
  isRedisReady: jest.fn(() => false),
  getCache: jest.fn().mockResolvedValue(null),
  setCache: jest.fn().mockResolvedValue(true),
  deleteCache: jest.fn().mockResolvedValue(true),
  deleteCachePattern: jest.fn().mockResolvedValue(true),
}));

jest.mock('stripe', () => {
  return jest.fn().mockImplementation(() => ({
    checkout: {
      sessions: {
        create: jest.fn().mockResolvedValue({ id: 'cs_mock', url: 'https://checkout.stripe.com/test' }),
      },
    },
  }));
});

const request      = require('supertest');
const express      = require('express');
const cookieParser = require('cookie-parser');
const prisma       = require('../utils/prisma');
const { generateAccessToken } = require('../utils/jwt');

// ─── Fixtures ────────────────────────────────────────────────────────────────
const SCHOOL_A = 'school-a';
const SCHOOL_B = 'school-b';

const USERS = {
  student:   { id: 'u-student',  role: 'STUDENT',     status: 'ACTIVE', schoolId: SCHOOL_A, deletedAt: null },
  guardian:  { id: 'u-guardian', role: 'GUARDIAN',   status: 'ACTIVE', schoolId: SCHOOL_A, deletedAt: null },
  teacher:   { id: 'u-teacher',  role: 'TEACHER',    status: 'ACTIVE', schoolId: SCHOOL_A, deletedAt: null },
  admin:     { id: 'u-admin',    role: 'SCHOOL_ADMIN', status: 'ACTIVE', schoolId: SCHOOL_A, deletedAt: null },
};

const MEMBERSHIPS = {
  student:  { id: 'm1', userId: 'u-student',  schoolId: SCHOOL_A, role: 'STUDENT',     status: 'ACTIVE' },
  guardian: { id: 'm2', userId: 'u-guardian', schoolId: SCHOOL_A, role: 'GUARDIAN',   status: 'ACTIVE' },
  teacher:  { id: 'm3', userId: 'u-teacher',  schoolId: SCHOOL_A, role: 'TEACHER',    status: 'ACTIVE' },
  admin:    { id: 'm4', userId: 'u-admin',    schoolId: SCHOOL_A, role: 'SCHOOL_ADMIN', status: 'ACTIVE' },
};

function tokenFor(userKey) {
  const u = USERS[userKey];
  return generateAccessToken({ userId: u.id, role: u.role, schoolId: u.schoolId });
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/v1/fees', require('../routes/fee.routes'));
  app.use((err, req, res, _next) => {
    res.status(err.status || err.statusCode || 500).json({ success: false, message: err.message });
  });
  return app;
}

// Per-test user injection: prisma.user.findUnique returns the current user
function setUser(userKey) {
  const u = USERS[userKey];
  prisma.user.findUnique.mockResolvedValue({ ...u, firstName: 'Test', lastName: 'User', email: 't@halqa.app' });
  prisma.schoolMembership.findFirst.mockImplementation(({ where }) => {
    if (where.schoolId !== SCHOOL_A) return Promise.resolve(null); // cross-school → no membership
    const m = Object.values(MEMBERSHIPS).find(mm => mm.userId === where.userId);
    return Promise.resolve(m || null);
  });
}

const FEE_STUDENT_1 = { id: 'fee-1', schoolId: SCHOOL_A, studentId: 'stu-1', status: 'PENDING', amount: 100 };
const FEE_STUDENT_2 = { id: 'fee-2', schoolId: SCHOOL_A, studentId: 'stu-2', status: 'PENDING', amount: 200 };

// ─── FEE-P0-001 — GET /fees role filtering ──────────────────────────────────
describe('FEE-P0-001: GET /fees role-based filtering', () => {
  let app;
  beforeEach(() => {
    jest.clearAllMocks();
    app = buildApp();
  });

  test('student gets only their own fees (not school-wide)', async () => {
    setUser('student');
    prisma.student.findFirst.mockResolvedValue({ id: 'stu-1' });
    prisma.feeRecord.findMany.mockResolvedValue([
      { ...FEE_STUDENT_1, student: { user: { firstName: 'A', lastName: 'B' } } },
    ]);
    prisma.feeRecord.count.mockResolvedValue(1);

    const res = await request(app)
      .get('/api/v1/fees')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('student')}`);

    expect(res.status).toBe(200);
    // The main query where clause must scope to the student's own record
    const mainCall = prisma.feeRecord.findMany.mock.calls.find(
      c => c[0].orderBy
    );
    expect(mainCall[0].where.studentId).toBe('stu-1');
    expect(mainCall[0].where.schoolId).toBe(SCHOOL_A);
    // Summary now uses aggregate (Finding 7) — verify it is student-scoped too
    expect(prisma.feeRecord.aggregate).toHaveBeenCalled();
    const aggCall = prisma.feeRecord.aggregate.mock.calls[0];
    expect(aggCall[0].where.studentId).toBe('stu-1');
  });

  test('student with ?studentId=OTHER still gets only own fees', async () => {
    setUser('student');
    prisma.student.findFirst.mockResolvedValue({ id: 'stu-1' });
    prisma.feeRecord.findMany.mockResolvedValue([]);
    prisma.feeRecord.count.mockResolvedValue(0);

    const res = await request(app)
      .get('/api/v1/fees?studentId=stu-2')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('student')}`);

    expect(res.status).toBe(200);
    const mainCall = prisma.feeRecord.findMany.mock.calls.find(c => c[0].orderBy);
    expect(mainCall[0].where.studentId).toBe('stu-1');
  });

  test('guardian gets only linked students\' fees', async () => {
    setUser('guardian');
    prisma.guardian.findFirst.mockResolvedValue({
      id: 'guard-1',
      students: [{ studentId: 'stu-1' }, { studentId: 'stu-2' }],
    });
    prisma.feeRecord.findMany.mockResolvedValue([FEE_STUDENT_1, FEE_STUDENT_2]);
    prisma.feeRecord.count.mockResolvedValue(2);

    const res = await request(app)
      .get('/api/v1/fees')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('guardian')}`);

    expect(res.status).toBe(200);
    const mainCall = prisma.feeRecord.findMany.mock.calls.find(c => c[0].orderBy);
    expect(mainCall[0].where.studentId).toEqual({ in: ['stu-1', 'stu-2'] });
    expect(mainCall[0].where.schoolId).toBe(SCHOOL_A);
  });

  test('guardian with ?studentId=UNLINKED gets 403', async () => {
    setUser('guardian');
    prisma.guardian.findFirst.mockResolvedValue({
      id: 'guard-1',
      students: [{ studentId: 'stu-1' }],
    });

    const res = await request(app)
      .get('/api/v1/fees?studentId=stu-9')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('guardian')}`);

    expect(res.status).toBe(403);
  });

  test('guardian with ?studentId=LINKED narrows to that student', async () => {
    setUser('guardian');
    prisma.guardian.findFirst.mockResolvedValue({
      id: 'guard-1',
      students: [{ studentId: 'stu-1' }, { studentId: 'stu-2' }],
    });
    prisma.feeRecord.findMany.mockResolvedValue([FEE_STUDENT_1]);
    prisma.feeRecord.count.mockResolvedValue(1);

    const res = await request(app)
      .get('/api/v1/fees?studentId=stu-1')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('guardian')}`);

    expect(res.status).toBe(200);
    const mainCall = prisma.feeRecord.findMany.mock.calls.find(c => c[0].orderBy);
    expect(mainCall[0].where.studentId).toBe('stu-1');
  });

  test('teacher gets school-wide fees (schoolId-scoped)', async () => {
    setUser('teacher');
    prisma.feeRecord.findMany.mockResolvedValue([FEE_STUDENT_1, FEE_STUDENT_2]);
    prisma.feeRecord.count.mockResolvedValue(2);

    const res = await request(app)
      .get('/api/v1/fees')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('teacher')}`);

    expect(res.status).toBe(200);
    const mainCall = prisma.feeRecord.findMany.mock.calls.find(c => c[0].orderBy);
    expect(mainCall[0].where.schoolId).toBe(SCHOOL_A);
    expect(mainCall[0].where.studentId).toBeUndefined();
  });

  test('school admin gets school-wide fees (schoolId-scoped)', async () => {
    setUser('admin');
    prisma.feeRecord.findMany.mockResolvedValue([FEE_STUDENT_1, FEE_STUDENT_2]);
    prisma.feeRecord.count.mockResolvedValue(2);

    const res = await request(app)
      .get('/api/v1/fees')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('admin')}`);

    expect(res.status).toBe(200);
    const mainCall = prisma.feeRecord.findMany.mock.calls.find(c => c[0].orderBy);
    expect(mainCall[0].where.schoolId).toBe(SCHOOL_A);
  });

  test('cross-school context is rejected (no membership in school B)', async () => {
    setUser('admin');
    const res = await request(app)
      .get('/api/v1/fees')
      .set('x-school-id', SCHOOL_B)
      .set('Authorization', `Bearer ${tokenFor('admin')}`);

    expect(res.status).toBe(403);
  });

  test('unauthenticated request → 401', async () => {
    const res = await request(app)
      .get('/api/v1/fees')
      .set('x-school-id', SCHOOL_A);
    expect(res.status).toBe(401);
  });
});

// ─── FEE-P1-001 — POST /fees student ownership ───────────────────────────────
describe('FEE-P1-001: POST /fees student school-ownership', () => {
  let app;
  beforeEach(() => {
    jest.clearAllMocks();
    app = buildApp();
    process.env.STRIPE_SECRET_KEY = 'sk_test_unit_key';
  });

  test('valid student in same school → fee created with server schoolId', async () => {
    setUser('admin');
    prisma.feeRecord.findFirst.mockResolvedValue(null); // no dedup hit
    prisma.student.findFirst.mockResolvedValue({ id: 'stu-1', schoolId: SCHOOL_A });
    prisma.feeRecord.create.mockResolvedValue({ id: 'fee-new', schoolId: SCHOOL_A, studentId: 'stu-1', status: 'PENDING' });

    const res = await request(app)
      .post('/api/v1/fees')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('admin')}`)
      .send({ studentId: 'stu-1', amount: 150, feeType: 'TUITION' });

    expect(res.status).toBe(201);
    // Ownership check: student looked up within the authorized school
    expect(prisma.student.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'stu-1', schoolId: SCHOOL_A }) })
    );
    // Created fee uses the server-derived schoolId
    expect(prisma.feeRecord.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ studentId: 'stu-1', schoolId: SCHOOL_A }) })
    );
  });

  test('student from a different school → 404', async () => {
    setUser('admin');
    prisma.feeRecord.findFirst.mockResolvedValue(null);
    prisma.student.findFirst.mockResolvedValue(null); // school-scoped lookup finds nothing

    const res = await request(app)
      .post('/api/v1/fees')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('admin')}`)
      .send({ studentId: 'stu-b', amount: 150, feeType: 'TUITION' });

    expect(res.status).toBe(404);
    expect(prisma.feeRecord.create).not.toHaveBeenCalled();
  });

  test('non-existent studentId → 404', async () => {
    setUser('admin');
    prisma.feeRecord.findFirst.mockResolvedValue(null);
    prisma.student.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .post('/api/v1/fees')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('admin')}`)
      .send({ studentId: 'stu-ghost', amount: 150, feeType: 'TUITION' });

    expect(res.status).toBe(404);
    expect(prisma.feeRecord.create).not.toHaveBeenCalled();
  });

  test('client-provided schoolId in body cannot override server authorization', async () => {
    setUser('admin');
    prisma.feeRecord.findFirst.mockResolvedValue(null);
    prisma.student.findFirst.mockResolvedValue(null);
    // No x-school-id header — the body claims school-b; the membership
    // lookup for school-b must fail → 403, no fee created.
    const res = await request(app)
      .post('/api/v1/fees')
      .set('Authorization', `Bearer ${tokenFor('admin')}`)
      .send({ studentId: 'stu-1', amount: 150, feeType: 'TUITION', schoolId: SCHOOL_B });

    expect(res.status).toBe(403);
    expect(prisma.feeRecord.create).not.toHaveBeenCalled();
  });
});

// ─── FEE-P1-002 — DELETE PAID guard + soft delete ─────────────────────────────
describe('FEE-P1-002: DELETE /fees/:id PAID guard + soft delete', () => {
  let app;
  beforeEach(() => {
    jest.clearAllMocks();
    app = buildApp();
  });

  test('PAID fee DELETE → 400, no deletion', async () => {
    setUser('admin');
    prisma.feeRecord.findFirst.mockResolvedValue({ id: 'fee-1', schoolId: SCHOOL_A, status: 'PAID' });

    const res = await request(app)
      .delete('/api/v1/fees/fee-1')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('admin')}`);

    expect(res.status).toBe(400);
    expect(prisma.feeRecord.update).not.toHaveBeenCalled();
    expect(prisma.feeRecord.delete).not.toHaveBeenCalled();
  });

  test('UNPAID fee DELETE → soft-deleted (deletedAt set), record preserved', async () => {
    setUser('admin');
    prisma.feeRecord.findFirst.mockResolvedValue({ id: 'fee-1', schoolId: SCHOOL_A, status: 'PENDING' });
    prisma.feeRecord.update.mockResolvedValue({ id: 'fee-1', deletedAt: new Date() });

    const res = await request(app)
      .delete('/api/v1/fees/fee-1')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('admin')}`);

    expect(res.status).toBe(200);
    // Soft delete: deletedAt tombstone, NOT a hard delete
    expect(prisma.feeRecord.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'fee-1' }, data: expect.objectContaining({ deletedAt: expect.any(Date) }) })
    );
    expect(prisma.feeRecord.delete).not.toHaveBeenCalled();
  });

  test('soft-deleted fees do not appear in GET /fees list', async () => {
    setUser('admin');
    prisma.feeRecord.findMany.mockResolvedValue([]);
    prisma.feeRecord.count.mockResolvedValue(0);
    prisma.feeRecord.aggregate.mockResolvedValue({ _sum: { amount: 0 } });

    const res = await request(app)
      .get('/api/v1/fees')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('admin')}`);

    expect(res.status).toBe(200);
    const mainCall = prisma.feeRecord.findMany.mock.calls.find(c => c[0].orderBy);
    expect(mainCall[0].where.deletedAt).toBeNull();
    // Summary now uses prisma.feeRecord.aggregate (Finding 7 fix) — verify it was called
    // with deletedAt: null in the where clause.
    expect(prisma.feeRecord.aggregate).toHaveBeenCalled();
    const aggCall = prisma.feeRecord.aggregate.mock.calls[0];
    expect(aggCall[0].where.deletedAt).toBeNull();
  });

  test('financial history preserved: PAID fee row is never removed from the DB', async () => {
    setUser('admin');
    prisma.feeRecord.findFirst.mockResolvedValue({ id: 'fee-1', schoolId: SCHOOL_A, status: 'PAID' });

    await request(app)
      .delete('/api/v1/fees/fee-1')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('admin')}`);

    expect(prisma.feeRecord.delete).not.toHaveBeenCalled();
    expect(prisma.feeRecord.update).not.toHaveBeenCalled();
  });
});

// ─── FEE-P1-003 — school scoping on all four mutations ────────────────────────
describe('FEE-P1-003: school scoping on pay / waive / delete / checkout', () => {
  let app;
  beforeEach(() => {
    jest.clearAllMocks();
    app = buildApp();
    process.env.STRIPE_SECRET_KEY = 'sk_test_unit_key';
  });

  // ── PUT /:id/pay ──
  test('pay: same-school fee → proceeds', async () => {
    setUser('admin');
    prisma.feeRecord.findFirst.mockResolvedValue({ id: 'fee-1', schoolId: SCHOOL_A, status: 'PENDING' });
    prisma.feeRecord.updateMany.mockResolvedValue({ count: 1 });
    prisma.feeRecord.findUnique.mockResolvedValue({ id: 'fee-1', status: 'PAID' });

    const res = await request(app)
      .put('/api/v1/fees/fee-1/pay')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('admin')}`);

    expect(res.status).toBe(200);
    expect(prisma.feeRecord.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'fee-1', schoolId: SCHOOL_A }) })
    );
    // Finding 12: updateMany with full scope (schoolId + deletedAt) closes TOCTOU window
    expect(prisma.feeRecord.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'fee-1', schoolId: SCHOOL_A, deletedAt: null }) })
    );
  });

  test('pay: cross-school fee → 404 (no update)', async () => {
    setUser('admin');
    prisma.feeRecord.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .put('/api/v1/fees/fee-b/pay')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('admin')}`);

    expect(res.status).toBe(404);
    expect(prisma.feeRecord.update).not.toHaveBeenCalled();
  });

  test('pay: non-existent fee → 404', async () => {
    setUser('admin');
    prisma.feeRecord.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .put('/api/v1/fees/fee-ghost/pay')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('admin')}`);

    expect(res.status).toBe(404);
  });

  // ── PUT /:id/waive ──
  test('waive: same-school fee → proceeds', async () => {
    setUser('admin');
    prisma.feeRecord.findFirst.mockResolvedValue({ id: 'fee-1', schoolId: SCHOOL_A, status: 'PENDING' });
    prisma.feeRecord.updateMany.mockResolvedValue({ count: 1 });
    prisma.feeRecord.findUnique.mockResolvedValue({ id: 'fee-1', status: 'WAIVED' });

    const res = await request(app)
      .put('/api/v1/fees/fee-1/waive')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('admin')}`)
      .send({ reason: 'hardship' });

    expect(res.status).toBe(200);
    expect(prisma.feeRecord.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'fee-1', schoolId: SCHOOL_A }) })
    );
    // Finding 12: updateMany with full scope (schoolId + deletedAt) closes TOCTOU window
    expect(prisma.feeRecord.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'fee-1', schoolId: SCHOOL_A, deletedAt: null }) })
    );
  });

  test('waive: cross-school fee → 404', async () => {
    setUser('admin');
    prisma.feeRecord.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .put('/api/v1/fees/fee-b/waive')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('admin')}`);

    expect(res.status).toBe(404);
    expect(prisma.feeRecord.update).not.toHaveBeenCalled();
  });

  test('waive: non-existent fee → 404', async () => {
    setUser('admin');
    prisma.feeRecord.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .put('/api/v1/fees/fee-ghost/waive')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('admin')}`);

    expect(res.status).toBe(404);
  });

  // ── DELETE /:id ──
  test('delete: same-school UNPAID fee → proceeds (soft delete)', async () => {
    setUser('admin');
    prisma.feeRecord.findFirst.mockResolvedValue({ id: 'fee-1', schoolId: SCHOOL_A, status: 'PENDING' });
    prisma.feeRecord.update.mockResolvedValue({ id: 'fee-1', deletedAt: new Date() });

    const res = await request(app)
      .delete('/api/v1/fees/fee-1')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('admin')}`);

    expect(res.status).toBe(200);
    expect(prisma.feeRecord.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'fee-1', schoolId: SCHOOL_A }) })
    );
    expect(prisma.feeRecord.update).toHaveBeenCalled();
  });

  test('delete: cross-school fee → 404', async () => {
    setUser('admin');
    prisma.feeRecord.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .delete('/api/v1/fees/fee-b')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('admin')}`);

    expect(res.status).toBe(404);
    expect(prisma.feeRecord.update).not.toHaveBeenCalled();
    expect(prisma.feeRecord.delete).not.toHaveBeenCalled();
  });

  test('delete: non-existent fee → 404', async () => {
    setUser('admin');
    prisma.feeRecord.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .delete('/api/v1/fees/fee-ghost')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('admin')}`);

    expect(res.status).toBe(404);
  });

  // ── POST /:id/checkout ──
  const CHECKOUT_FEE = {
    id: 'fee-1',
    schoolId: SCHOOL_A,
    studentId: 'stu-1',
    feeType: 'TUITION',
    amount: 100,
    status: 'PENDING',
    description: null,
    student: {
      user: { firstName: 'A', lastName: 'B' },
      guardianLinks: [{ guardian: { userId: 'u-guardian' } }],
    },
  };

  test('checkout: same-school fee (admin) → session created, schoolId-scoped load', async () => {
    setUser('admin');
    prisma.feeRecord.findFirst.mockResolvedValue(CHECKOUT_FEE);

    const res = await request(app)
      .post('/api/v1/fees/fee-1/checkout')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('admin')}`);

    expect(res.status).toBe(200);
    expect(prisma.feeRecord.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'fee-1', schoolId: SCHOOL_A }) })
    );
  });

  test('checkout: same-school fee (linked guardian) → session created', async () => {
    setUser('guardian');
    prisma.feeRecord.findFirst.mockResolvedValue(CHECKOUT_FEE);

    const res = await request(app)
      .post('/api/v1/fees/fee-1/checkout')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('guardian')}`);

    expect(res.status).toBe(200);
    expect(prisma.feeRecord.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'fee-1', schoolId: SCHOOL_A }) })
    );
  });

  test('checkout: teacher (not admin, not guardian) → 403', async () => {
    setUser('teacher');
    prisma.feeRecord.findFirst.mockResolvedValue(CHECKOUT_FEE);

    const res = await request(app)
      .post('/api/v1/fees/fee-1/checkout')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('teacher')}`);

    expect(res.status).toBe(403);
  });

  test('checkout: cross-school fee → 404', async () => {
    setUser('admin');
    prisma.feeRecord.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .post('/api/v1/fees/fee-b/checkout')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('admin')}`);

    expect(res.status).toBe(404);
  });

  test('checkout: non-existent fee → 404', async () => {
    setUser('admin');
    prisma.feeRecord.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .post('/api/v1/fees/fee-ghost/checkout')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('admin')}`);

    expect(res.status).toBe(404);
  });

  // Finding 8: Student self-payment is intentionally blocked.
  // Awaits explicit product-owner approval before enabling.
  test('checkout: student (not admin, not guardian) → 403 (self-payment pinned)', async () => {
    setUser('student');
    // Fee belongs to a different student so no guardian overlap
    const FEE_OTHER = {
      id: 'fee-other', schoolId: SCHOOL_A, studentId: 'stu-99', status: 'PENDING',
      amount: 50, deletedAt: null,
      student: {
        user: { firstName: 'Other', lastName: 'Kid' },
        guardianLinks: [],  // no guardian link to u-student
      },
    };
    prisma.feeRecord.findFirst.mockResolvedValue(FEE_OTHER);

    const res = await request(app)
      .post('/api/v1/fees/fee-other/checkout')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('student')}`);

    expect(res.status).toBe(403);
  });
});

// ─── FEE-P1-002 / Finding 5 — WAIVED deletion guard ────────────────────────
describe('FEE-P1-002 / Finding 5: WAIVED fee deletion blocked', () => {
  let app;
  beforeEach(() => {
    jest.clearAllMocks();
    app = buildApp();
  });

  test('DELETE /fees/:id on WAIVED fee → 400', async () => {
    setUser('admin');
    prisma.feeRecord.findFirst.mockResolvedValue({
      id: 'fee-waived', schoolId: SCHOOL_A, studentId: 'stu-1',
      status: 'WAIVED', deletedAt: null, stripeSessionId: null,
    });

    const res = await request(app)
      .delete('/api/v1/fees/fee-waived')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('admin')}`);

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/waived/i);
    // Waiver history not destroyed — no delete call
    expect(prisma.feeRecord.update).not.toHaveBeenCalled();
  });
});

// ─── Finding 2 / open-session guard ─────────────────────────────────────────
describe('Finding 2: open Stripe session blocks deletion', () => {
  let app;
  beforeEach(() => {
    jest.clearAllMocks();
    app = buildApp();
  });

  test('DELETE /fees/:id when stripeSessionId is set (open checkout) → 409', async () => {
    setUser('admin');
    prisma.feeRecord.findFirst.mockResolvedValue({
      id: 'fee-open', schoolId: SCHOOL_A, studentId: 'stu-1',
      status: 'PENDING', deletedAt: null,
      stripeSessionId: 'cs_live_abc123',  // session persisted at checkout creation
    });

    const res = await request(app)
      .delete('/api/v1/fees/fee-open')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('admin')}`);

    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/checkout session/i);
    expect(prisma.feeRecord.update).not.toHaveBeenCalled();
  });

  test('DELETE /fees/:id when stripeSessionId is null (no open session) → 200', async () => {
    setUser('admin');
    prisma.feeRecord.findFirst.mockResolvedValue({
      id: 'fee-no-session', schoolId: SCHOOL_A, studentId: 'stu-1',
      status: 'PENDING', deletedAt: null, stripeSessionId: null,
    });
    prisma.feeRecord.update.mockResolvedValue({ id: 'fee-no-session', deletedAt: new Date() });

    const res = await request(app)
      .delete('/api/v1/fees/fee-no-session')
      .set('x-school-id', SCHOOL_A)
      .set('Authorization', `Bearer ${tokenFor('admin')}`);

    expect(res.status).toBe(200);
    expect(prisma.feeRecord.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ deletedAt: expect.any(Date) }) })
    );
  });
});
