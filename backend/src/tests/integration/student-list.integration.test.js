'use strict';
/**
 * Student List Integration Tests — real DB (MariaDB 10.11)
 *
 * Task 2 regression test: GET /api/v1/students returned HTTP 500 because the
 * `students` table was missing the `gradeLevel` column. The init migration
 * (20260418105524_init) created the table without it, while schema.prisma
 * declares gradeLevel String? and @@index([gradeLevel]). The generated Prisma
 * client included gradeLevel in every SELECT, causing "Unknown column" errors.
 *
 * Fix: migration 20261120_add_gradeLevel_to_students adds the column + index.
 * This test verifies the fix and prevents regression.
 *
 * Run via: npm run test:integration -- --testPathPattern=student-list
 * Requires: running MariaDB 10.11 with migrations applied
 */
const request = require('supertest');
const bcrypt  = require('bcryptjs');
const prisma  = require('../../utils/prisma');

let app;

beforeAll(async () => {
  process.env.PORT = '0';
  app = require('../../app');
});

afterAll(async () => {
  await prisma.$disconnect();
});

const uid = () => `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const testEmail = () => `student-list-${uid()}@student-list-test.halqa`;

/**
 * Create a fresh school + SCHOOL_ADMIN user + active SchoolMembership.
 * Does not rely on seed.js data to avoid CI ordering issues.
 */
async function seedSchoolWithAdmin() {
  const school = await prisma.school.create({
    data: {
      name:    `Student List Test School ${uid()}`,
      slug:    `slt-${uid()}`,
      country: 'MY',
    },
  });

  const adminUser = await prisma.user.create({
    data: {
      email:         testEmail(),
      passwordHash:  await bcrypt.hash('Test1234!', 10),
      firstName:     'StudentList',
      lastName:      'Admin',
      role:          'SCHOOL_ADMIN',
      status:        'ACTIVE',
      emailVerified: true,
      schoolId:      school.id,
    },
  });

  await prisma.schoolMembership.create({
    data: {
      userId:   adminUser.id,
      schoolId: school.id,
      role:     'SCHOOL_ADMIN',
      status:   'ACTIVE',
    },
  });

  return { school, adminUser };
}

/**
 * Create a Student record in the given school, linked to a fresh User.
 * Tests gradeLevel write/read to confirm the column exists in the DB.
 */
async function seedStudent(schoolId, gradeLevel) {
  const user = await prisma.user.create({
    data: {
      email:         testEmail(),
      passwordHash:  await bcrypt.hash('Test1234!', 10),
      firstName:     'StudentListStudent',
      lastName:      uid(),
      role:          'STUDENT',
      status:        'ACTIVE',
      emailVerified: true,
      schoolId,
    },
  });

  const student = await prisma.student.create({
    data: {
      userId:     user.id,
      schoolId,
      studentId:  `SLT-${uid()}`,
      gradeLevel, // confirms column exists; would crash with "Unknown column" if missing
    },
  });

  return { user, student };
}

async function loginUser(email) {
  const res = await request(app)
    .post('/api/v1/auth/login')
    .send({ email, password: 'Test1234!' });
  return res.body.data?.accessToken;
}

afterEach(async () => {
  try {
    // Clean up all test data created with the test email domain
    await prisma.schoolMembership.deleteMany({
      where: { user: { email: { contains: '@student-list-test.halqa' } } },
    });
    await prisma.student.deleteMany({
      where: { user: { email: { contains: '@student-list-test.halqa' } } },
    });
    await prisma.refreshToken.deleteMany({
      where: { user: { email: { contains: '@student-list-test.halqa' } } },
    });
    await prisma.user.deleteMany({
      where: { email: { contains: '@student-list-test.halqa' } },
    });
    await prisma.school.deleteMany({
      where: { name: { contains: 'Student List Test School' } },
    });
  } catch { /* ignore cleanup errors */ }
});

// ─── Task 2 regression: gradeLevel column must exist ─────────────────────────
describe('Student list — gradeLevel column regression (Task 2)', () => {
  it('GET /api/v1/students returns 200 for SCHOOL_ADMIN (not 500)', async () => {
    const { adminUser } = await seedSchoolWithAdmin();
    const token = await loginUser(adminUser.email);
    expect(token).toBeTruthy();

    const res = await request(app)
      .get('/api/v1/students')
      .set('Authorization', `Bearer ${token}`);

    // If gradeLevel column is missing this returns 500 "Unknown column".
    // A 200 confirms the migration was applied and the column exists.
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.data)).toBe(true);
  });

  it('GET /api/v1/students returns student records including gradeLevel', async () => {
    const { school, adminUser } = await seedSchoolWithAdmin();
    await seedStudent(school.id, 'Grade 5');

    const token = await loginUser(adminUser.email);
    const res = await request(app)
      .get('/api/v1/students')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    const students = res.body.data ?? [];
    expect(students.length).toBeGreaterThan(0);
    // gradeLevel must be readable — proves the column exists and Prisma returns it
    const withGrade = students.find((s) => s.gradeLevel === 'Grade 5');
    expect(withGrade).toBeTruthy();
  });

  it('GET /api/v1/students filters by level query param', async () => {
    const { school, adminUser } = await seedSchoolWithAdmin();
    await seedStudent(school.id, 'Grade 3');
    await seedStudent(school.id, 'Grade 7');

    const token = await loginUser(adminUser.email);
    const res = await request(app)
      .get('/api/v1/students?level=Grade+3')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    const students = res.body.data ?? [];
    // All returned students must match the filter
    students.forEach((s) => {
      expect(s.gradeLevel).toContain('Grade 3');
    });
  });
});

// ─── Authorization boundary ───────────────────────────────────────────────────
describe('Student list — authorization', () => {
  it('GET /api/v1/students returns 403 for SUPER_ADMIN without SchoolMembership', async () => {
    // SUPER_ADMIN has no SchoolMembership → requireSchoolMember() → 403
    // Architecture rule: never add global bypasses to requireSchoolMember()
    const superAdmin = await prisma.user.create({
      data: {
        email:         testEmail(),
        passwordHash:  await bcrypt.hash('Test1234!', 10),
        firstName:     'SuperAdminSLT',
        lastName:      'Test',
        role:          'SUPER_ADMIN',
        status:        'ACTIVE',
        emailVerified: true,
      },
    });

    const token = await loginUser(superAdmin.email);
    const res = await request(app)
      .get('/api/v1/students')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(403);
  });

  it('GET /api/v1/students returns 401 for unauthenticated request', async () => {
    const res = await request(app).get('/api/v1/students');
    expect(res.status).toBe(401);
  });
});
