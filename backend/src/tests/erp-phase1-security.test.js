'use strict';
/**
 * ERP Phase 1 Security Remediation Tests
 * ─────────────────────────────────────────────────────────────────────────────
 * SEC-001: student-report routes require school isolation + RBAC
 * SEC-002: createBehaviorLog rejects cross-school student
 * SEC-003: unlinkStudent requires guardian school isolation
 * SEC-006: grades report scoped to schoolId
 * P2-006:  behavior notifications use createMany (batch)
 */

jest.mock('../utils/prisma');
jest.mock('../utils/redis', () => ({
  isRedisReady:       jest.fn(() => false),
  getCache:           jest.fn().mockResolvedValue(null),
  setCache:           jest.fn().mockResolvedValue(undefined),
  deleteCache:        jest.fn().mockResolvedValue(undefined),
  deleteCachePattern: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../utils/jwt',              () => ({ verifyAccessToken: jest.fn() }));
jest.mock('../middleware/ipAllowlist',  () => (req, res, next) => next());
jest.mock('../sockets',                () => ({ getIo: jest.fn(() => null) }));
jest.mock('../middleware/audit.middleware', () => () => (req, res, next) => next());
jest.mock('../utils/email', () => ({ sendAttendanceAlert: jest.fn() }));

const request      = require('supertest');
const express      = require('express');
const cookieParser = require('cookie-parser');
const prisma       = require('../utils/prisma');
const { verifyAccessToken } = require('../utils/jwt');

const SCHOOL_A = 'school-a';
const SCHOOL_B = 'school-b';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function tok(id) { return `Bearer t-${id}`; }

function setupUser(userId, role, schoolId) {
  const u = { id: userId, role, status: 'ACTIVE', schoolId: schoolId || null,
    firstName: 'T', lastName: 'U', avatarUrl: null, deletedAt: null };
  verifyAccessToken.mockReturnValue({ userId, role, schoolId: u.schoolId });
  prisma.user.findUnique.mockResolvedValue(u);
  return u;
}

function setupMembership(userId, schoolId, role) {
  const m = { id: `mem-${userId}`, userId, schoolId, role, status: 'ACTIVE', deletedAt: null };
  prisma.schoolMembership.findFirst.mockImplementation(({ where }) => {
    if (where.userId === userId && where.schoolId === schoolId && where.deletedAt === null) {
      return Promise.resolve(m);
    }
    return Promise.resolve(null);
  });
  prisma.schoolMembership.findUnique.mockImplementation(({ where }) => {
    const uid = where.userId_schoolId?.userId   || where.userId;
    const sid = where.userId_schoolId?.schoolId || where.schoolId;
    if (uid === userId && sid === schoolId) return Promise.resolve(m);
    return Promise.resolve(null);
  });
  return m;
}

// ─── App builders ─────────────────────────────────────────────────────────────

function buildStudentReportApp() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/v1/reports', require('../routes/student-report.routes'));
  app.use((err, req, res, _next) => {
    res.status(err.status || err.statusCode || 500).json({ success: false, message: err.message });
  });
  return app;
}

function buildBehaviorApp() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/v1/behavior', require('../routes/behavior.routes'));
  app.use((err, req, res, _next) => {
    res.status(err.status || err.statusCode || 500).json({ success: false, message: err.message });
  });
  return app;
}

function buildGuardianApp() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/v1/guardians', require('../routes/guardian.routes'));
  app.use((err, req, res, _next) => {
    res.status(err.status || err.statusCode || 500).json({ success: false, message: err.message });
  });
  return app;
}

function buildReportApp() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/v1/reports', require('../routes/report.routes'));
  app.use((err, req, res, _next) => {
    res.status(err.status || err.statusCode || 500).json({ success: false, message: err.message });
  });
  return app;
}

// ─── beforeEach ───────────────────────────────────────────────────────────────

