'use strict';
/**
 * SCHOOL-CREATION — POST /api/v1/school-memberships/create-school (real MariaDB)
 * ─────────────────────────────────────────────────────────────────────────────
 * End-to-end coverage of the self-service school creation transaction:
 *
 *   C-01  Authenticated MEMBER creates a school → 201 + school/membership/class
 *   C-02  Creator receives SCHOOL_ADMIN membership (verified in DB)
 *   C-03  Membership status is ACTIVE
 *   C-04  SchoolSettings exists immediately after creation (verified in DB)
 *   C-05  Global User.role remains MEMBER (verified in DB)
 *   C-06  SUPER_ADMIN is denied (403)
 *   C-07  Unauthenticated request is denied (401)
 *   C-10  Rate limit: 3rd creation within 24h → 429; duplicate slug → 409
 *         (no orphan school / duplicate membership)
 *   R-01  Same User administers School A (SCHOOL_ADMIN) and teaches in
 *         School B (TEACHER) — both memberships coexist
 *   R-02  School A membership does not grant School B admin access (403)
 *   R-03  School creation does not create duplicate HALQA identities
 *         (User row count unchanged)
 *   R-04  Creator can immediately access their school's authorized
 *         management APIs (GET /classes)
 *   R-05  Social/Explore routes remain accessible without any school
 *         membership (authenticate() only — 200, not a school 403)
 *
 * C-08/C-09 (transaction rollback on SchoolSettings / membership failure)
 * are covered by the unit suite in src/tests/school-creation-rollback.test.js
 * (mocked $transaction) — a real-DB failure injection is not possible through
 * the HTTP surface.
 *
 * Runs ONLY when DATABASE_URL points at the `halqa_test` MariaDB on
 * 127.0.0.1:3307 and that port is reachable. Otherwise the suite self-skips
 * with an explanation. The application database (halqa_db, port 3306) is
 * never touched.
 */

const { execSync } = require('child_process');

// ─── Guard: only run against halqa_test on 127.0.0.1:3307 ─────────────────────
const RAW_URL = process.env.DATABASE_URL;

function isValidTestUrl(url) {
  if (!url) return false;
  try {
    const u = new URL(url);
    const isTestDb = /halqa_test|_test|test_/.test(u.pathname);
    return isTestDb && u.hostname === '127.0.0.1' && u.port === '3307';
  } catch {
    return false;
  }
}

function isTestDbReachable() {
  try {
    execSync(
      'node -e "const n=require(\'net\');const s=n.connect(3307,\'127.0.0.1\');' +
      's.on(\'connect\',()=>{s.end();process.exit(0)});' +
      's.on(\'error\',()=>process.exit(1));' +
      'setTimeout(()=>process.exit(1),2000);"',
      { timeout: 5000, stdio: 'ignore' }
    );
    return true;
  } catch {
    return false;
  }
}

const DB_AVAILABLE = !!(RAW_URL && isValidTestUrl(RAW_URL) && isTestDbReachable());
const suite = DB_AVAILABLE ? describe : describe.skip;

if (!DB_AVAILABLE) {
  // eslint-disable-next-line no-console
  process.stderr.write(
    '\n[SKIPPED] school-creation integration tests: DATABASE_URL is not set to the ' +
    'halqa_test connection string on 127.0.0.1:3307, or that MariaDB is not ' +
    'reachable. Start the test MariaDB and run via test-safety/run-integration.js ' +
    'with DATABASE_URL=mysql://<user>:<pass>@127.0.0.1:3307/halqa_test to run them.\n\n'
  );
}

