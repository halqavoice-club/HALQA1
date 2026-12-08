'use strict';
/**
 * ERP Phase 2 feature tests
 * ─────────────────────────────────────────────────────────────────────────────
 * P1-003  Behavior school-wide leaderboard
 *         - school isolation (only own school's students)
 *         - period filter (week / month / term / all)
 *         - classId filter (must belong to caller's school)
 *         - limit cap at 100
 *         - soft-deleted students excluded
 *         - points math (positive vs negative) and rank ordering
 *
 * P1-005  Announcement classIds filtering
 *         - STUDENT sees only school-wide + own-class announcements
 *         - SCHOOL_ADMIN sees all announcements
 *         - GUARDIAN sees announcements for linked students' classes
 *         - school isolation on the list query
 *
 * P1-006  Attendance in-app notification
 *         - ABSENT triggers notification.createMany for guardians
 *         - LATE uses the Late Arrival title
 *         - PRESENT does not create notifications
 *         - notification failure does not fail the attendance request
 *
 * All Prisma, email, socket, Redis, and logger calls are mocked.
 * No DB, no network, no external services.
 */
jest.mock('../utils/prisma');
jest.mock('../utils/email', () => ({ sendAttendanceAlert: jest.fn() }));
jest.mock('../sockets', () => ({ getIo: jest.fn(() => null) }));
jest.mock('../utils/logger', () => ({
  warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn()
}));
jest.mock('../utils/jwt', () => ({ verifyAccessToken: jest.fn() }));
jest.mock('../utils/redis', () => ({
  isRedisReady:       jest.fn(() => false),
  getCache:           jest.fn().mockResolvedValue(null),
  setCache:           jest.fn().mockResolvedValue(undefined),
  deleteCache:        jest.fn().mockResolvedValue(undefined),
  deleteCachePattern: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../middleware/ipAllowlist', () => (req, res, next) => next());
jest.mock('../middleware/audit.middleware', () => jest.fn(() => (req, res, next) => next()));
jest.mock('../utils/contentFilter', () => ({
  filterMiddleware: () => (req, res, next) => next(),
}));
jest.mock('../services/notification.service', () => ({ notifySchool: jest.fn() }));

const request = require('supertest');
const express = require('express');
const cookieParser = require('cookie-parser');
const prisma = require('../utils/prisma');
const { verifyAccessToken } = require('../utils/jwt');
const { sendAttendanceAlert } = require('../utils/email');
const logger = require('../utils/logger');

const {
  getBehaviorLeaderboard,
} = require('../controllers/behavior.controller');
const { markAttendance } = require('../controllers/attendance.controller');

// ─── Shared constants / helpers ───────────────────────────────────────────────

const SCHOOL_A = 'school-a';

function makeReq(overrides = {}) {
  return {
    body: {},
    params: {},
    query: {},
    user: { id: 'user-1', role: 'TEACHER' },
    schoolId: SCHOOL_A,
    schoolMembership: { role: 'TEACHER', status: 'ACTIVE' },
    ...overrides,
  };
}
function makeRes() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}

beforeEach(() => {
  jest.clearAllMocks();
  require('../utils/redis').isRedisReady.mockReturnValue(false);

  // Fresh model namespaces every run so mocks never leak between tests
  for (const m of [
    'user', 'schoolMembership', 'student', 'class', 'enrollment',
    'behaviorLog', 'announcement', 'guardian', 'guardianStudent',
    'teacher', 'teacherClass', 'attendance', 'attendanceLog', 'notification'
  ]) {
    prisma[m] = {};
  }
  prisma.user.findUnique = jest.fn().mockResolvedValue(null);
  prisma.schoolMembership.findFirst = jest.fn().mockResolvedValue(null);
  sendAttendanceAlert.mockResolvedValue(undefined);
});

// ═════════════════════════════════════════════════════════════════════════════
// P1-003 — Behavior school-wide leaderboard
// ═════════════════════════════════════════════════════════════════════════════

describe('P1-003: Behavior leaderboard', () => {
  function makeStudent(id, studentId, classIds) {
    return {
      id,
      studentId,
      user: { firstName: 'First', lastName: id, avatarUrl: null },
      enrollments: classIds.map(cid => ({
        class: { name: `Class ${cid}` }
      }))
    };
  }

  // Mock the database groupBy: entries = [{ studentId, type, sum, count }]
  function setupGroups(entries) {
    prisma.behaviorLog.groupBy = jest.fn().mockResolvedValue(
      entries.map(e => ({
        studentId: e.studentId,
        type: e.type,
        _sum: { points: e.sum },
        _count: { _all: e.count }
      }))
    );
  }

  // Mock the top-N student hydration
  function setupStudents(students) {
    prisma.student.findMany = jest.fn(({ where }) =>
      Promise.resolve(students.filter(s => where.id.in.includes(s.id)))
    );
  }

  test('school isolation — groupBy is scoped via student.schoolId', async () => {
    prisma.class.findFirst = jest.fn().mockResolvedValue(null);
    setupStudents([
      makeStudent('sa-1', 'STU-001', ['class-1']),
      makeStudent('sa-2', 'STU-002', ['class-1']),
    ]);
    setupGroups([
      { studentId: 'sa-1', type: 'POSITIVE', sum: 10, count: 1 },
      { studentId: 'sa-2', type: 'POSITIVE', sum: 5, count: 1 },
    ]);

    const res = makeRes();
    await getBehaviorLeaderboard(makeReq(), res, jest.fn());

    // The groupBy query must scope by the caller's school and exclude soft-deleted students
    const where = prisma.behaviorLog.groupBy.mock.calls[0][0].where;
    expect(where.student.schoolId).toBe(SCHOOL_A);
    expect(where.student.deletedAt).toBeNull();
    expect(where.deletedAt).toBeNull();
    // Only school-A students appear
    const ids = res.json.mock.calls[0][0].data.leaderboard.map(e => e.studentId);
    expect(ids).toEqual(expect.arrayContaining(['sa-1', 'sa-2']));
    expect(ids).not.toContain('sb-1');
  });

  test('empty result — no groupBy rows, empty leaderboard, 200', async () => {
    prisma.class.findFirst = jest.fn().mockResolvedValue(null);
    setupStudents([]);
    setupGroups([]);

    const res = makeRes();
    await getBehaviorLeaderboard(makeReq(), res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0].data.leaderboard).toEqual([]);
    // Hydration is skipped when there is nothing ranked
    expect(prisma.student.findMany).not.toHaveBeenCalled();
  });

  test('period filter — week/month/term add a createdAt window, all does not', async () => {
    prisma.class.findFirst = jest.fn().mockResolvedValue(null);
    setupStudents([makeStudent('sa-1', 'STU-001', ['class-1'])]);
    setupGroups([{ studentId: 'sa-1', type: 'POSITIVE', sum: 5, count: 1 }]);

    // all → no createdAt filter
    let res = makeRes();
    await getBehaviorLeaderboard(makeReq({ query: { period: 'all' } }), res, jest.fn());
    expect(prisma.behaviorLog.groupBy.mock.calls[0][0].where.createdAt).toBeUndefined();

    // week → createdAt.gte ~ 7 days ago
    await getBehaviorLeaderboard(makeReq({ query: { period: 'week' } }), makeRes(), jest.fn());
    let gte = prisma.behaviorLog.groupBy.mock.calls[1][0].where.createdAt.gte;
    let days = (Date.now() - gte.getTime()) / 86400000;
    expect(days).toBeGreaterThanOrEqual(6.9);
    expect(days).toBeLessThanOrEqual(7.1);

    // month → ~30 days
    await getBehaviorLeaderboard(makeReq({ query: { period: 'month' } }), makeRes(), jest.fn());
    gte = prisma.behaviorLog.groupBy.mock.calls[2][0].where.createdAt.gte;
    days = (Date.now() - gte.getTime()) / 86400000;
    expect(days).toBeGreaterThan(27);
    expect(days).toBeLessThan(32);

    // term → ~90 days
    await getBehaviorLeaderboard(makeReq({ query: { period: 'term' } }), makeRes(), jest.fn());
    gte = prisma.behaviorLog.groupBy.mock.calls[3][0].where.createdAt.gte;
    days = (Date.now() - gte.getTime()) / 86400000;
    expect(days).toBeGreaterThan(87);
    expect(days).toBeLessThan(93);

    // invalid period → 400
    res = makeRes();
    await getBehaviorLeaderboard(makeReq({ query: { period: 'year' } }), res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(400);
  });

  test('classId filter — enrollment scope is pushed into the groupBy where', async () => {
    // Class of ANOTHER school → 404
    prisma.class.findFirst = jest.fn().mockResolvedValue(null);
    let res = makeRes();
    await getBehaviorLeaderboard(makeReq({ query: { classId: 'class-x' } }), res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(404);
    expect(prisma.class.findFirst.mock.calls[0][0].where).toMatchObject({
      id: 'class-x', schoolId: SCHOOL_A, deletedAt: null
    });

    // Class belongs to school → only students actively enrolled in that class are grouped
    prisma.class.findFirst = jest.fn().mockResolvedValue({ id: 'class-1' });
    setupStudents([makeStudent('sa-1', 'STU-001', ['class-1'])]);
    setupGroups([
      { studentId: 'sa-1', type: 'POSITIVE', sum: 10, count: 1 },
    ]);
    res = makeRes();
    await getBehaviorLeaderboard(makeReq({ query: { classId: 'class-1' } }), res, jest.fn());
    expect(prisma.behaviorLog.groupBy.mock.calls[0][0].where.student.enrollments).toEqual({
      some: { classId: 'class-1', isActive: true }
    });
    const ids = res.json.mock.calls[0][0].data.leaderboard.map(e => e.studentId);
    expect(ids).toEqual(['sa-1']);
  });

  test('limit defaults to 50 and is capped at 100', async () => {
    prisma.class.findFirst = jest.fn().mockResolvedValue(null);
    const students = [];
    const groups = [];
    for (let i = 0; i < 150; i++) {
      students.push(makeStudent(`sa-${i}`, `STU-${i}`, ['class-1']));
      groups.push({ studentId: `sa-${i}`, type: 'POSITIVE', sum: i, count: 1 });
    }
    setupStudents(students);
    setupGroups(groups);

    // default 50
    let res = makeRes();
    await getBehaviorLeaderboard(makeReq(), res, jest.fn());
    expect(res.json.mock.calls[0][0].data.leaderboard).toHaveLength(50);

    // capped at 100 even when limit=500
    res = makeRes();
    await getBehaviorLeaderboard(makeReq({ query: { limit: '500' } }), res, jest.fn());
    expect(res.json.mock.calls[0][0].data.leaderboard).toHaveLength(100);
  });

  test('points math, rank ordering and response shape', async () => {
    prisma.class.findFirst = jest.fn().mockResolvedValue(null);
    setupStudents([
      makeStudent('sa-1', 'STU-001', ['class-1']),
      makeStudent('sa-2', 'STU-002', ['class-2']),
    ]);
    setupGroups([
      { studentId: 'sa-1', type: 'POSITIVE', sum: 50, count: 2 },
      { studentId: 'sa-1', type: 'NEGATIVE', sum: -15, count: 1 },
      { studentId: 'sa-2', type: 'NEGATIVE', sum: -10, count: 1 },
    ]);

    const res = makeRes();
    await getBehaviorLeaderboard(
      makeReq({ query: { period: 'month' }, user: { schoolId: SCHOOL_A } }),
      res, jest.fn()
    );

    const body = res.json.mock.calls[0][0];
    expect(body.success).toBe(true);
    expect(body.data.period).toBe('month');
    expect(body.data.schoolId).toBe(SCHOOL_A);
    expect(typeof body.data.generatedAt).toBe('string');

    const [first, second] = body.data.leaderboard;
    expect(first.studentId).toBe('sa-1');           // 35 pts beats -10
    expect(first.rank).toBe(1);
    expect(first.totalPoints).toBe(35);
    expect(first.positivePoints).toBe(50);
    expect(first.negativePoints).toBe(15);
    expect(first.logCount).toBe(3);
    expect(first.studentNumber).toBe('STU-001');
    expect(first.className).toBe('Class class-1');
    expect(second.studentId).toBe('sa-2');
    expect(second.totalPoints).toBe(-10);
    expect(second.rank).toBe(2);

    // Hydration fetched only the ranked students, scoped to the school
    const hydrate = prisma.student.findMany.mock.calls[0][0];
    expect(hydrate.where.schoolId).toBe(SCHOOL_A);
    expect(hydrate.where.deletedAt).toBeNull();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// P1-005 — Announcement classIds filtering
// ═════════════════════════════════════════════════════════════════════════════

function buildAnnouncementApp() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/v1/announcements', require('../routes/announcement.routes'));
  app.use((err, req, res, _next) => {
    res.status(err.status || err.statusCode || 500).json({ success: false, message: err.message });
  });
  return app;
}

function setupAuthedUser(userId, role, schoolId) {
  const u = {
    id: userId, role, status: 'ACTIVE', schoolId,
    firstName: 'T', lastName: 'U', avatarUrl: null, deletedAt: null,
  };
  verifyAccessToken.mockReturnValue({ userId, role, schoolId });
  prisma.user.findUnique = jest.fn().mockResolvedValue(u);
  return u;
}
function setupMembership(userId, schoolId, role) {
  const m = { id: `mem-${userId}`, userId, schoolId, role, status: 'ACTIVE', deletedAt: null };
  prisma.schoolMembership.findFirst = jest.fn(({ where }) =>
    Promise.resolve(
      where.userId === userId && where.schoolId === schoolId ? m : null
    )
  );
  return m;
}

function makeAnnouncements() {
  const base = { schoolId: SCHOOL_A, deletedAt: null, isPinned: false, publishAt: new Date() };
  return [
    { ...base, id: 'ann-all',   title: 'School wide', classIds: null },
    { ...base, id: 'ann-c1',    title: 'Class 1 only', classIds: ['class-1'] },
    { ...base, id: 'ann-c999', title: 'Class 999 only', classIds: ['class-999'] },
    { ...base, id: 'ann-empty', title: 'Empty classIds', classIds: [] },
  ];
}

describe('P1-005: Announcement classIds filtering', () => {
  let app;
  beforeAll(() => { app = buildAnnouncementApp(); });

  test('STUDENT sees only school-wide + own-class announcements', async () => {
    setupAuthedUser('u-stu', 'STUDENT', SCHOOL_A);
    setupMembership('u-stu', SCHOOL_A, 'STUDENT');
    prisma.announcement.findMany = jest.fn().mockResolvedValue(makeAnnouncements());
    prisma.student.findFirst = jest.fn().mockResolvedValue({ id: 'student-1' });
    prisma.enrollment.findMany = jest.fn().mockResolvedValue([{ classId: 'class-1' }]);

    const res = await request(app).get('/api/v1/announcements').set('Authorization', 'Bearer t-stu');
    expect(res.status).toBe(200);
    const ids = res.body.data.map(a => a.id).sort();
    expect(ids).toEqual(['ann-all', 'ann-c1', 'ann-empty']);
    // Enrollment resolved for the authenticated user's student record
    expect(prisma.student.findFirst.mock.calls[0][0].where).toMatchObject({
      userId: 'u-stu', deletedAt: null
    });
  });

  test('SCHOOL_ADMIN sees all announcements (no classIds filter)', async () => {
    setupAuthedUser('u-admin', 'SCHOOL_ADMIN', SCHOOL_A);
    setupMembership('u-admin', SCHOOL_A, 'SCHOOL_ADMIN');
    const anns = makeAnnouncements();
    prisma.announcement.findMany = jest.fn().mockResolvedValue(anns);
    prisma.student.findFirst = jest.fn();
    prisma.enrollment.findMany = jest.fn();

    const res = await request(app).get('/api/v1/announcements').set('Authorization', 'Bearer t-admin');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(4);
    expect(prisma.student.findFirst).not.toHaveBeenCalled();
    expect(prisma.enrollment.findMany).not.toHaveBeenCalled();
  });

  test('TEACHER also sees all announcements', async () => {
    setupAuthedUser('u-tea', 'TEACHER', SCHOOL_A);
    setupMembership('u-tea', SCHOOL_A, 'TEACHER');
    prisma.announcement.findMany = jest.fn().mockResolvedValue(makeAnnouncements());
    prisma.student.findFirst = jest.fn();
    prisma.enrollment.findMany = jest.fn();

    const res = await request(app).get('/api/v1/announcements').set('Authorization', 'Bearer t-tea');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(4);
  });

  test('GUARDIAN sees announcements for linked students\' classes', async () => {
    setupAuthedUser('u-gua', 'GUARDIAN', SCHOOL_A);
    setupMembership('u-gua', SCHOOL_A, 'GUARDIAN');
    prisma.announcement.findMany = jest.fn().mockResolvedValue([
      ...makeAnnouncements(),
      { schoolId: SCHOOL_A, deletedAt: null, isPinned: false, publishAt: new Date(),
        id: 'ann-c2', title: 'Class 2 only', classIds: ['class-2'] },
    ]);
    prisma.guardian.findFirst = jest.fn().mockResolvedValue({ id: 'guardian-1' });
    prisma.guardianStudent.findMany = jest.fn().mockResolvedValue([
      { studentId: 'student-2' }
    ]);
    prisma.enrollment.findMany = jest.fn().mockResolvedValue([{ classId: 'class-2' }]);

    const res = await request(app).get('/api/v1/announcements').set('Authorization', 'Bearer t-gua');
    expect(res.status).toBe(200);
    const ids = res.body.data.map(a => a.id).sort();
    expect(ids).toEqual(['ann-all', 'ann-c2', 'ann-empty']);
    expect(prisma.enrollment.findMany.mock.calls[0][0].where).toMatchObject({
      studentId: { in: ['student-2'] }, isActive: true
    });
  });

  test('school isolation — list query is scoped to the caller\'s school', async () => {
    setupAuthedUser('u-admin2', 'SCHOOL_ADMIN', SCHOOL_A);
    setupMembership('u-admin2', SCHOOL_A, 'SCHOOL_ADMIN');
    prisma.announcement.findMany = jest.fn().mockResolvedValue([]);

    await request(app).get('/api/v1/announcements').set('Authorization', 'Bearer t-admin2');
    expect(prisma.announcement.findMany.mock.calls[0][0].where.schoolId).toBe(SCHOOL_A);
    expect(prisma.announcement.findMany.mock.calls[0][0].where.deletedAt).toBeNull();
  });

  test('create accepts classIds — validated against the school\'s classes', async () => {
    setupAuthedUser('u-tea2', 'TEACHER', SCHOOL_A);
    setupMembership('u-tea2', SCHOOL_A, 'TEACHER');
    prisma.class.findMany = jest.fn().mockResolvedValue([{ id: 'class-1' }]);
    prisma.announcement.create = jest.fn().mockResolvedValue({
      id: 'ann-new', schoolId: SCHOOL_A, title: 'T', classIds: ['class-1']
    });

    let res = await request(app).post('/api/v1/announcements')
      .set('Authorization', 'Bearer t-tea2')
      .send({ title: 'T', content: 'C', classIds: ['class-1'] });
    expect(res.status).toBe(201);
    expect(prisma.class.findMany.mock.calls[0][0].where).toMatchObject({
      id: { in: ['class-1'] }, schoolId: SCHOOL_A, deletedAt: null
    });
    expect(prisma.announcement.create.mock.calls[0][0].data.classIds).toEqual(['class-1']);

    // classIds from another school → 404, nothing created
    prisma.class.findMany = jest.fn().mockResolvedValue([]);
    res = await request(app).post('/api/v1/announcements')
      .set('Authorization', 'Bearer t-tea2')
      .send({ title: 'T', content: 'C', classIds: ['class-other'] });
    expect(res.status).toBe(404);
    expect(prisma.announcement.create).toHaveBeenCalledTimes(1);
  });

  test('create without classIds stores null (school-wide)', async () => {
    setupAuthedUser('u-tea3', 'TEACHER', SCHOOL_A);
    setupMembership('u-tea3', SCHOOL_A, 'TEACHER');
    prisma.announcement.create = jest.fn().mockResolvedValue({
      id: 'ann-sw', schoolId: SCHOOL_A, title: 'T', classIds: null
    });

    const res = await request(app).post('/api/v1/announcements')
      .set('Authorization', 'Bearer t-tea3')
      .send({ title: 'T', content: 'C' });
    expect(res.status).toBe(201);
    expect(prisma.announcement.create.mock.calls[0][0].data.classIds).toBeNull();
  });

  test('update accepts classIds — school ownership re-checked', async () => {
    setupAuthedUser('u-tea4', 'TEACHER', SCHOOL_A);
    setupMembership('u-tea4', SCHOOL_A, 'TEACHER');
    prisma.announcement.findUnique = jest.fn().mockResolvedValue({
      id: 'ann-1', schoolId: SCHOOL_A, authorId: 'u-tea4', deletedAt: null
    });
    prisma.class.findMany = jest.fn().mockResolvedValue([{ id: 'class-2' }]);
    prisma.announcement.update = jest.fn().mockResolvedValue({
      id: 'ann-1', classIds: ['class-2']
    });

    const res = await request(app).put('/api/v1/announcements/ann-1')
      .set('Authorization', 'Bearer t-tea4')
      .send({ classIds: ['class-2'] });
    expect(res.status).toBe(200);
    expect(prisma.class.findMany.mock.calls[0][0].where).toMatchObject({
      id: { in: ['class-2'] }, schoolId: SCHOOL_A
    });
    expect(prisma.announcement.update.mock.calls[0][0].data.classIds).toEqual(['class-2']);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// P1-006 — Attendance in-app notification
// ═════════════════════════════════════════════════════════════════════════════

function makeAttendanceRecord(overrides = {}) {
  return {
    id: 'att-1',
    classId: 'class-1',
    studentId: 'student-1',
    status: 'ABSENT',
    notifiedParent: false,
    schoolId: SCHOOL_A,
    teacherId: 'teacher-1',
    date: new Date('2024-01-15'),
    student: {
      id: 'student-1',
      user: { firstName: 'Ali', lastName: 'Hassan' },
      guardianLinks: [
        { guardian: { userId: 'guardian-user-1', user: { email: 'g1@example.com', firstName: 'P' } } },
        { guardian: { userId: 'guardian-user-2', user: { email: 'g2@example.com', firstName: 'Q' } } },
      ],
    },
    ...overrides,
  };
}

function setupAttendanceHappyPath(record) {
  prisma.class.findFirst = jest.fn().mockResolvedValue({ id: 'class-1' });
  prisma.student.findFirst = jest.fn().mockResolvedValue({ id: 'student-1' });
  prisma.teacher.findFirst = jest.fn().mockResolvedValue({ id: 'teacher-1' });
  prisma.attendance.upsert = jest.fn().mockResolvedValue(record);
  prisma.attendance.update = jest.fn().mockResolvedValue({ ...record, notifiedParent: true });
  prisma.attendanceLog.create = jest.fn().mockResolvedValue({});
  prisma.notification.createMany = jest.fn().mockResolvedValue({ count: 2 });
}

async function flushNotifications() {
  // notifyParentsIsolated is fire-and-forget — let the microtask queue drain
  await new Promise(r => setImmediate(r));
  await new Promise(r => setTimeout(r, 10));
}

describe('P1-006: Attendance in-app notification', () => {
  test('ABSENT creates in-app notifications for every linked guardian', async () => {
    const record = makeAttendanceRecord();
    setupAttendanceHappyPath(record);

    const res = makeRes();
    await markAttendance(makeReq({
      body: {
        classId: 'class-1', studentId: 'student-1',
        date: '2024-01-15', status: 'ABSENT'
      },
      schoolMembership: { role: 'SCHOOL_ADMIN', status: 'ACTIVE' },
    }), res, jest.fn());
    await flushNotifications();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(prisma.notification.createMany).toHaveBeenCalledTimes(1);
    const data = prisma.notification.createMany.mock.calls[0][0].data;
    expect(data).toHaveLength(2);
    expect(data.map(d => d.userId).sort()).toEqual(['guardian-user-1', 'guardian-user-2']);
    expect(data[0].type).toBe('SYSTEM');
    expect(data[0].title).toBe('⚠️ Absence Alert');
    expect(data[0].body).toContain('Ali Hassan');
    expect(data[0].body).toContain('absent');
    expect(data[0].isRead).toBe(false);
    // Review finding 3: data must be a plain object (same shape notification.service.notify writes)
    expect(data[0].data).toMatchObject({
      type: 'attendance_alert', studentId: 'student-1', attendanceId: 'att-1', status: 'ABSENT'
    });
    expect(typeof data[0].data).toBe('object');
    // Happy path: all emails sent → notifiedParent is set
    expect(prisma.attendance.update).toHaveBeenCalledWith({
      where: { id: 'att-1' },
      data: { notifiedParent: true }
    });
  });

  test('LATE uses the Late Arrival title', async () => {
    const record = makeAttendanceRecord({ status: 'LATE' });
    setupAttendanceHappyPath(record);

    const res = makeRes();
    await markAttendance(makeReq({
      body: {
        classId: 'class-1', studentId: 'student-1',
        date: '2024-01-15', status: 'LATE'
      },
      schoolMembership: { role: 'SCHOOL_ADMIN', status: 'ACTIVE' },
    }), res, jest.fn());
    await flushNotifications();

    expect(prisma.notification.createMany).toHaveBeenCalledTimes(1);
    const data = prisma.notification.createMany.mock.calls[0][0].data;
    expect(data[0].title).toBe('🕐 Late Arrival');
    expect(data[0].body).toContain('late');
  });

  test('PRESENT does not create in-app notifications', async () => {
    const record = makeAttendanceRecord({ status: 'PRESENT' });
    setupAttendanceHappyPath(record);

    const res = makeRes();
    await markAttendance(makeReq({
      body: {
        classId: 'class-1', studentId: 'student-1',
        date: '2024-01-15', status: 'PRESENT'
      },
      schoolMembership: { role: 'SCHOOL_ADMIN', status: 'ACTIVE' },
    }), res, jest.fn());
    await flushNotifications();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(prisma.notification.createMany).not.toHaveBeenCalled();
  });

  test('notification failure does not fail the attendance request', async () => {
    const record = makeAttendanceRecord();
    setupAttendanceHappyPath(record);
    prisma.notification.createMany = jest.fn().mockRejectedValue(new Error('notification db down'));

    const res = makeRes();
    await markAttendance(makeReq({
      body: {
        classId: 'class-1', studentId: 'student-1',
        date: '2024-01-15', status: 'ABSENT'
      },
      schoolMembership: { role: 'SCHOOL_ADMIN', status: 'ACTIVE' },
    }), res, jest.fn());
    await flushNotifications();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0].success).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('in-app notification failed')
    );
  });

  test('email failure does NOT drop the in-app notification (review finding 2)', async () => {
    const record = makeAttendanceRecord();
    setupAttendanceHappyPath(record);
    // SMTP is down — every email alert rejects
    sendAttendanceAlert.mockRejectedValue(new Error('SMTP unavailable'));

    const res = makeRes();
    await markAttendance(makeReq({
      body: {
        classId: 'class-1', studentId: 'student-1',
        date: '2024-01-15', status: 'ABSENT'
      },
      schoolMembership: { role: 'SCHOOL_ADMIN', status: 'ACTIVE' },
    }), res, jest.fn());
    await flushNotifications();

    // The in-app notification is created BEFORE the email loop, so it survives
    expect(prisma.notification.createMany).toHaveBeenCalledTimes(1);
    expect(prisma.notification.createMany.mock.calls[0][0].data).toHaveLength(2);
    // The request still succeeds
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0].success).toBe(true);
    // notifiedParent is set to true after in-app delivery succeeds,
    // regardless of email outcome (reviewer finding: dual-channel gate fix).
    // This prevents duplicate in-app alerts if the record is re-marked.
    expect(prisma.attendance.update).toHaveBeenCalledWith({
      where: { id: 'att-1' },
      data: { notifiedParent: true }
    });
  });

  test('no linked guardians — createMany is skipped silently', async () => {
    const record = makeAttendanceRecord();
    record.student.guardianLinks = [];
    setupAttendanceHappyPath(record);

    const res = makeRes();
    await markAttendance(makeReq({
      body: {
        classId: 'class-1', studentId: 'student-1',
        date: '2024-01-15', status: 'ABSENT'
      },
      schoolMembership: { role: 'SCHOOL_ADMIN', status: 'ACTIVE' },
    }), res, jest.fn());
    await flushNotifications();

    expect(prisma.notification.createMany).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });
});