beforeEach(() => {
  jest.clearAllMocks();
  require('../utils/redis').isRedisReady.mockReturnValue(false);
  require('../utils/redis').getCache.mockResolvedValue(null);

  if (!prisma.schoolMembership) prisma.schoolMembership = {};
  if (!prisma.schoolMembership.findFirst)  prisma.schoolMembership.findFirst  = jest.fn().mockResolvedValue(null);
  if (!prisma.schoolMembership.findUnique) prisma.schoolMembership.findUnique = jest.fn().mockResolvedValue(null);
  if (!prisma.auditLog)   prisma.auditLog   = { create: jest.fn().mockResolvedValue({}) };
  if (!prisma.student)    prisma.student    = {};
  if (!prisma.teacher)    prisma.teacher    = {};
  if (!prisma.guardian)   prisma.guardian   = {};
  if (!prisma.guardianStudent) prisma.guardianStudent = {};
  if (!prisma.behaviorLog)     prisma.behaviorLog     = {};
  if (!prisma.notification)    prisma.notification    = {};
  if (!prisma.class)      prisma.class      = {};
  if (!prisma.grade)      prisma.grade      = {};
  if (!prisma.attendance) prisma.attendance = {};

  prisma.student.findFirst  = jest.fn().mockResolvedValue(null);
  prisma.student.findUnique = jest.fn().mockResolvedValue(null);
  prisma.teacher.findFirst  = jest.fn().mockResolvedValue(null);
  prisma.guardian.findFirst = jest.fn().mockResolvedValue(null);
  prisma.guardianStudent.findFirst = jest.fn().mockResolvedValue(null);
  prisma.guardianStudent.delete    = jest.fn().mockResolvedValue({});
  prisma.behaviorLog.create = jest.fn().mockResolvedValue(null);
  prisma.notification.create     = jest.fn().mockResolvedValue({});
  prisma.notification.createMany = jest.fn().mockResolvedValue({ count: 0 });
  prisma.class.findMany  = jest.fn().mockResolvedValue([]);
  prisma.grade.findMany  = jest.fn().mockResolvedValue([]);
  prisma.attendance.groupBy  = jest.fn().mockResolvedValue([]);
  prisma.attendance.findMany = jest.fn().mockResolvedValue([]);
  prisma.attendance.count    = jest.fn().mockResolvedValue(0);
});

// ═══════════════════════════════════════════════════════════════════════════════
// SEC-001: student-report routes — school isolation + RBAC
// ═══════════════════════════════════════════════════════════════════════════════

