'use strict';
/**
 * Assignment & Exam Submission — Authorization and Lifecycle Tests
 * ─────────────────────────────────────────────────────────────────
 * Tests the P0/P1 fixes for the student identity type mismatch and
 * teacher class-assignment authorization.
 *
 * Fix coverage:
 *   P0: submitAssignment/submitExam compare Student.id vs Student.id (not User.id)
 *   P0: updateSubmission/updateExamSubmission same fix
 *   P0: deleteSubmission/deleteExamSubmission same fix
 *   P0: getStudentSubmissions/getStudentExamSubmissions same fix
 *   P1: getSubmission/getExamSubmission teacher check via TeacherClass junction
 *   P1: cross-school isolation on update/delete
 *
 * Uses mocked Prisma following the existing test patterns in the codebase.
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
jest.mock('../utils/contentFilter', () => ({
  filterMiddleware: () => (req, res, next) => next(),
}));

const request  = require('supertest');
const express  = require('express');
const cookieParser = require('cookie-parser');
const prisma   = require('../utils/prisma');
const { verifyAccessToken } = require('../utils/jwt');

// ─── App builders ─────────────────────────────────────────────────────────────

function buildAssignmentApp() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/v1/assignments', require('../routes/assignment.routes'));
  app.use((err, req, res, _next) => {
    res.status(err.status || err.statusCode || 500).json({ success: false, message: err.message });
  });
  return app;
}

function buildExamApp() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/v1/exams', require('../routes/exam.routes'));
  app.use((err, req, res, _next) => {
    res.status(err.status || err.statusCode || 500).json({ success: false, message: err.message });
  });
  return app;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const SCHOOL_A   = 'school-a';
const SCHOOL_B   = 'school-b';
const CLASS_A    = 'class-a';

function tok(id) { return `Bearer t-${id}`; }

function setupUser(userId, role = 'MEMBER', schoolId = SCHOOL_A) {
  const u = {
    id: userId, role, status: 'ACTIVE',
    schoolId,
    firstName: 'T', lastName: 'U', avatarUrl: null, deletedAt: null,
  };
  verifyAccessToken.mockReturnValue({ userId });
  prisma.user.findUnique.mockResolvedValue(u);
  return u;
}

function setupMembership(userId, schoolId, role, status = 'ACTIVE') {
  const m = { id: `mem-${userId}`, userId, schoolId, role, status, deletedAt: null };
  prisma.schoolMembership.findFirst.mockImplementation(({ where }) => {
    if (where.userId === userId && where.schoolId === schoolId && where.deletedAt === null) {
      return Promise.resolve(status === 'ACTIVE' ? m : null);
    }
    return Promise.resolve(null);
  });
  return m;
}

function setupStudentRecord(userId, schoolId, studentId) {
  prisma.student.findFirst.mockImplementation(({ where }) => {
    if (where.userId === userId && where.schoolId === schoolId) {
      return Promise.resolve({ id: studentId, userId, schoolId, deletedAt: null });
    }
    return Promise.resolve(null);
  });
}

function makeAssignmentSubmission(overrides = {}) {
  return {
    id:        'sub-1',
    schoolId:  SCHOOL_A,
    classId:   CLASS_A,
    gradeId:   'grade-1',
    studentId: 'stu-1',
    teacherId: null,
    status:    'DRAFT',
    title:     'Test Assignment',
    isLate:    false,
    attachments: [],
    textContent: null,
    submittedAt: null,
    ...overrides,
  };
}

function makeExamSubmission(overrides = {}) {
  return {
    id:        'exsub-1',
    schoolId:  SCHOOL_A,
    classId:   CLASS_A,
    gradeId:   'grade-1',
    studentId: 'stu-1',
    teacherId: null,
    status:    'DRAFT',
    title:     'Test Exam',
    answers:   {},
    attachments: [],
    submittedAt: null,
    autoGraded:  false,
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  require('../utils/redis').isRedisReady.mockReturnValue(false);
  require('../utils/redis').getCache.mockResolvedValue(null);

  // Ensure prisma models are always defined
  if (!prisma.schoolMembership) prisma.schoolMembership = {};
  prisma.schoolMembership.findFirst  = jest.fn().mockResolvedValue(null);
  prisma.schoolMembership.findUnique = jest.fn().mockResolvedValue(null);
  if (!prisma.student)              prisma.student = {};
  prisma.student.findFirst           = jest.fn().mockResolvedValue(null);
  if (!prisma.teacher)              prisma.teacher = {};
  if (!prisma.teacherClass)         prisma.teacherClass = {};
  prisma.teacherClass.findFirst      = jest.fn().mockResolvedValue(null);
  if (!prisma.class)                prisma.class = {};
  prisma.class.findFirst             = jest.fn().mockResolvedValue(null);
  if (!prisma.grade)                prisma.grade = {};
  prisma.grade.findFirst             = jest.fn().mockResolvedValue(null);
  prisma.grade.findUnique            = jest.fn().mockResolvedValue(null);
  if (!prisma.assignmentSubmission)  prisma.assignmentSubmission = {};
  prisma.assignmentSubmission.findUnique = jest.fn().mockResolvedValue(null);
  prisma.assignmentSubmission.findMany   = jest.fn().mockResolvedValue([]);
  prisma.assignmentSubmission.create     = jest.fn().mockResolvedValue({});
  prisma.assignmentSubmission.update     = jest.fn().mockResolvedValue({});
  if (!prisma.examSubmission)       prisma.examSubmission = {};
  prisma.examSubmission.findUnique  = jest.fn().mockResolvedValue(null);
  prisma.examSubmission.findMany    = jest.fn().mockResolvedValue([]);
  prisma.examSubmission.create      = jest.fn().mockResolvedValue({});
  prisma.examSubmission.update      = jest.fn().mockResolvedValue({});
});

// ═════════════════════════════════════════════════════════════════════════════
// ASSIGNMENT SUBMISSION LIFECYCLE
// ═════════════════════════════════════════════════════════════════════════════

describe('Assignment submission lifecycle', () => {
  let app;
  beforeAll(() => { app = buildAssignmentApp(); });

  // ── Test 1: Authorized student submits DRAFT → 200, status changes to SUBMITTED
  test('1: Authorized student submits their own DRAFT → 200', async () => {
    setupUser('u-1', 'MEMBER', SCHOOL_A);
    setupMembership('u-1', SCHOOL_A, 'STUDENT');
    setupStudentRecord('u-1', SCHOOL_A, 'stu-1');

    const sub = makeAssignmentSubmission({ status: 'DRAFT', studentId: 'stu-1' });
    prisma.assignmentSubmission.findUnique.mockResolvedValue(sub);
    // No grade with dueDate — not late
    prisma.grade.findUnique.mockResolvedValue(null);
    prisma.assignmentSubmission.update.mockResolvedValue({ ...sub, status: 'SUBMITTED', submittedAt: new Date() });

    const res = await request(app)
      .post('/api/v1/assignments/submissions/sub-1/submit')
      .set('Authorization', tok('u-1'))
      .set('x-school-id', SCHOOL_A)
      .send({});

    expect(res.status).toBe(200);
    expect(prisma.assignmentSubmission.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'SUBMITTED' }) })
    );
  });

  // ── Test 2: Student tries to submit another student's draft → 403
  test('2: Student submits another student\'s draft → 403', async () => {
    setupUser('u-2', 'MEMBER', SCHOOL_A);
    setupMembership('u-2', SCHOOL_A, 'STUDENT');
    // u-2's Student record is stu-2, but submission belongs to stu-1
    setupStudentRecord('u-2', SCHOOL_A, 'stu-2');

    prisma.assignmentSubmission.findUnique.mockResolvedValue(
      makeAssignmentSubmission({ studentId: 'stu-1' }) // different student
    );

    const res = await request(app)
      .post('/api/v1/assignments/submissions/sub-1/submit')
      .set('Authorization', tok('u-2'))
      .set('x-school-id', SCHOOL_A)
      .send({});

    expect(res.status).toBe(403);
    expect(prisma.assignmentSubmission.update).not.toHaveBeenCalled();
  });

  // ── Test 3: Student submits already-SUBMITTED assignment → 400
  test('3: Student submits already-SUBMITTED assignment → 400', async () => {
    setupUser('u-3', 'MEMBER', SCHOOL_A);
    setupMembership('u-3', SCHOOL_A, 'STUDENT');
    setupStudentRecord('u-3', SCHOOL_A, 'stu-3');

    prisma.assignmentSubmission.findUnique.mockResolvedValue(
      makeAssignmentSubmission({ status: 'SUBMITTED', studentId: 'stu-3' })
    );

    const res = await request(app)
      .post('/api/v1/assignments/submissions/sub-1/submit')
      .set('Authorization', tok('u-3'))
      .set('x-school-id', SCHOOL_A)
      .send({});

    expect(res.status).toBe(400);
    expect(prisma.assignmentSubmission.update).not.toHaveBeenCalled();
  });

  // ── Test 4: Student updates their own DRAFT → 200
  test('4: Student updates their own DRAFT → 200', async () => {
    setupUser('u-4', 'MEMBER', SCHOOL_A);
    setupMembership('u-4', SCHOOL_A, 'STUDENT');
    setupStudentRecord('u-4', SCHOOL_A, 'stu-4');

    const sub = makeAssignmentSubmission({ status: 'DRAFT', studentId: 'stu-4' });
    prisma.assignmentSubmission.findUnique.mockResolvedValue(sub);
    prisma.assignmentSubmission.update.mockResolvedValue({ ...sub, title: 'Updated' });

    const res = await request(app)
      .put('/api/v1/assignments/submissions/sub-1')
      .set('Authorization', tok('u-4'))
      .set('x-school-id', SCHOOL_A)
      .send({ title: 'Updated' });

    expect(res.status).toBe(200);
  });

  // ── Test 5: Student tries to update a SUBMITTED assignment → 400
  test('5: Student tries to update a SUBMITTED assignment → 400', async () => {
    setupUser('u-5', 'MEMBER', SCHOOL_A);
    setupMembership('u-5', SCHOOL_A, 'STUDENT');
    setupStudentRecord('u-5', SCHOOL_A, 'stu-5');

    prisma.assignmentSubmission.findUnique.mockResolvedValue(
      makeAssignmentSubmission({ status: 'SUBMITTED', studentId: 'stu-5' })
    );

    const res = await request(app)
      .put('/api/v1/assignments/submissions/sub-1')
      .set('Authorization', tok('u-5'))
      .set('x-school-id', SCHOOL_A)
      .send({ title: 'Edited' });

    expect(res.status).toBe(400);
    expect(prisma.assignmentSubmission.update).not.toHaveBeenCalled();
  });

  // ── Test 6: Student deletes their own DRAFT → 200
  test('6: Student deletes their own DRAFT → 200', async () => {
    setupUser('u-6', 'MEMBER', SCHOOL_A);
    setupMembership('u-6', SCHOOL_A, 'STUDENT');
    setupStudentRecord('u-6', SCHOOL_A, 'stu-6');

    prisma.assignmentSubmission.findUnique.mockResolvedValue(
      makeAssignmentSubmission({ status: 'DRAFT', studentId: 'stu-6' })
    );
    prisma.assignmentSubmission.update.mockResolvedValue({});

    const res = await request(app)
      .delete('/api/v1/assignments/submissions/sub-1')
      .set('Authorization', tok('u-6'))
      .set('x-school-id', SCHOOL_A);

    expect(res.status).toBe(200);
  });

  // ── Test 7: Student tries to delete a SUBMITTED assignment → 400
  test('7: Student tries to delete a SUBMITTED assignment → 400', async () => {
    setupUser('u-7', 'MEMBER', SCHOOL_A);
    setupMembership('u-7', SCHOOL_A, 'STUDENT');
    setupStudentRecord('u-7', SCHOOL_A, 'stu-7');

    prisma.assignmentSubmission.findUnique.mockResolvedValue(
      makeAssignmentSubmission({ status: 'SUBMITTED', studentId: 'stu-7' })
    );

    const res = await request(app)
      .delete('/api/v1/assignments/submissions/sub-1')
      .set('Authorization', tok('u-7'))
      .set('x-school-id', SCHOOL_A);

    expect(res.status).toBe(400);
    expect(prisma.assignmentSubmission.update).not.toHaveBeenCalled();
  });

  // ── Test 8: Student views their own submissions → 200
  test('8: Student views their own submissions → 200', async () => {
    setupUser('u-8', 'MEMBER', SCHOOL_A);
    setupMembership('u-8', SCHOOL_A, 'STUDENT');
    setupStudentRecord('u-8', SCHOOL_A, 'stu-8');

    prisma.assignmentSubmission.findMany.mockResolvedValue([
      makeAssignmentSubmission({ studentId: 'stu-8' })
    ]);

    const res = await request(app)
      .get('/api/v1/assignments/students/stu-8/submissions')
      .set('Authorization', tok('u-8'))
      .set('x-school-id', SCHOOL_A);

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
  });

  // ── Test 9: Student tries to view another student's submissions → 403
  test('9: Student tries to view another student\'s submissions → 403', async () => {
    setupUser('u-9', 'MEMBER', SCHOOL_A);
    setupMembership('u-9', SCHOOL_A, 'STUDENT');
    // u-9's student record is stu-9, but requesting stu-other
    setupStudentRecord('u-9', SCHOOL_A, 'stu-9');

    const res = await request(app)
      .get('/api/v1/assignments/students/stu-other/submissions')
      .set('Authorization', tok('u-9'))
      .set('x-school-id', SCHOOL_A);

    expect(res.status).toBe(403);
  });

  // ── Test 10: Teacher assigned to the class views a submission → 200
  test('10: Teacher assigned to the class views a submission → 200', async () => {
    setupUser('u-10', 'MEMBER', SCHOOL_A);
    setupMembership('u-10', SCHOOL_A, 'TEACHER');

    const sub = makeAssignmentSubmission({ status: 'SUBMITTED', studentId: 'stu-1' });
    sub.grade  = { class: { id: CLASS_A } };
    sub.student = { user: { id: 'u-stu', firstName: 'S', lastName: 'T', avatarUrl: null } };
    prisma.assignmentSubmission.findUnique.mockResolvedValue(sub);

    // Teacher IS assigned to CLASS_A
    prisma.teacherClass.findFirst.mockResolvedValue({ id: 'tc-1' });

    const res = await request(app)
      .get('/api/v1/assignments/submissions/sub-1')
      .set('Authorization', tok('u-10'))
      .set('x-school-id', SCHOOL_A);

    expect(res.status).toBe(200);
    expect(prisma.teacherClass.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ classId: CLASS_A })
      })
    );
  });

  // ── Test 11: Teacher NOT assigned to that class is denied → 403
  test('11: Teacher not assigned to class is denied → 403', async () => {
    setupUser('u-11', 'MEMBER', SCHOOL_A);
    setupMembership('u-11', SCHOOL_A, 'TEACHER');

    const sub = makeAssignmentSubmission({ status: 'SUBMITTED', studentId: 'stu-1' });
    sub.grade  = { class: { id: CLASS_A } };
    sub.student = { user: { id: 'u-stu', firstName: 'S', lastName: 'T', avatarUrl: null } };
    prisma.assignmentSubmission.findUnique.mockResolvedValue(sub);

    // Teacher is NOT assigned to CLASS_A
    prisma.teacherClass.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .get('/api/v1/assignments/submissions/sub-1')
      .set('Authorization', tok('u-11'))
      .set('x-school-id', SCHOOL_A);

    expect(res.status).toBe(403);
  });

  // ── Test 12: School admin views any submission in their school → 200
  test('12: School admin views any submission → 200', async () => {
    setupUser('u-12', 'MEMBER', SCHOOL_A);
    setupMembership('u-12', SCHOOL_A, 'SCHOOL_ADMIN');

    const sub = makeAssignmentSubmission({ status: 'SUBMITTED', studentId: 'stu-1' });
    sub.grade  = { class: { id: CLASS_A } };
    sub.student = { user: { id: 'u-stu', firstName: 'S', lastName: 'T', avatarUrl: null } };
    prisma.assignmentSubmission.findUnique.mockResolvedValue(sub);

    const res = await request(app)
      .get('/api/v1/assignments/submissions/sub-1')
      .set('Authorization', tok('u-12'))
      .set('x-school-id', SCHOOL_A);

    expect(res.status).toBe(200);
  });

  // ── Test 13: User from a different school is denied (no membership in SCHOOL_A)
  test('13: User from a different school is denied → 403', async () => {
    setupUser('u-13', 'MEMBER', SCHOOL_B);
    // No membership in SCHOOL_A — middleware returns 403
    prisma.schoolMembership.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .get('/api/v1/assignments/submissions/sub-1')
      .set('Authorization', tok('u-13'))
      .set('x-school-id', SCHOOL_A);

    expect(res.status).toBe(403);
  });

  // ── Test 14: Late submission sets isLate true
  test('14: Late submission sets isLate: true', async () => {
    setupUser('u-14', 'MEMBER', SCHOOL_A);
    setupMembership('u-14', SCHOOL_A, 'STUDENT');
    setupStudentRecord('u-14', SCHOOL_A, 'stu-14');

    const sub = makeAssignmentSubmission({ status: 'DRAFT', studentId: 'stu-14', gradeId: 'grade-14' });
    prisma.assignmentSubmission.findUnique.mockResolvedValue(sub);

    // dueDate in the past → late
    const pastDate = new Date(Date.now() - 86400000);
    prisma.grade.findUnique.mockResolvedValue({ id: 'grade-14', dueDate: pastDate });
    prisma.assignmentSubmission.update.mockResolvedValue({ ...sub, status: 'LATE', isLate: true });

    const res = await request(app)
      .post('/api/v1/assignments/submissions/sub-1/submit')
      .set('Authorization', tok('u-14'))
      .set('x-school-id', SCHOOL_A)
      .send({});

    expect(res.status).toBe(200);
    const updateCall = prisma.assignmentSubmission.update.mock.calls[0][0];
    expect(updateCall.data.isLate).toBe(true);
    expect(updateCall.data.status).toBe('LATE');
  });

  // ── Test 15: On-time submission has isLate: false
  test('15: On-time submission has isLate: false', async () => {
    setupUser('u-15', 'MEMBER', SCHOOL_A);
    setupMembership('u-15', SCHOOL_A, 'STUDENT');
    setupStudentRecord('u-15', SCHOOL_A, 'stu-15');

    const sub = makeAssignmentSubmission({ status: 'DRAFT', studentId: 'stu-15', gradeId: 'grade-15' });
    prisma.assignmentSubmission.findUnique.mockResolvedValue(sub);

    // dueDate in the future → on time
    const futureDate = new Date(Date.now() + 86400000);
    prisma.grade.findUnique.mockResolvedValue({ id: 'grade-15', dueDate: futureDate });
    prisma.assignmentSubmission.update.mockResolvedValue({ ...sub, status: 'SUBMITTED', isLate: false });

    const res = await request(app)
      .post('/api/v1/assignments/submissions/sub-1/submit')
      .set('Authorization', tok('u-15'))
      .set('x-school-id', SCHOOL_A)
      .send({});

    expect(res.status).toBe(200);
    const updateCall = prisma.assignmentSubmission.update.mock.calls[0][0];
    expect(updateCall.data.isLate).toBeFalsy();
    expect(updateCall.data.status).toBe('SUBMITTED');
  });

  // ── Test 16: Teacher grades a submission → 200, status becomes GRADED
  test('16: Teacher grades a submission → 200, status GRADED', async () => {
    setupUser('u-16', 'MEMBER', SCHOOL_A);
    setupMembership('u-16', SCHOOL_A, 'TEACHER');

    const sub = makeAssignmentSubmission({ status: 'SUBMITTED', studentId: 'stu-1', teacherId: null });
    prisma.assignmentSubmission.findUnique.mockResolvedValue(sub);
    prisma.assignmentSubmission.update.mockResolvedValue({ ...sub, status: 'GRADED', score: 85, maxScore: 100 });
    // FIX P1: teacher must be assigned to the class to grade
    prisma.teacherClass.findFirst.mockResolvedValue({ id: 'tc-16' });

    // gradeSubmission uses eduStaff middleware which allows TEACHER
    const res = await request(app)
      .post('/api/v1/assignments/submissions/sub-1/grade')
      .set('Authorization', tok('u-16'))
      .set('x-school-id', SCHOOL_A)
      .send({ score: 85, maxScore: 100, feedback: 'Good work' });

    expect(res.status).toBe(200);
    const updateCall = prisma.assignmentSubmission.update.mock.calls[0][0];
    expect(updateCall.data.status).toBe('GRADED');
    expect(updateCall.data.score).toBe(85);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// EXAM SUBMISSION LIFECYCLE
// ═════════════════════════════════════════════════════════════════════════════

describe('Exam submission lifecycle', () => {
  let app;
  beforeAll(() => { app = buildExamApp(); });

  // ── Test 17: Authorized student submits their own exam DRAFT → 200
  test('17: Authorized student submits their own exam DRAFT → 200', async () => {
    setupUser('u-17', 'MEMBER', SCHOOL_A);
    setupMembership('u-17', SCHOOL_A, 'STUDENT');
    setupStudentRecord('u-17', SCHOOL_A, 'stu-17');

    const sub = makeExamSubmission({ status: 'DRAFT', studentId: 'stu-17' });
    prisma.examSubmission.findUnique.mockResolvedValue(sub);
    prisma.grade.findUnique.mockResolvedValue(null);
    prisma.examSubmission.update.mockResolvedValue({ ...sub, status: 'SUBMITTED' });

    const res = await request(app)
      .post('/api/v1/exams/submissions/exsub-1/submit')
      .set('Authorization', tok('u-17'))
      .set('x-school-id', SCHOOL_A)
      .send({ answers: { q1: 'A' } });

    expect(res.status).toBe(200);
  });

  // ── Test 18: Student submits another student's exam → 403
  test('18: Student submits another student\'s exam → 403', async () => {
    setupUser('u-18', 'MEMBER', SCHOOL_A);
    setupMembership('u-18', SCHOOL_A, 'STUDENT');
    setupStudentRecord('u-18', SCHOOL_A, 'stu-18');

    // submission belongs to stu-other, not stu-18
    prisma.examSubmission.findUnique.mockResolvedValue(
      makeExamSubmission({ studentId: 'stu-other' })
    );

    const res = await request(app)
      .post('/api/v1/exams/submissions/exsub-1/submit')
      .set('Authorization', tok('u-18'))
      .set('x-school-id', SCHOOL_A)
      .send({});

    expect(res.status).toBe(403);
    expect(prisma.examSubmission.update).not.toHaveBeenCalled();
  });

  // ── Test 19: Student updates their own exam DRAFT → 200
  test('19: Student updates their own exam DRAFT → 200', async () => {
    setupUser('u-19', 'MEMBER', SCHOOL_A);
    setupMembership('u-19', SCHOOL_A, 'STUDENT');
    setupStudentRecord('u-19', SCHOOL_A, 'stu-19');

    const sub = makeExamSubmission({ status: 'DRAFT', studentId: 'stu-19' });
    prisma.examSubmission.findUnique.mockResolvedValue(sub);
    prisma.examSubmission.update.mockResolvedValue({ ...sub, answers: { q1: 'B' } });

    const res = await request(app)
      .put('/api/v1/exams/submissions/exsub-1')
      .set('Authorization', tok('u-19'))
      .set('x-school-id', SCHOOL_A)
      .send({ answers: { q1: 'B' } });

    expect(res.status).toBe(200);
  });

  // ── Test 20: Student tries to update a SUBMITTED exam → 400
  test('20: Student tries to update a SUBMITTED exam → 400', async () => {
    setupUser('u-20', 'MEMBER', SCHOOL_A);
    setupMembership('u-20', SCHOOL_A, 'STUDENT');
    setupStudentRecord('u-20', SCHOOL_A, 'stu-20');

    prisma.examSubmission.findUnique.mockResolvedValue(
      makeExamSubmission({ status: 'SUBMITTED', studentId: 'stu-20' })
    );

    const res = await request(app)
      .put('/api/v1/exams/submissions/exsub-1')
      .set('Authorization', tok('u-20'))
      .set('x-school-id', SCHOOL_A)
      .send({ answers: { q1: 'C' } });

    expect(res.status).toBe(400);
    expect(prisma.examSubmission.update).not.toHaveBeenCalled();
  });

  // ── Test 21: Student deletes their own exam DRAFT → 200
  test('21: Student deletes their own exam DRAFT → 200', async () => {
    setupUser('u-21', 'MEMBER', SCHOOL_A);
    setupMembership('u-21', SCHOOL_A, 'STUDENT');
    setupStudentRecord('u-21', SCHOOL_A, 'stu-21');

    prisma.examSubmission.findUnique.mockResolvedValue(
      makeExamSubmission({ status: 'DRAFT', studentId: 'stu-21' })
    );
    prisma.examSubmission.update.mockResolvedValue({});

    const res = await request(app)
      .delete('/api/v1/exams/submissions/exsub-1')
      .set('Authorization', tok('u-21'))
      .set('x-school-id', SCHOOL_A);

    expect(res.status).toBe(200);
  });

  // ── Test 22: Student tries to delete a SUBMITTED exam → 400
  test('22: Student tries to delete a SUBMITTED exam → 400', async () => {
    setupUser('u-22', 'MEMBER', SCHOOL_A);
    setupMembership('u-22', SCHOOL_A, 'STUDENT');
    setupStudentRecord('u-22', SCHOOL_A, 'stu-22');

    prisma.examSubmission.findUnique.mockResolvedValue(
      makeExamSubmission({ status: 'SUBMITTED', studentId: 'stu-22' })
    );

    const res = await request(app)
      .delete('/api/v1/exams/submissions/exsub-1')
      .set('Authorization', tok('u-22'))
      .set('x-school-id', SCHOOL_A);

    expect(res.status).toBe(400);
  });

  // ── Test 23: Student views their own exam submissions → 200
  test('23: Student views their own exam submissions → 200', async () => {
    setupUser('u-23', 'MEMBER', SCHOOL_A);
    setupMembership('u-23', SCHOOL_A, 'STUDENT');
    setupStudentRecord('u-23', SCHOOL_A, 'stu-23');

    prisma.examSubmission.findMany.mockResolvedValue([
      makeExamSubmission({ studentId: 'stu-23' })
    ]);

    const res = await request(app)
      .get('/api/v1/exams/students/stu-23/submissions')
      .set('Authorization', tok('u-23'))
      .set('x-school-id', SCHOOL_A);

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
  });

  // ── Test 24: Teacher auto-grades exam — correct answers score 100%, wrong score 0%
  test('24: Auto-grade — correct answers score correctly', async () => {
    setupUser('u-24', 'MEMBER', SCHOOL_A);
    setupMembership('u-24', SCHOOL_A, 'TEACHER');

    const sub = makeExamSubmission({
      status:    'SUBMITTED',
      studentId: 'stu-1',
      teacherId: null,
      answers:   { q1: 'A', q2: 'B', q3: 'C' },
    });
    prisma.examSubmission.findUnique.mockResolvedValue(sub);
    prisma.examSubmission.update.mockImplementation(({ data }) => Promise.resolve({ ...sub, ...data }));
    // FIX P1: teacher must be assigned to the class to auto-grade
    prisma.teacherClass.findFirst.mockResolvedValue({ id: 'tc-24' });

    // correctAnswers: q1=A (correct), q2=X (wrong), q3=C (correct) → 2/3 correct
    const res = await request(app)
      .post('/api/v1/exams/submissions/exsub-1/auto-grade')
      .set('Authorization', tok('u-24'))
      .set('x-school-id', SCHOOL_A)
      .send({ correctAnswers: { q1: 'A', q2: 'X', q3: 'C' }, maxScore: 90 });

    expect(res.status).toBe(200);
    const updateCall = prisma.examSubmission.update.mock.calls[0][0];
    // 2 correct out of 3 questions, maxScore=90 → score = 60
    expect(updateCall.data.score).toBeCloseTo(60, 1);
    expect(updateCall.data.status).toBe('GRADED');
    expect(updateCall.data.autoGraded).toBe(true);
  });

  // ── Test 25: Teacher assigned to class views exam submission → 200
  test('25: Teacher assigned to class views exam submission → 200', async () => {
    setupUser('u-25', 'MEMBER', SCHOOL_A);
    setupMembership('u-25', SCHOOL_A, 'TEACHER');

    const sub = makeExamSubmission({ status: 'SUBMITTED', studentId: 'stu-1' });
    sub.grade  = { class: { id: CLASS_A } };
    sub.student = { user: { id: 'u-stu', firstName: 'S', lastName: 'T', avatarUrl: null } };
    prisma.examSubmission.findUnique.mockResolvedValue(sub);
    prisma.teacherClass.findFirst.mockResolvedValue({ id: 'tc-25' });

    const res = await request(app)
      .get('/api/v1/exams/submissions/exsub-1')
      .set('Authorization', tok('u-25'))
      .set('x-school-id', SCHOOL_A);

    expect(res.status).toBe(200);
  });

  // ── Test 26: Teacher not assigned to class is denied exam submission view → 403
  test('26: Teacher not assigned to class denied exam submission → 403', async () => {
    setupUser('u-26', 'MEMBER', SCHOOL_A);
    setupMembership('u-26', SCHOOL_A, 'TEACHER');

    const sub = makeExamSubmission({ status: 'SUBMITTED', studentId: 'stu-1' });
    sub.grade  = { class: { id: CLASS_A } };
    sub.student = { user: { id: 'u-stu', firstName: 'S', lastName: 'T', avatarUrl: null } };
    prisma.examSubmission.findUnique.mockResolvedValue(sub);
    prisma.teacherClass.findFirst.mockResolvedValue(null); // not assigned

    const res = await request(app)
      .get('/api/v1/exams/submissions/exsub-1')
      .set('Authorization', tok('u-26'))
      .set('x-school-id', SCHOOL_A);

    expect(res.status).toBe(403);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// MULTI-SCHOOL ISOLATION
// ═════════════════════════════════════════════════════════════════════════════

describe('Multi-school isolation', () => {
  let assignApp, examApp;
  beforeAll(() => {
    assignApp = buildAssignmentApp();
    examApp   = buildExamApp();
  });

  // ── Test 27: Student with profiles in two schools can only act on their school's submission
  test('27: Student uses correct school context for submission ownership', async () => {
    // User has memberships in both schools; they present SCHOOL_A context.
    // Their Student record in SCHOOL_A is stu-27a.
    setupUser('u-27', 'MEMBER', SCHOOL_A);
    setupMembership('u-27', SCHOOL_A, 'STUDENT');
    // findFirst returns SCHOOL_A student when queried with SCHOOL_A
    prisma.student.findFirst.mockImplementation(({ where }) => {
      if (where.userId === 'u-27' && where.schoolId === SCHOOL_A) {
        return Promise.resolve({ id: 'stu-27a', userId: 'u-27', schoolId: SCHOOL_A, deletedAt: null });
      }
      return Promise.resolve(null);
    });

    // Submission belongs to stu-27a (SCHOOL_A student record) → allowed
    prisma.assignmentSubmission.findUnique.mockResolvedValue(
      makeAssignmentSubmission({ schoolId: SCHOOL_A, studentId: 'stu-27a', status: 'DRAFT' })
    );
    prisma.grade.findUnique.mockResolvedValue(null);
    prisma.assignmentSubmission.update.mockResolvedValue({});

    const res = await request(assignApp)
      .post('/api/v1/assignments/submissions/sub-1/submit')
      .set('Authorization', tok('u-27'))
      .set('x-school-id', SCHOOL_A)
      .send({});

    expect(res.status).toBe(200);
  });

  // ── Test 28: Submission from SCHOOL_A cannot be updated via SCHOOL_B credentials
  test('28: Submission from SCHOOL_A cannot be updated via SCHOOL_B credentials', async () => {
    setupUser('u-28', 'MEMBER', SCHOOL_B);
    setupMembership('u-28', SCHOOL_B, 'STUDENT');
    setupStudentRecord('u-28', SCHOOL_B, 'stu-28b');

    // Submission belongs to SCHOOL_A — cross-school guard should block this
    prisma.assignmentSubmission.findUnique.mockResolvedValue(
      makeAssignmentSubmission({ schoolId: SCHOOL_A, studentId: 'stu-1', status: 'DRAFT' })
    );

    const res = await request(assignApp)
      .put('/api/v1/assignments/submissions/sub-1')
      .set('Authorization', tok('u-28'))
      .set('x-school-id', SCHOOL_B)
      .send({ title: 'Cross-school edit' });

    expect(res.status).toBe(403);
    expect(prisma.assignmentSubmission.update).not.toHaveBeenCalled();
  });

  // ── Test 29: Exam submission from SCHOOL_A cannot be deleted via SCHOOL_B credentials
  test('29: Exam submission from SCHOOL_A cannot be deleted via SCHOOL_B credentials', async () => {
    setupUser('u-29', 'MEMBER', SCHOOL_B);
    setupMembership('u-29', SCHOOL_B, 'STUDENT');
    setupStudentRecord('u-29', SCHOOL_B, 'stu-29b');

    prisma.examSubmission.findUnique.mockResolvedValue(
      makeExamSubmission({ schoolId: SCHOOL_A, studentId: 'stu-1', status: 'DRAFT' })
    );

    const res = await request(examApp)
      .delete('/api/v1/exams/submissions/exsub-1')
      .set('Authorization', tok('u-29'))
      .set('x-school-id', SCHOOL_B);

    expect(res.status).toBe(403);
    expect(prisma.examSubmission.update).not.toHaveBeenCalled();
  });
});
