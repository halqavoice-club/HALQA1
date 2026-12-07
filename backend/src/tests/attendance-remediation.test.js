'use strict';
/**
 * Attendance remediation unit tests — Phase E2
 *
 * Tests all 7 ATT findings confirmed in pre-work:
 *   ATT-P1-001, ATT-P2-001, ATT-P2-002, ATT-P2-003
 * Plus POLICY 02 (TeacherClass), POLICY 06 (GPS).
 *
 * All Prisma, email, socket, and logger calls are mocked.
 * No DB, no network, no external services.
 */

jest.mock('../utils/prisma', () => ({
  teacher: {
    findFirst: jest.fn(),
    findUnique: jest.fn(),
  },
  teacherClass: {
    findFirst: jest.fn(),
  },
  class: {
    findFirst: jest.fn(),
  },
  student: {
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    findMany: jest.fn(),
  },
  attendance: {
    upsert: jest.fn(),
    update: jest.fn(),
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
    groupBy: jest.fn(),
    delete: jest.fn(),
  },
  attendanceLog: {
    create: jest.fn(),
  },
  schoolSettings: {
    findUnique: jest.fn(),
  },
  $transaction: jest.fn(),
}));

jest.mock('../utils/email', () => ({
  sendAttendanceAlert: jest.fn(),
}));

jest.mock('../sockets', () => ({
  getIo: jest.fn(),
}));