describe('SEC-001: student-report school isolation + RBAC', () => {
  let app;
  beforeAll(() => { app = buildStudentReportApp(); });

  test('cross-school studentId → 404', async () => {
    // User is in school-a but studentId belongs to school-b (findFirst returns null)
    setupUser('u-admin', 'MEMBER', SCHOOL_A);
    setupMembership('u-admin', SCHOOL_A, 'SCHOOL_ADMIN');
    // student.findFirst scoped to school-a returns null (cross-school UUID)
    prisma.student.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .get('/api/v1/reports/student/cross-school-student-uuid')
      .set('Authorization', tok('u-admin'))
      .set('x-school-id', SCHOOL_A);

    expect(res.status).toBe(404);
    expect(res.body.message).toMatch(/student not found/i);
  });

  test('STUDENT accessing another student → 403', async () => {
    setupUser('u-stu', 'MEMBER', SCHOOL_A);
    setupMembership('u-stu', SCHOOL_A, 'STUDENT');
    // student found in school but userId !== req.user.id
    prisma.student.findFirst.mockResolvedValue({ id: 'other-stu-id', userId: 'some-other-user' });

    const res = await request(app)
      .get('/api/v1/reports/student/other-stu-id')
      .set('Authorization', tok('u-stu'))
      .set('x-school-id', SCHOOL_A);

    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/access denied/i);
  });

  test('GUARDIAN accessing non-linked student → 403', async () => {
    setupUser('u-grd', 'MEMBER', SCHOOL_A);
    setupMembership('u-grd', SCHOOL_A, 'GUARDIAN');
    // student exists in school
    prisma.student.findFirst.mockResolvedValue({ id: 'stu-id', userId: 'some-student-user' });
    // guardian link not found
    prisma.guardianStudent.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .get('/api/v1/reports/student/stu-id')
      .set('Authorization', tok('u-grd'))
      .set('x-school-id', SCHOOL_A);

    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/access denied/i);
  });

  test('SCHOOL_ADMIN accessing own school student → 200', async () => {
    setupUser('u-sa', 'MEMBER', SCHOOL_A);
    setupMembership('u-sa', SCHOOL_A, 'SCHOOL_ADMIN');
    prisma.student.findFirst.mockResolvedValue({ id: 'stu-id', userId: 'some-student-user' });
    prisma.student.findUnique.mockResolvedValue({
      id: 'stu-id', studentId: 'S001',
      user: { firstName: 'Ali', lastName: 'Hassan', email: 'ali@school.com', avatarUrl: null },
      school: { name: 'Test School' },
      enrollments: []
    });
    prisma.attendance.groupBy.mockResolvedValue([]);
    prisma.attendance.findMany.mockResolvedValue([]);

    const res = await request(app)
      .get('/api/v1/reports/student/stu-id')
      .set('Authorization', tok('u-sa'))
      .set('x-school-id', SCHOOL_A);

    expect(res.status).toBe(200);
  });

  test('unauthenticated request → 401', async () => {
    const res = await request(app).get('/api/v1/reports/student/any-id');
    expect(res.status).toBe(401);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// SEC-002: createBehaviorLog — cross-school student check
// ═══════════════════════════════════════════════════════════════════════════════

describe('SEC-002: createBehaviorLog cross-school rejection', () => {
  let app;
  beforeAll(() => { app = buildBehaviorApp(); });

  test('student from different school → 404', async () => {
    setupUser('u-teacher', 'MEMBER', SCHOOL_A);
    setupMembership('u-teacher', SCHOOL_A, 'TEACHER');
    // findFirst for school-scoped student returns null (cross-school)
    prisma.student.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .post('/api/v1/behavior')
      .set('Authorization', tok('u-teacher'))
      .set('x-school-id', SCHOOL_A)
      .send({ studentId: 'school-b-student', type: 'NEGATIVE', category: 'Cheating', points: 10, description: 'Test' });

    expect(res.status).toBe(404);
    expect(res.body.message).toMatch(/student not found/i);
    expect(prisma.behaviorLog.create).not.toHaveBeenCalled();
  });

  test('student in same school proceeds past school check', async () => {
    setupUser('u-teacher2', 'MEMBER', SCHOOL_A);
    setupMembership('u-teacher2', SCHOOL_A, 'TEACHER');
    // school check passes
    prisma.student.findFirst.mockResolvedValue({ id: 'stu-a', schoolId: SCHOOL_A });
    // teacher profile found
    prisma.teacher.findFirst.mockResolvedValue({ id: 'tch-1', userId: 'u-teacher2' });
    // behaviorLog.create returns a full log object
    prisma.behaviorLog.create.mockResolvedValue({
      id: 'log-1', studentId: 'stu-a', type: 'NEGATIVE', category: 'Cheating', points: -10,
      student: { user: { firstName: 'Ali', lastName: 'H' }, guardianLinks: [] },
      teacher: { user: { firstName: 'T', lastName: 'T' } }
    });

    const res = await request(app)
      .post('/api/v1/behavior')
      .set('Authorization', tok('u-teacher2'))
      .set('x-school-id', SCHOOL_A)
      .send({ studentId: 'stu-a', type: 'NEGATIVE', category: 'Cheating', points: 10, description: 'Test' });

    expect(res.status).toBe(201);
    expect(prisma.behaviorLog.create).toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// SEC-003: unlinkStudent — guardian school isolation
// ═══════════════════════════════════════════════════════════════════════════════

describe('SEC-003: unlinkStudent cross-school rejection', () => {
  let app;
  beforeAll(() => { app = buildGuardianApp(); });

  test('guardian from different school → 404', async () => {
    setupUser('u-admin', 'MEMBER', SCHOOL_A);
    setupMembership('u-admin', SCHOOL_A, 'SCHOOL_ADMIN');
    // guardian findFirst scoped to school-a returns null
    prisma.guardian.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .delete('/api/v1/guardians/school-b-guardian/students/any-student')
      .set('Authorization', tok('u-admin'))
      .set('x-school-id', SCHOOL_A);

    expect(res.status).toBe(404);
    expect(res.body.message).toMatch(/guardian not found/i);
    expect(prisma.guardianStudent.delete).not.toHaveBeenCalled();
  });

  test('guardian in same school → delete succeeds', async () => {
    setupUser('u-admin2', 'MEMBER', SCHOOL_A);
    setupMembership('u-admin2', SCHOOL_A, 'SCHOOL_ADMIN');
    // R2 fix: unlinkStudent now validates both guardian AND student sides (Promise.all)
    prisma.guardian.findFirst.mockResolvedValue({ id: 'grd-a', schoolId: SCHOOL_A });
    prisma.student.findFirst.mockResolvedValue({ id: 'stu-a', schoolId: SCHOOL_A });
    prisma.guardianStudent.delete.mockResolvedValue({});

    const res = await request(app)
      .delete('/api/v1/guardians/grd-a/students/stu-a')
      .set('Authorization', tok('u-admin2'))
      .set('x-school-id', SCHOOL_A);

    expect(res.status).toBe(200);
    expect(prisma.guardianStudent.delete).toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// SEC-006: grades report — schoolId filter
// ═══════════════════════════════════════════════════════════════════════════════

describe('SEC-006: grades report school scoping', () => {
  let app;
  beforeAll(() => { app = buildReportApp(); });

  test('cross-school classId → empty result (not leaking data)', async () => {
    setupUser('u-staff', 'MEMBER', SCHOOL_A);
    setupMembership('u-staff', SCHOOL_A, 'SCHOOL_ADMIN');
    // school only has class-a-1; classId=class-b-99 is from school B
    prisma.class.findMany.mockResolvedValue([{ id: 'class-a-1' }]);

    const res = await request(app)
      .get('/api/v1/reports/grades?classId=class-b-99')
      .set('Authorization', tok('u-staff'))
      .set('x-school-id', SCHOOL_A);

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
    expect(prisma.grade.findMany).not.toHaveBeenCalled();
  });

  test('no classId → scoped to all school classes', async () => {
    setupUser('u-staff2', 'MEMBER', SCHOOL_A);
    setupMembership('u-staff2', SCHOOL_A, 'SCHOOL_ADMIN');
    prisma.class.findMany.mockResolvedValue([{ id: 'class-a-1' }, { id: 'class-a-2' }]);
    prisma.grade.findMany.mockResolvedValue([]);

    const res = await request(app)
      .get('/api/v1/reports/grades')
      .set('Authorization', tok('u-staff2'))
      .set('x-school-id', SCHOOL_A);

    expect(res.status).toBe(200);
    // grade.findMany called with classId: { in: ['class-a-1', 'class-a-2'] }
    const whereArg = prisma.grade.findMany.mock.calls[0][0].where;
    expect(whereArg.classId).toEqual({ in: ['class-a-1', 'class-a-2'] });
  });

  test('valid classId from same school → returns grades', async () => {
    setupUser('u-staff3', 'MEMBER', SCHOOL_A);
    setupMembership('u-staff3', SCHOOL_A, 'SCHOOL_ADMIN');
    prisma.class.findMany.mockResolvedValue([{ id: 'class-a-1' }]);
    prisma.grade.findMany.mockResolvedValue([
      { id: 'g1', student: { user: { firstName: 'Ali', lastName: 'H' } }, class: { name: 'Math' },
        category: null, title: 'Quiz 1', type: 'QUIZ', score: 80, maxScore: 100,
        percentage: 80, letterGrade: 'B', gradedAt: new Date() }
    ]);

    const res = await request(app)
      .get('/api/v1/reports/grades?classId=class-a-1')
      .set('Authorization', tok('u-staff3'))
      .set('x-school-id', SCHOOL_A);

    expect(res.status).toBe(200);
    expect(prisma.grade.findMany).toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// B1: grade transcript PDF export — passing threshold from SchoolSettings
// ═══════════════════════════════════════════════════════════════════════════════

describe('B1: student grade transcript PDF export', () => {
  let app;
  beforeAll(() => { app = buildStudentReportApp(); });

  test('SCHOOL_ADMIN → 200 with PDF stream (settings.passingGrade, not School.passingScore)', async () => {
    setupUser('u-sa', 'MEMBER', SCHOOL_A);
    setupMembership('u-sa', SCHOOL_A, 'SCHOOL_ADMIN');
    prisma.student.findFirst.mockResolvedValue({ id: 'stu-id', userId: 'some-student-user' });
    prisma.student.findUnique.mockResolvedValue({
      id: 'stu-id', studentId: 'S001',
      user: { firstName: 'Ali', lastName: 'Hassan' },
      school: { name: 'Test School', settings: { passingGrade: 60 } },
      enrollments: [{ class: { name: 'Math 101' } }]
    });
    prisma.grade.findMany.mockResolvedValue([
      { score: 80, maxScore: 100, createdAt: new Date('2025-01-10'), title: 'Quiz 1',
        class: { name: 'Math 101' }, term: { name: 'Term 1' } },
      { score: 40, maxScore: 100, createdAt: new Date('2025-02-10'), title: 'Quiz 2',
        class: { name: 'Math 101' }, term: { name: 'Term 1' } }
    ]);

    const res = await request(app)
      .get('/api/v1/reports/student/stu-id/grades/export/pdf')
      .set('Authorization', tok('u-sa'))
      .set('x-school-id', SCHOOL_A);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/pdf/);
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="grades-S001-\d+\.pdf"$/);
    // PDF magic bytes — a real document was streamed
    expect(res.body && res.body.length ? res.body.toString('latin1').slice(0, 5) : '').toBe('%PDF-');

    // B1 regression guard: threshold is read via the settings relation, never a
    // nonexistent School.passingScore select (which fails Prisma validation → 500).
    const includeArg = prisma.student.findUnique.mock.calls[0]?.[0]?.include;
    expect(JSON.stringify(includeArg)).not.toContain('passingScore');
    expect(includeArg.school.select).toEqual({ name: true, settings: { select: { passingGrade: true } } });
    expect(prisma.grade.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { studentId: 'stu-id', deletedAt: null }
    }));
  });

  test('cross-school studentId → 404 before any PDF is generated', async () => {
    setupUser('u-sa2', 'MEMBER', SCHOOL_A);
    setupMembership('u-sa2', SCHOOL_A, 'SCHOOL_ADMIN');
    prisma.student.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .get('/api/v1/reports/student/cross-school-stu/grades/export/pdf')
      .set('Authorization', tok('u-sa2'))
      .set('x-school-id', SCHOOL_A);

    expect(res.status).toBe(404);
    expect(res.body.message).toMatch(/student not found/i);
  });
});



// ═══════════════════════════════════════════════════════════════════════════════
// P2-006: behavior notifications use createMany
// ═══════════════════════════════════════════════════════════════════════════════

describe('P2-006: behavior guardian notifications batched', () => {
  test('createMany called instead of per-loop create', async () => {
    // Test the controller function directly
    const { createBehaviorLog } = require('../controllers/behavior.controller');

    const guardianLinks = [
      { guardian: { user: { id: 'g-user-1', email: 'g1@test.com' } } },
      { guardian: { user: { id: 'g-user-2', email: 'g2@test.com' } } }
    ];

    prisma.student.findFirst.mockResolvedValue({ id: 'stu-a', schoolId: SCHOOL_A });
    // Teacher exists so the TEACHER profile check passes
    prisma.teacher.findFirst.mockResolvedValue({ id: 'tch-1', userId: 'u-teacher' });
    prisma.behaviorLog.create.mockResolvedValue({
      id: 'log-1', studentId: 'stu-a', type: 'NEGATIVE',
      student: { user: { firstName: 'Ali', lastName: 'H' }, guardianLinks },
      teacher: null
    });
    prisma.notification.createMany.mockResolvedValue({ count: 2 });

    const req = {
      body: { studentId: 'stu-a', type: 'NEGATIVE', category: 'Lateness', points: 5, description: 'Late', date: null },
      user: { id: 'u-teacher', role: 'TEACHER' },
      schoolId: SCHOOL_A,
      schoolMembership: { role: 'TEACHER' }
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    await createBehaviorLog(req, res, next);

    // createMany must be used (not individual create)
    expect(prisma.notification.createMany).toHaveBeenCalledTimes(1);
    const { data } = prisma.notification.createMany.mock.calls[0][0];
    expect(data).toHaveLength(2);
    expect(data[0].userId).toBe('g-user-1');
    expect(data[1].userId).toBe('g-user-2');
    // individual create must NOT have been called for notifications
    expect(prisma.notification.create).not.toHaveBeenCalled();
  });
});
