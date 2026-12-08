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
        classId: cid,
        class: { name: `Class ${cid}` }
      }))
    };
  }

  function setupLogs(logs) {
    prisma.behaviorLog.findMany = jest.fn(({ where }) =>
      Promise.resolve(logs.filter(l => where.studentId.in.includes(l.studentId)))
    );
  }

  test('school isolation — only students of req.schoolId are considered', async () => {
    // School A students (what the DB would return for the scoped query)
    prisma.class.findFirst = jest.fn().mockResolvedValue(null);
    prisma.student.findMany = jest.fn().mockResolvedValue([
      makeStudent('sa-1', 'STU-001', ['class-1']),
      makeStudent('sa-2', 'STU-002', ['class-1']),
    ]);
    setupLogs([
      { studentId: 'sa-1', type: 'POSITIVE', points: 10 },
      { studentId: 'sa-2', type: 'POSITIVE', points: 5 },
    ]);

    const res = makeRes();
    await getBehaviorLeaderboard(makeReq(), res, jest.fn());

    // The scoped query must filter by the caller's school and exclude soft-deleted
    const where = prisma.student.findMany.mock.calls[0][0].where;
    expect(where.schoolId).toBe(SCHOOL_A);
    expect(where.deletedAt).toBeNull();
    // Only school-A students appear
    const ids = res.json.mock.calls[0][0].data.leaderboard.map(e => e.studentId);
    expect(ids).toEqual(expect.arrayContaining(['sa-1', 'sa-2']));
    expect(ids).not.toContain('sb-1');
  });

  test('soft-deleted students are excluded from the scoped query', async () => {
    prisma.class.findFirst = jest.fn().mockResolvedValue(null);
    prisma.student.findMany = jest.fn().mockResolvedValue([]);
    setupLogs([]);

    const res = makeRes();
    await getBehaviorLeaderboard(makeReq(), res, jest.fn());

    expect(prisma.student.findMany.mock.calls[0][0].where.deletedAt).toBeNull();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  test('period filter — week/month/term add a createdAt window, all does not', async () => {
    prisma.class.findFirst = jest.fn().mockResolvedValue(null);
    prisma.student.findMany = jest.fn().mockResolvedValue([
      makeStudent('sa-1', 'STU-001', ['class-1']),
    ]);
    setupLogs([{ studentId: 'sa-1', type: 'POSITIVE', points: 5 }]);

    // all → no createdAt filter
    let res = makeRes();
    await getBehaviorLeaderboard(makeReq({ query: { period: 'all' } }), res, jest.fn());
    expect(prisma.behaviorLog.findMany.mock.calls[0][0].where.createdAt).toBeUndefined();

    // week → createdAt.gte ~ 7 days ago
    await getBehaviorLeaderboard(makeReq({ query: { period: 'week' } }), makeRes(), jest.fn());
    let gte = prisma.behaviorLog.findMany.mock.calls[1][0].where.createdAt.gte;
    let days = (Date.now() - gte.getTime()) / 86400000;
    expect(days).toBeGreaterThanOrEqual(6.9);
    expect(days).toBeLessThanOrEqual(7.1);

    // month → ~30 days
    await getBehaviorLeaderboard(makeReq({ query: { period: 'month' } }), makeRes(), jest.fn());
    gte = prisma.behaviorLog.findMany.mock.calls[2][0].where.createdAt.gte;
    days = (Date.now() - gte.getTime()) / 86400000;
    expect(days).toBeGreaterThan(27);
    expect(days).toBeLessThan(32);

    // term → ~90 days
    await getBehaviorLeaderboard(makeReq({ query: { period: 'term' } }), makeRes(), jest.fn());
    gte = prisma.behaviorLog.findMany.mock.calls[3][0].where.createdAt.gte;
    days = (Date.now() - gte.getTime()) / 86400000;
    expect(days).toBeGreaterThan(87);
    expect(days).toBeLessThan(93);

    // invalid period → 400
    res = makeRes();
    await getBehaviorLeaderboard(makeReq({ query: { period: 'year' } }), res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(400);
  });

  test('classId filter — only students enrolled in that class, and class must belong to school', async () => {
    // Class of ANOTHER school → 404
    prisma.class.findFirst = jest.fn().mockResolvedValue(null);
    let res = makeRes();
    await getBehaviorLeaderboard(makeReq({ query: { classId: 'class-x' } }), res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(404);
    expect(prisma.class.findFirst.mock.calls[0][0].where).toMatchObject({
      id: 'class-x', schoolId: SCHOOL_A, deletedAt: null
    });

    // Class belongs to school → only enrolled students queried
    prisma.class.findFirst = jest.fn().mockResolvedValue({ id: 'class-1' });
    prisma.student.findMany = jest.fn().mockResolvedValue([
      makeStudent('sa-1', 'STU-001', ['class-1']),
      makeStudent('sa-2', 'STU-002', ['class-2']),
    ]);
    setupLogs([
      { studentId: 'sa-1', type: 'POSITIVE', points: 10 },
      { studentId: 'sa-2', type: 'POSITIVE', points: 50 },
    ]);
    res = makeRes();
    await getBehaviorLeaderboard(makeReq({ query: { classId: 'class-1' } }), res, jest.fn());
    expect(prisma.behaviorLog.findMany.mock.calls[0][0].where.studentId.in).toEqual(['sa-1']);
    const ids = res.json.mock.calls[0][0].data.leaderboard.map(e => e.studentId);
    expect(ids).toEqual(['sa-1']);
  });

  test('limit defaults to 50 and is capped at 100', async () => {
    prisma.class.findFirst = jest.fn().mockResolvedValue(null);
    const students = [];
    const logs = [];
    for (let i = 0; i < 150; i++) {
      students.push(makeStudent(`sa-${i}`, `STU-${i}`, ['class-1']));
      logs.push({ studentId: `sa-${i}`, type: 'POSITIVE', points: i });
    }
    prisma.student.findMany = jest.fn().mockResolvedValue(students);
    setupLogs(logs);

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
    prisma.student.findMany = jest.fn().mockResolvedValue([
      makeStudent('sa-1', 'STU-001', ['class-1']),
      makeStudent('sa-2', 'STU-002', ['class-2']),
    ]);
    setupLogs([
      { studentId: 'sa-1', type: 'POSITIVE', points: 30 },
      { studentId: 'sa-1', type: 'POSITIVE', points: 20 },
      { studentId: 'sa-1', type: 'NEGATIVE', points: -15 },
      { studentId: 'sa-2', type: 'NEGATIVE', points: -10 },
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
    expect(typeof data[0].data).toBe('string');
    expect(JSON.parse(data[0].data)).toMatchObject({
      type: 'attendance_alert', studentId: 'student-1', attendanceId: 'att-1', status: 'ABSENT'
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