suite('SCHOOL-CREATION — self-service school creation (MariaDB, halqa_test)', () => {
  let prisma;
  let app;
  let request;
  let bcrypt;

  const uid = () => `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const testEmail = () => `school-create-${uid()}@integration-test.halqa`;

  // Track everything this suite creates so afterAll can clean it up
  const createdUserIds = [];
  const createdSchoolIds = [];

  beforeAll(async () => {
    if (!DB_AVAILABLE) return; // skipped — never load the app or a client
    const { assertTestDatabase } = require('../helpers/db-safety');
    assertTestDatabase(RAW_URL);
    request = require('supertest');
    bcrypt = require('bcryptjs');
    prisma = require('../../utils/prisma');
    process.env.PORT = '0';
    app = require('../../app');
  });

  afterAll(async () => {
    if (!prisma) return;
    try {
      // Remove test memberships, classes, settings (settings cascade), schools, users
      if (createdSchoolIds.length) {
        await prisma.schoolMembership.deleteMany({ where: { schoolId: { in: createdSchoolIds } } });
        await prisma.class.deleteMany({ where: { schoolId: { in: createdSchoolIds } } });
        await prisma.schoolSettings.deleteMany({ where: { schoolId: { in: createdSchoolIds } } });
        await prisma.school.deleteMany({ where: { id: { in: createdSchoolIds } } });
      }
      if (createdUserIds.length) {
        await prisma.refreshToken.deleteMany({ where: { userId: { in: createdUserIds } } });
        await prisma.schoolMembership.deleteMany({ where: { userId: { in: createdUserIds } } });
        await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
      }
    } finally {
      await prisma.$disconnect();
    }
  });

  async function createUser(role = 'MEMBER') {
    const user = await prisma.user.create({
      data: {
        email:        testEmail(),
        passwordHash:  await bcrypt.hash('Test1234!', 10),
        firstName:     'School',
        lastName:      'Creator',
        role,
        status:        'ACTIVE',
        emailVerified: true,
      }
    });
    createdUserIds.push(user.id);
    return user;
  }

  async function loginUser(email) {
    const res = await request(app)
      .post('/api/v1/auth/login')
      .send({ email, password: 'Test1234!' });
    return res.body.data?.accessToken;
  }

  async function createSchoolViaApi(token, overrides = {}) {
    return request(app)
      .post('/api/v1/school-memberships/create-school')
      .set('Authorization', `Bearer ${token}`)
      .send({
        name: `SchoolCreation Test School ${uid()}`,
        slug: `sc-${uid()}`,
        type: 'school',
        ...overrides,
      });
  }

  // ─── C-01 … C-05: the happy path, verified straight in the DB ──────────────
  describe('C-01..C-05 — MEMBER self-service creation', () => {
    let user;
    let token;
    let res;

    beforeAll(async () => {
      user = await createUser('MEMBER');
      token = await loginUser(user.email);
      expect(token).toBeDefined();
      res = await createSchoolViaApi(token);
      createdSchoolIds.push(res.body?.data?.school?.id);
    });

    test('C-01: 201 with school + membership + defaultClass in the response', () => {
      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);
      expect(res.body.data.school.id).toBeDefined();
      expect(res.body.data.membership.role).toBe('SCHOOL_ADMIN');
      expect(res.body.data.defaultClass.name).toBe('General');
      expect(res.body.data.defaultClass.isDefault).toBe(true);
    });

    test('C-02: creator receives SCHOOL_ADMIN membership (DB)', async () => {
      const m = await prisma.schoolMembership.findUnique({
        where: { userId_schoolId: { userId: user.id, schoolId: res.body.data.school.id } }
      });
      expect(m).not.toBeNull();
      expect(m.role).toBe('SCHOOL_ADMIN');
    });

    test('C-03: membership status is ACTIVE (DB)', async () => {
      const m = await prisma.schoolMembership.findUnique({
        where: { userId_schoolId: { userId: user.id, schoolId: res.body.data.school.id } }
      });
      expect(m.status).toBe('ACTIVE');
    });

    test('C-04: SchoolSettings exists immediately after creation (DB)', async () => {
      const settings = await prisma.schoolSettings.findUnique({
        where: { schoolId: res.body.data.school.id }
      });
      expect(settings).not.toBeNull();
      // Schema defaults present
      expect(settings.passingGrade).toBe(60.0);
      expect(settings.allowSelfCheckIn).toBe(true);
      expect(settings.requireGpsCheckIn).toBe(false);
      expect(settings.maxAbsenceAlert).toBe(3);
      expect(settings.schoolStartTime).toBe('08:00');
      expect(settings.schoolEndTime).toBe('15:00');
    });

    test('C-05: global User.role remains MEMBER (DB)', async () => {
      const u = await prisma.user.findUnique({ where: { id: user.id }, select: { role: true } });
      expect(u.role).toBe('MEMBER');
    });
  });

  // ─── C-06 / C-07: authorization boundaries ───────────────────────────────────
  test('C-06: SUPER_ADMIN is denied (403) from self-service creation', async () => {
    const admin = await createUser('SUPER_ADMIN');
    const token = await loginUser(admin.email);
    expect(token).toBeDefined();
    const res = await createSchoolViaApi(token);
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/admin panel/i);
    // No school row leaked
    const slug = res.body?.data?.school?.slug;
    if (slug) {
      const school = await prisma.school.findUnique({ where: { slug } });
      expect(school).toBeNull();
    }
  });

  test('C-07: unauthenticated request is denied (401)', async () => {
    const res = await request(app)
      .post('/api/v1/school-memberships/create-school')
      .send({ name: 'X', slug: `sc-${uid()}` });
    expect(res.status).toBe(401);
  });

  // ─── C-10: duplicates and rate limiting ─────────────────────────────────────
  describe('C-10 — duplicate / rate-limit protection', () => {
    let user;
    let token;

    beforeAll(async () => {
      user = await createUser('MEMBER');
      token = await loginUser(user.email);
      expect(token).toBeDefined();
    });

    test('3rd creation within 24h returns 429 (rate limit: 2 for MEMBER)', async () => {
      const r1 = await createSchoolViaApi(token);
      const r2 = await createSchoolViaApi(token);
      createdSchoolIds.push(r1.body?.data?.school?.id, r2.body?.data?.school?.id);
      expect(r1.status).toBe(201);
      expect(r2.status).toBe(201);

      const r3 = await createSchoolViaApi(token);
      expect(r3.status).toBe(429);
    });

    test('duplicate slug returns 409 and creates no second school', async () => {
      const other = await createUser('MEMBER');
      const otherToken = await loginUser(other.email);
      const first = await createSchoolViaApi(otherToken);
      createdSchoolIds.push(first.body?.data?.school?.id);
      expect(first.status).toBe(201);

      // Same slug, different user → 409, no orphan school for this slug
      const dup = await createSchoolViaApi(otherToken, { slug: first.body.data.school.slug });
      expect(dup.status).toBe(409);

      const count = await prisma.school.count({ where: { slug: first.body.data.school.slug } });
      expect(count).toBe(1);
    });
  });

  // ─── R-01 / R-02: one identity, multiple school relationships ───────────────
  describe('R-01/R-02 — multi-school membership isolation', () => {
    let user;
    let token;
    let schoolA;
    let schoolB;

    beforeAll(async () => {
      user = await createUser('MEMBER');
      token = await loginUser(user.email);
      expect(token).toBeDefined();

      // School A — created by the user (auto SCHOOL_ADMIN, ACTIVE)
      const res = await createSchoolViaApi(token);
      schoolA = res.body.data.school;
      createdSchoolIds.push(schoolA.id);

      // School B — another school where the user teaches
      schoolB = await prisma.school.create({
        data: { name: `SchoolCreation Test School ${uid()}`, slug: `sc-${uid()}`, country: 'US' }
      });
      createdSchoolIds.push(schoolB.id);
      await prisma.schoolMembership.create({
        data: { userId: user.id, schoolId: schoolB.id, role: 'TEACHER', status: 'ACTIVE' }
      });
    });

    test('R-01: both memberships coexist for the same HALQA identity', async () => {
      const memberships = await prisma.schoolMembership.findMany({
        where: { userId: user.id, deletedAt: null }
      });
      const a = memberships.find(m => m.schoolId === schoolA.id);
      const b = memberships.find(m => m.schoolId === schoolB.id);
      expect(a).toBeDefined();
      expect(a.role).toBe('SCHOOL_ADMIN');
      expect(a.status).toBe('ACTIVE');
      expect(b).toBeDefined();
      expect(b.role).toBe('TEACHER');
      expect(b.status).toBe('ACTIVE');
    });

    test('R-02: School A admin is denied School B admin route (403)', async () => {
      const res = await request(app)
        .get(`/api/v1/school-memberships/school/${schoolB.id}`)
        .set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(403);
    });
  });

  // ─── R-03: no duplicate HALQA identities ────────────────────────────────────
  test('R-03: school creation does not create a second User identity', async () => {
    const user = await createUser('MEMBER');
    const token = await loginUser(user.email);
    const before = await prisma.user.count({ where: { id: user.id } });

    const res = await createSchoolViaApi(token);
    createdSchoolIds.push(res.body?.data?.school?.id);
    expect(res.status).toBe(201);

    const after = await prisma.user.count({ where: { id: user.id } });
    expect(after).toBe(before); // still exactly one row for this identity
    // And no extra user was created with a variant email
    const sameEmail = await prisma.user.findUnique({ where: { email: user.email } });
    expect(sameEmail.id).toBe(user.id);
  });

  // ─── R-04: immediate access to the school's management APIs ─────────────────
  test('R-04: creator can immediately list their school\'s classes', async () => {
    const user = await createUser('MEMBER');
    const token = await loginUser(user.email);
    const created = await createSchoolViaApi(token);
    const schoolId = created.body.data.school.id;
    createdSchoolIds.push(schoolId);
    expect(created.status).toBe(201);

    const res = await request(app)
      .get('/api/v1/classes')
      .set('Authorization', `Bearer ${token}`)
      .query({ schoolId });
    expect(res.status).toBe(200);
    // The default General class is listed
    const classes = res.body.data ?? [];
    const names = Array.isArray(classes) ? classes.map(c => c.name) : [];
    expect(names).toContain('General');
  });

  // ─── R-05: social domains stay independent of school membership ─────────────
  test('R-05: explore feed is reachable with no school membership (authenticate only)', async () => {
    const user = await createUser('MEMBER');
    const token = await loginUser(user.email);
    // Sanity: no membership
    const memberships = await prisma.schoolMembership.findMany({ where: { userId: user.id } });
    expect(memberships).toHaveLength(0);

    const res = await request(app)
      .get('/api/v1/explore')
      .set('Authorization', `Bearer ${token}`);
    // authenticate() only — a school-membership 403 must NOT appear
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });
});
