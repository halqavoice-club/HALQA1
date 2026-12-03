'use strict';
/**
 * Cross-tenant school isolation integration tests (REM-C05)
 *
 * Verifies that the SchoolMembership-based authorization model enforces strict
 * tenant boundaries: a user with membership in School A cannot read or write
 * School B data, and SUPER_ADMIN without an explicit SchoolMembership cannot
 * access any school's operational data.
 *
 * BLOCKED: This test requires a safe test database (TEST_DATABASE_URL containing
 * 'test', 'dev', or 'staging' in the database name, using a non-root username).
 * The detected DATABASE_URL points to the application database (halqa_db) with
 * no TEST_DATABASE_URL override. Execution has been blocked to prevent
 * truncation or pollution of production or shared development data.
 *
 * To unblock: set DATABASE_URL (or TEST_DATABASE_URL) to an isolated test DB,
 * e.g. mysql://halqa_test:pw@localhost:3306/halqa_test, and re-run:
 *   npx jest --testPathPattern="school-isolation" --no-coverage
 *
 * Run via: npm run test:integration -- --testPathPattern=school-isolation
 * Requires: running MariaDB with migrations applied, safe test DATABASE_URL
 */
const request = require('supertest');
const bcrypt  = require('bcryptjs');
const prisma  = require('../../utils/prisma');

// ─── Database safety guard ────────────────────────────────────────────────────
// Block execution when no test/dev database is configured.  The pattern below
// matches any database name that contains 'test', 'dev', 'staging', or 'ci'.
// If none of these appear, we assume the URL targets the application database
// and skip every test rather than risk truncating real data.
const DATABASE_URL = process.env.DATABASE_URL || '';
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL || '';
const activeUrl = TEST_DATABASE_URL || DATABASE_URL;

function isSafeTestDatabase(url) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    const dbName = parsed.pathname.slice(1).toLowerCase();
    const username = (parsed.username || '').toLowerCase();
    // Must mention test/dev/staging/ci in DB name AND must not be root/halqa_user
    const safeDbName = /test|dev|staging|ci/.test(dbName);
    const safeUser = username !== 'root' && username !== 'halqa_user';
    return safeDbName && safeUser;
  } catch {
    return false;
  }
}

const IS_SAFE_DB = isSafeTestDatabase(activeUrl);

// All tests in this file are skipped when no safe test database is detected.
// Use describe.skip so Jest reports them as skipped (not as failing), keeping
// CI green while making the BLOCKED status visible in the output.
const describeOrSkip = IS_SAFE_DB ? describe : describe.skip;

// ─── Fixtures ─────────────────────────────────────────────────────────────────
let app;
// School A
let schoolA, adminA, adminAToken, teacherA, teacherAToken, studentA;
// School B
let schoolB, adminB, adminBToken, teacherB, teacherBToken, studentB;
// SUPER_ADMIN without any SchoolMembership
let superAdmin, superAdminToken;
// Plain MEMBER with no school membership (social endpoint tests)
let socialUser, socialUserToken;