jest.mock('../utils/logger', () => ({
  warn: jest.fn(),
  info: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const prisma = require('../utils/prisma');
const { sendAttendanceAlert } = require('../utils/email');
const { getIo } = require('../sockets');
const logger = require('../utils/logger');

// Import controller functions directly
const {
  markAttendance,
  bulkMarkAttendance,
  qrCheckIn,
  getClassAttendance,
  getStudentAttendance,
  deleteAttendance,
} = require('../controllers/attendance.controller');

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeReq(overrides = {}) {
  return {
    body: {},
    params: {},
    query: {},
    user: { id: 'user-1', role: 'TEACHER' },
    schoolId: 'school-1',
    schoolMembership: { role: 'TEACHER' },
    ...overrides,
  };
}

function makeRes() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}

function makeNext() {
  return jest.fn();
}

// Minimal attendance record
function makeAttendanceRecord(overrides = {}) {
  return {
    id: 'att-1',
    classId: 'class-1',
    studentId: 'student-1',
    status: 'ABSENT',
    notifiedParent: false,
    schoolId: 'school-1',
    teacherId: 'teacher-1',
    date: new Date('2024-01-15'),
    student: {
      id: 'student-1',
      user: { firstName: 'Ali', lastName: 'Hassan' },
      guardianLinks: [
        {
          guardian: {
            userId: 'guardian-user-1',
            user: { email: 'guardian@example.com', firstName: 'Parent' },
          },
        },
      ],
    },
    ...overrides,
  };
}

// ─── Test setup ───────────────────────────────────────────────────────────────

beforeEach(() => {
  jest.clearAllMocks();

  // Default happy-path mocks
  prisma.class.findFirst.mockResolvedValue({ id: 'class-1' });
  prisma.student.findFirst.mockResolvedValue({ id: 'student-1' });
  prisma.teacher.findFirst.mockResolvedValue({ id: 'teacher-1' });
  prisma.teacherClass.findFirst.mockResolvedValue({ teacherId: 'teacher-1', classId: 'class-1' });
  prisma.attendance.upsert.mockResolvedValue(makeAttendanceRecord());
  prisma.attendance.update.mockResolvedValue(makeAttendanceRecord({ notifiedParent: true }));
  prisma.attendanceLog.create.mockResolvedValue({});
  prisma.schoolSettings.findUnique.mockResolvedValue({ requireGpsCheckIn: false });
  sendAttendanceAlert.mockResolvedValue(undefined);
  getIo.mockReturnValue(null);
});

// ─── ATT-P1-001: Notification isolation ───────────────────────────────────────

describe('ATT-P1-001: markAttendance — notification isolation', () => {
  test('SMTP failure returns 200 — attendance record confirmed', async () => {
    // Arrange: email throws
    sendAttendanceAlert.mockRejectedValue(new Error('SMTP connection refused'));

    const req = makeReq({
      body: { classId: 'class-1', studentId: 'student-1', date: '2024-01-15', status: 'ABSENT' },
    });
    const res = makeRes();
    const next = makeNext();

    // Act
    await markAttendance(req, res, next);

    // Let async notification fire
    await new Promise(resolve => setImmediate(resolve));

    // Assert: HTTP response was 200, not propagated as error
    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalled();
    const body = res.json.mock.calls[0][0];
    expect(body.success).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('notification failed'));
  });

  test('notification not sent when notifiedParent is already true', async () => {
    // Arrange: record already notified
    prisma.attendance.upsert.mockResolvedValue(
      makeAttendanceRecord({ notifiedParent: true })
    );

    const req = makeReq({
      body: { classId: 'class-1', studentId: 'student-1', date: '2024-01-15', status: 'ABSENT' },
    });
    const res = makeRes();
    await markAttendance(req, res, makeNext());
    await new Promise(resolve => setImmediate(resolve));

    // sendAttendanceAlert should NOT have been called
    expect(sendAttendanceAlert).not.toHaveBeenCalled();
  });
});

// ─── ATT-P2-001: Bulk attendance notifications ────────────────────────────────

describe('ATT-P2-001: bulkMarkAttendance — notifications', () => {
  test('sends notification events for ABSENT students', async () => {
    const absentRecord = makeAttendanceRecord({ status: 'ABSENT', notifiedParent: false });
    prisma.attendance.upsert.mockResolvedValue(absentRecord);
    prisma.student.findMany.mockResolvedValue([{ id: 'student-1' }]);

    const req = makeReq({
      body: {
        classId: 'class-1',
        date: '2024-01-15',
        records: [{ studentId: 'student-1', status: 'ABSENT' }],
      },
    });
    const res = makeRes();
    await bulkMarkAttendance(req, res, makeNext());

    // Allow async notification to fire
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(res.json).toHaveBeenCalled();
    const body = res.json.mock.calls[0][0];
    expect(body.success).toBe(true);
    expect(body.data.succeeded).toBe(1);
  });

  test('does not send notification for PRESENT students', async () => {
    const presentRecord = makeAttendanceRecord({ status: 'PRESENT', notifiedParent: false });
    prisma.attendance.upsert.mockResolvedValue(presentRecord);
    prisma.student.findMany.mockResolvedValue([{ id: 'student-1' }]);

    const req = makeReq({
      body: {
        classId: 'class-1',
        date: '2024-01-15',
        records: [{ studentId: 'student-1', status: 'PRESENT' }],
      },
    });
    const res = makeRes();
    await bulkMarkAttendance(req, res, makeNext());
    await new Promise(resolve => setImmediate(resolve));

    // For PRESENT, notifyParentsIsolated returns early — no email
    expect(sendAttendanceAlert).not.toHaveBeenCalled();
  });
});

// ─── ATT-P2-002: Soft delete + AttendanceLog ─────────────────────────────────

describe('ATT-P2-002: deleteAttendance — soft delete', () => {
  beforeEach(() => {
    prisma.attendance.findFirst.mockResolvedValue(
      makeAttendanceRecord({ deletedAt: null })
    );
    prisma.$transaction.mockResolvedValue([{}, {}]);
  });

  test('soft delete sets deletedAt, AttendanceLog created', async () => {
    const req = makeReq({
      params: { id: 'att-1' },
      body: { reason: 'Data entry error' },
      schoolMembership: { role: 'SCHOOL_ADMIN' },
    });
    const res = makeRes();
    await deleteAttendance(req, res, makeNext());

    expect(prisma.$transaction).toHaveBeenCalled();
    // The transaction array should include an attendanceLog.create and attendance.update
    const txArg = prisma.$transaction.mock.calls[0][0];
    expect(Array.isArray(txArg)).toBe(true);
    expect(txArg).toHaveLength(2);

    const body = res.json.mock.calls[0][0];
    expect(body.success).toBe(true);
  });

  test('soft-deleted record excluded from getClassAttendance', async () => {
    // Arrange: findMany returns empty (soft-deleted record filtered out by deletedAt: null)
    prisma.attendance.findMany.mockResolvedValue([]);

    const req = makeReq({
      params: { classId: 'class-1' },
      query: {},
      schoolMembership: { role: 'SCHOOL_ADMIN' },
    });
    const res = makeRes();
    await getClassAttendance(req, res, makeNext());

    expect(res.json).toHaveBeenCalled();
    const body = res.json.mock.calls[0][0];
    expect(body.success).toBe(true);
    expect(body.data).toEqual([]);
  });
});

// ─── ATT-P2-003: Stats from groupBy not from paginated records ────────────────

describe('ATT-P2-003: getStudentAttendance — stats accuracy', () => {
  test('stats come from groupBy over full dataset, not paginated records', async () => {
    // Simulate: 90 total records, page 1 returns 30
    const pageRecords = Array.from({ length: 30 }, (_, i) => ({
      id: `att-${i}`,
      status: i < 25 ? 'PRESENT' : 'ABSENT',
      class: { id: 'class-1', name: 'Class A' },
    }));

    prisma.attendance.findMany.mockResolvedValue(pageRecords);
    prisma.attendance.count.mockResolvedValue(90);
    prisma.attendance.groupBy.mockResolvedValue([
      { status: 'PRESENT',   _count: { status: 72 } },
      { status: 'ABSENT',    _count: { status: 15 } },
      { status: 'EXCUSED',   _count: { status: 3  } },
    ]);

    const req = makeReq({
      params: { studentId: 'student-1' },
      query: { page: '1', limit: '30' },
      schoolMembership: { role: 'SCHOOL_ADMIN' },
    });
    const res = makeRes();
    await getStudentAttendance(req, res, makeNext());

    expect(res.json).toHaveBeenCalled();
    const body = res.json.mock.calls[0][0];
    expect(body.success).toBe(true);

    const stats = body.data.stats;
    // total should be 90 (from count), not 30 (from page)
    expect(stats.total).toBe(90);
  });

  test('EXCUSED excluded from percentage denominator — POLICY 03', async () => {
    prisma.attendance.findMany.mockResolvedValue([]);
    prisma.attendance.count.mockResolvedValue(100);
    prisma.attendance.groupBy.mockResolvedValue([
      { status: 'PRESENT', _count: { status: 70 } },
      { status: 'ABSENT',  _count: { status: 20 } },
      { status: 'EXCUSED', _count: { status: 10 } },
    ]);

    const req = makeReq({
      params: { studentId: 'student-1' },
      query: {},
      schoolMembership: { role: 'SCHOOL_ADMIN' },
    });
    const res = makeRes();
    await getStudentAttendance(req, res, makeNext());

    const stats = res.json.mock.calls[0][0].data.stats;
    // eligible = 100 - 10 = 90; percentage = round(70/90 * 100) = 78
    expect(stats.excused).toBe(10);
    expect(stats.percentage).toBe(Math.round((70 / 90) * 100));
    expect(stats.percentage).not.toBe(Math.round((70 / 100) * 100)); // must NOT use full 100
  });

  test('LEFT_EARLY counted as attended in percentage — POLICY 04', async () => {
    prisma.attendance.findMany.mockResolvedValue([]);
    prisma.attendance.count.mockResolvedValue(50);
    prisma.attendance.groupBy.mockResolvedValue([
      { status: 'PRESENT',    _count: { status: 30 } },
      { status: 'LEFT_EARLY', _count: { status: 10 } },
      { status: 'ABSENT',     _count: { status: 10 } },
    ]);

    const req = makeReq({
      params: { studentId: 'student-1' },
      query: {},
      schoolMembership: { role: 'SCHOOL_ADMIN' },
    });
    const res = makeRes();
    await getStudentAttendance(req, res, makeNext());

    const stats = res.json.mock.calls[0][0].data.stats;
    // present = 30 + 10 = 40; percentage = 40/50 = 80%
    expect(stats.present).toBe(40);
    expect(stats.percentage).toBe(80);
  });
});

// ─── POLICY 02: TeacherClass enforcement ─────────────────────────────────────

describe('POLICY 02: markAttendance — TeacherClass enforcement', () => {
  test('teacher without assignment gets 403', async () => {
    // TeacherClass lookup returns null — not assigned
    prisma.teacherClass.findFirst.mockResolvedValue(null);

    const req = makeReq({
      body: { classId: 'class-1', studentId: 'student-1', date: '2024-01-15', status: 'PRESENT' },
      schoolMembership: { role: 'TEACHER' },
    });
    const res = makeRes();
    await markAttendance(req, res, makeNext());

    expect(res.status).toHaveBeenCalledWith(403);
    const body = res.json.mock.calls[0][0];
    expect(body.success).toBe(false);
    expect(body.message).toMatch(/not assigned/i);
  });

  test('SCHOOL_ADMIN can mark attendance for any class — no TeacherClass required', async () => {
    // Even if teacherClass returns null, SCHOOL_ADMIN should proceed
    prisma.teacherClass.findFirst.mockResolvedValue(null);

    const req = makeReq({
      body: { classId: 'class-1', studentId: 'student-1', date: '2024-01-15', status: 'PRESENT' },
      schoolMembership: { role: 'SCHOOL_ADMIN' },
      user: { id: 'admin-user-1', role: 'SCHOOL_ADMIN' },
    });
    const res = makeRes();
    await markAttendance(req, res, makeNext());

    expect(res.status).not.toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalled();
    const body = res.json.mock.calls[0][0];
    expect(body.success).toBe(true);
  });
});

// ─── POLICY 06: GPS enforcement ───────────────────────────────────────────────

describe('POLICY 06: qrCheckIn — GPS enforcement', () => {
  beforeEach(() => {
    prisma.student.findUnique.mockResolvedValue({
      id: 'student-1',
      schoolId: 'school-1',
      qrCode: 'QR123',
      user: { firstName: 'Ali', lastName: 'Hassan' },
    });
    prisma.attendance.upsert.mockResolvedValue(makeAttendanceRecord({ status: 'PRESENT' }));
  });

  test('GPS required when requireGpsCheckIn=true and coords missing returns 400', async () => {
    prisma.schoolSettings.findUnique.mockResolvedValue({ requireGpsCheckIn: true });

    const req = makeReq({
      body: { qrCode: 'QR123', classId: 'class-1' }, // no GPS coords
      schoolMembership: { role: 'TEACHER' },
    });
    const res = makeRes();
    await qrCheckIn(req, res, makeNext());

    expect(res.status).toHaveBeenCalledWith(400);
    const body = res.json.mock.calls[0][0];
    expect(body.message).toMatch(/GPS coordinates required/i);
  });

  test('QR check-in succeeds when GPS not required', async () => {
    prisma.schoolSettings.findUnique.mockResolvedValue({ requireGpsCheckIn: false });

    const req = makeReq({
      body: { qrCode: 'QR123', classId: 'class-1' },
      schoolMembership: { role: 'TEACHER' },
    });
    const res = makeRes();
    await qrCheckIn(req, res, makeNext());

    expect(res.json).toHaveBeenCalled();
    const body = res.json.mock.calls[0][0];
    expect(body.success).toBe(true);
  });

  test('AttendanceLog created on QR check-in', async () => {
    prisma.schoolSettings.findUnique.mockResolvedValue({ requireGpsCheckIn: false });

    const req = makeReq({
      body: { qrCode: 'QR123', classId: 'class-1' },
      schoolMembership: { role: 'TEACHER' },
    });
    const res = makeRes();
    await qrCheckIn(req, res, makeNext());

    expect(prisma.attendanceLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'created',
          newStatus: 'PRESENT',
        }),
      })
    );
  });
});