const uid = () => `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const testEmail = (prefix = 'iso') => `${prefix}-${uid()}@school-isolation-test.halqa`;

async function hashPw(pw = 'Test1234!') {
  return bcrypt.hash(pw, 10);
}

async function loginUser(email, pw = 'Test1234!') {
  const res = await request(app)
    .post('/api/v1/auth/login')
    .send({ email, password: pw });
  if (!res.body.data?.accessToken) {
    throw new Error(
      `Login failed for ${email}: HTTP ${res.status} — ${JSON.stringify(res.body)}`
    );
  }
  return res.body.data.accessToken;
}

// ─── Global setup ─────────────────────────────────────────────────────────────
beforeAll(async () => {
  if (!IS_SAFE_DB) return; // skip all setup when blocked

  process.env.PORT = '0';
  app = require('../../app');

  const pw = await hashPw();

  // ── School A ────────────────────────────────────────────────────────────────
  schoolA = await prisma.school.create({
    data: { name: `Isolation Test School A ${uid()}`, slug: `iso-a-${uid()}`, country: 'MY' },
  });

  const adminAUser = await prisma.user.create({
    data: {
      email: testEmail('admin-a'), passwordHash: pw,
      firstName: 'AdminA', lastName: 'Isolation',
      role: 'SCHOOL_ADMIN', status: 'ACTIVE', emailVerified: true,
      schoolId: schoolA.id,
    },
  });
  adminA = adminAUser;
  await prisma.schoolMembership.create({
    data: { userId: adminA.id, schoolId: schoolA.id, role: 'SCHOOL_ADMIN', status: 'ACTIVE' },
  });

  const teacherAUser = await prisma.user.create({
    data: {
      email: testEmail('teacher-a'), passwordHash: pw,
      firstName: 'TeacherA', lastName: 'Isolation',
      role: 'TEACHER', status: 'ACTIVE', emailVerified: true,
      schoolId: schoolA.id,
    },
  });
  teacherA = teacherAUser;
  await prisma.schoolMembership.create({
    data: { userId: teacherA.id, schoolId: schoolA.id, role: 'TEACHER', status: 'ACTIVE' },
  });

  const studentAUser = await prisma.user.create({
    data: {
      email: testEmail('student-a'), passwordHash: pw,
      firstName: 'StudentA', lastName: 'Isolation',
      role: 'STUDENT', status: 'ACTIVE', emailVerified: true,
      schoolId: schoolA.id,
    },
  });
  studentA = await prisma.student.create({
    data: {
      userId: studentAUser.id,
      schoolId: schoolA.id,
      studentId: `A-${uid()}`,
    },
  });
  await prisma.schoolMembership.create({
    data: { userId: studentAUser.id, schoolId: schoolA.id, role: 'STUDENT', status: 'ACTIVE' },
  });

  // ── School B ────────────────────────────────────────────────────────────────
  schoolB = await prisma.school.create({
    data: { name: `Isolation Test School B ${uid()}`, slug: `iso-b-${uid()}`, country: 'MY' },
  });

  const adminBUser = await prisma.user.create({
    data: {
      email: testEmail('admin-b'), passwordHash: pw,
      firstName: 'AdminB', lastName: 'Isolation',
      role: 'SCHOOL_ADMIN', status: 'ACTIVE', emailVerified: true,
      schoolId: schoolB.id,
    },
  });
  adminB = adminBUser;
  await prisma.schoolMembership.create({
    data: { userId: adminB.id, schoolId: schoolB.id, role: 'SCHOOL_ADMIN', status: 'ACTIVE' },
  });

  const teacherBUser = await prisma.user.create({
    data: {
      email: testEmail('teacher-b'), passwordHash: pw,
      firstName: 'TeacherB', lastName: 'Isolation',
      role: 'TEACHER', status: 'ACTIVE', emailVerified: true,
      schoolId: schoolB.id,
    },
  });
  teacherB = teacherBUser;
  await prisma.schoolMembership.create({
    data: { userId: teacherB.id, schoolId: schoolB.id, role: 'TEACHER', status: 'ACTIVE' },
  });

  const studentBUser = await prisma.user.create({
    data: {
      email: testEmail('student-b'), passwordHash: pw,
      firstName: 'StudentB', lastName: 'Isolation',
      role: 'STUDENT', status: 'ACTIVE', emailVerified: true,
      schoolId: schoolB.id,
    },
  });
  studentB = await prisma.student.create({
    data: {
      userId: studentBUser.id,
      schoolId: schoolB.id,
      studentId: `B-${uid()}`,
    },
  });
  await prisma.schoolMembership.create({
    data: { userId: studentBUser.id, schoolId: schoolB.id, role: 'STUDENT', status: 'ACTIVE' },
  });

  // ── SUPER_ADMIN — no SchoolMembership ───────────────────────────────────────
  const superAdminUser = await prisma.user.create({
    data: {
      email: testEmail('super'), passwordHash: pw,
      firstName: 'SuperAdmin', lastName: 'Isolation',
      role: 'SUPER_ADMIN', status: 'ACTIVE', emailVerified: true,
    },
  });
  superAdmin = superAdminUser;
  // No SchoolMembership record created — this is intentional for the test.

  // ── Social-only user — no school ────────────────────────────────────────────
  const socialMember = await prisma.user.create({
    data: {
      email: testEmail('social'), passwordHash: pw,
      firstName: 'SocialUser', lastName: 'Isolation',
      role: 'MEMBER', status: 'ACTIVE', emailVerified: true,
    },
  });
  socialUser = socialMember;

  // Log in all actors
  [adminAToken, adminBToken, teacherAToken, teacherBToken, superAdminToken, socialUserToken] =
    await Promise.all([
      loginUser(adminA.email),
      loginUser(adminB.email),
      loginUser(teacherA.email),
      loginUser(teacherB.email),
      loginUser(superAdmin.email),
      loginUser(socialUser.email),
    ]);
});

// ─── Global teardown ──────────────────────────────────────────────────────────
afterAll(async () => {
  if (!IS_SAFE_DB) {
    await prisma.$disconnect();
    return;
  }

  try {
    // Clean up in dependency order
    const isoEmail = { contains: '@school-isolation-test.halqa' };

    await prisma.schoolMembership.deleteMany({ where: { user: { email: isoEmail } } });

    // Student records (FK → user)
    const isoUsers = await prisma.user.findMany({ where: { email: isoEmail }, select: { id: true } });
    const isoUserIds = isoUsers.map(u => u.id);
    if (isoUserIds.length) {
      await prisma.student.deleteMany({ where: { userId: { in: isoUserIds } } });
    }

    await prisma.refreshToken.deleteMany({ where: { user: { email: isoEmail } } });
    await prisma.user.deleteMany({ where: { email: isoEmail } });
    await prisma.school.deleteMany({ where: { name: { contains: 'Isolation Test School' } } });
  } catch {
    // Non-fatal — isolation test data uses unique suffixes so stale rows do not
    // affect subsequent runs.
  }

  await prisma.$disconnect();
});

// ─── Test suites ──────────────────────────────────────────────────────────────

describeOrSkip('School isolation — School A admin can read School A students (200)', () => {
  it('GET /api/v1/students returns 200 for School A admin requesting School A data', async () => {
    const res = await request(app)
      .get('/api/v1/students')
      .set('Authorization', `Bearer ${adminAToken}`)
      .set('x-school-id', schoolA.id);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });
});

describeOrSkip('School isolation — School A admin CANNOT read School B students (403)', () => {
  it('GET /api/v1/students returns 403 for School A admin requesting School B data', async () => {
    const res = await request(app)
      .get('/api/v1/students')
      .set('Authorization', `Bearer ${adminAToken}`)
      .set('x-school-id', schoolB.id);

    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
  });
});

describeOrSkip('School isolation — School B teacher CANNOT modify School A attendance (403)', () => {
  it('POST /api/v1/attendance returns 403 for School B teacher posting to School A', async () => {
    const isoDate = new Date().toISOString().slice(0, 10);
    const res = await request(app)
      .post('/api/v1/attendance')
      .set('Authorization', `Bearer ${teacherBToken}`)
      .set('x-school-id', schoolA.id)
      .send({
        classId:   'nonexistent-class-id',
        studentId: studentA.id,
        date:      isoDate,
        status:    'PRESENT',
      });

    // 403 = school membership denied; 400 = validation failure after auth passed.
    // Either is acceptable — the critical invariant is that it is NOT 200/201.
    expect(res.status).toBe(403);
  });
});

describeOrSkip('School isolation — cross-school record ID substitution fails (403)', () => {
  it('GET /api/v1/students/:id returns 403 when School A admin requests a School B student by ID', async () => {
    const res = await request(app)
      .get(`/api/v1/students/${studentB.id}`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .set('x-school-id', schoolB.id);

    // School A admin has no membership in School B — must be denied.
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
  });
});

describeOrSkip('School isolation — SUPER_ADMIN without SchoolMembership cannot read school operational data (403)', () => {
  it('GET /api/v1/students returns 403 for SUPER_ADMIN with no SchoolMembership', async () => {
    const res = await request(app)
      .get('/api/v1/students')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .set('x-school-id', schoolA.id);

    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
  });

  it('GET /api/v1/attendance returns 403 for SUPER_ADMIN with no SchoolMembership', async () => {
    // Use the real attendance read route (GET /api/v1/attendance root does not exist).
    // /attendance/analytics is eduMember-guarded, so a SUPER_ADMIN with no
    // SchoolMembership must be rejected before reaching the controller.
    const res = await request(app)
      .get(`/api/v1/attendance/analytics`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .set('x-school-id', schoolA.id);

    expect(res.status).toBe(403);
  });
});

describeOrSkip('Social endpoints work without school membership', () => {
  it('GET /api/v1/social/friends returns 200 for a user with no school membership', async () => {
    const res = await request(app)
      .get('/api/v1/social/friends')
      .set('Authorization', `Bearer ${socialUserToken}`);

    // Social endpoints must not require school membership — 200 or 404 (empty) are both fine.
    // 403 (membership denied) or 401 (auth denied) are failures.
    expect([200, 404]).toContain(res.status);
  });

  it('GET /api/v1/social/counts/:userId returns 200 for authenticated user without school membership', async () => {
    const res = await request(app)
      .get(`/api/v1/social/counts/${socialUser.id}`)
      .set('Authorization', `Bearer ${socialUserToken}`);

    expect([200, 404]).toContain(res.status);
  });
});
