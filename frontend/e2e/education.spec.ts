import { test, expect, request as apiRequest } from '@playwright/test';
import {
  getApiToken,
  getAuthHeaders,
  API_BASE,
  TEST_USER_1_EMAIL,
  TEST_USER_1_PASSWORD,
  TEST_ADMIN_EMAIL,
  TEST_ADMIN_PASSWORD,
  TEST_SUPER_ADMIN_EMAIL,
  TEST_SUPER_ADMIN_PASSWORD,
} from './helpers/auth-helper';

/**
 * E2E — Education / School Management flows
 * @v1 — approved V1 feature tests
 *
 * Routes verified against:
 *   backend/src/routes/student.routes.js  — mounted at /api/v1/students
 *   backend/src/routes/school.routes.js   — mounted at /api/v1/schools
 *   backend/src/prisma/seed.js            — seed users and memberships
 *
 * Student endpoints used:
 *   GET  /api/v1/students       — list students (requires active SchoolMembership)
 *   GET  /api/v1/students/:id   — get one student (requires active SchoolMembership)
 *
 * Authorization middleware:
 *   eduMember (educationAuth.js) → requireSchoolMember() — blocks any user
 *   without an ACTIVE SchoolMembership record. This correctly blocks
 *   SUPER_ADMIN (platform role) who has no SchoolMembership in seed.js.
 *
 * Seed users with ACTIVE SchoolMembership in Halqa Academy:
 *   admin@halqa-academy.com  — SCHOOL_ADMIN membership
 *   teacher@halqa-academy.com — TEACHER membership
 *   student1@halqa.com       — STUDENT membership
 *   student2@halqa.com       — STUDENT membership
 *   parent@halqa.com         — GUARDIAN membership
 *
 * Seed users WITHOUT SchoolMembership:
 *   superadmin@halqa.com     — SUPER_ADMIN platform role, no membership record
 *
 * Task 2 root cause (confirmed by code audit):
 *   The init migration (20260418105524_init) created the `students` table without
 *   the `gradeLevel` column. schema.prisma declares gradeLevel String? on the
 *   Student model and @@index([gradeLevel]). The generated Prisma client includes
 *   gradeLevel in every SELECT; findMany crashed with "Unknown column" → HTTP 500.
 *   Fix: migration 20261120_add_gradeLevel_to_students adds the column + index.
 *   After this migration, listStudents returns 200 for SCHOOL_ADMIN.
 */

test.describe('Education', () => {
  // ---------------------------------------------------------------------------
  // Test: School list endpoint authorization
  //
  // GET /api/v1/schools uses authorize('SUPER_ADMIN') (school.routes.js).
  // SUPER_ADMIN gets 200. Any other authenticated user gets 403.
  // We test both outcomes with absolute URLs (no newContext({ baseURL }) pattern).
  // ---------------------------------------------------------------------------
  test('@v1 school list endpoint returns 403 for non-admin users', async () => {
    // GET /api/v1/schools — only SUPER_ADMIN may list all schools.
    // student1 is a STUDENT role → 403 from authorize('SUPER_ADMIN').
    // We use an absolute URL (${API_BASE}/schools) to avoid the /api/v1 segment
    // loss that occurs when leading-slash paths are used with baseURL contexts.
    const token = await getApiToken(TEST_USER_1_EMAIL, TEST_USER_1_PASSWORD);
    const ctx = await apiRequest.newContext();
    const res = await ctx.get(`${API_BASE}/schools`, { headers: getAuthHeaders(token) });
    await ctx.dispose();

    // Student must be blocked from listing all schools — 403 from role guard.
    // A 404 would indicate the wrong URL was used (false positive).
    expect(
      res.status(),
      `Expected 403 for STUDENT on GET /api/v1/schools, got ${res.status()}. ` +
      `If 404, the URL is wrong — verify API_BASE ends with /api/v1.`,
    ).toBe(403);
  });

  test('@v1 school list endpoint returns 200 for SUPER_ADMIN', async () => {
    // GET /api/v1/schools — SUPER_ADMIN role gets full list access.
    const token = await getApiToken(TEST_SUPER_ADMIN_EMAIL, TEST_SUPER_ADMIN_PASSWORD);
    const ctx = await apiRequest.newContext();
    const res = await ctx.get(`${API_BASE}/schools`, { headers: getAuthHeaders(token) });
    await ctx.dispose();

    expect(
      res.status(),
      `Expected 200 for SUPER_ADMIN on GET /api/v1/schools, got ${res.status()}.`,
    ).toBe(200);
  });

  // ---------------------------------------------------------------------------
  // Test A: School admin can access the school's student list
  //
  // admin@halqa-academy.com has role SCHOOL_ADMIN and an ACTIVE SchoolMembership
  // for Halqa Academy (seed.js). The student list endpoint uses eduMember
  // middleware which checks SchoolMembership — admin passes → 200.
  //
  // Task 2: The original 500 was caused by a missing `gradeLevel` column in the
  // students table. Migration 20261120_add_gradeLevel_to_students fixes this.
  // After that migration, this test must return 200 — test.skip() on 500 has
  // been removed; a 500 response is now a test failure that surfaces the bug.
  // ---------------------------------------------------------------------------
  test('@v1 school admin can view school student list', async () => {
    const token = await getApiToken(TEST_ADMIN_EMAIL, TEST_ADMIN_PASSWORD);
    const ctx = await apiRequest.newContext();
    const res = await ctx.get(`${API_BASE}/students`, { headers: getAuthHeaders(token) });
    const json = res.status() === 200 ? await res.json() : null;
    await ctx.dispose();

    // School admin has an active SchoolMembership (seed.js) — must get 200.
    // A 403 means authorization failed for a legitimate member (bug).
    // A 500 means the backend student list query crashed — escalate as backend
    // bug (likely gradeLevel migration not applied; run npx prisma migrate deploy).
    expect(
      res.status(),
      `School admin GET /api/v1/students expected 200, got ${res.status()}. ` +
      `If 500: run 'npx prisma migrate deploy' in backend/ to apply the gradeLevel migration. ` +
      `If 403: check SchoolMembership for admin@halqa-academy.com in seed.js.`,
    ).toBe(200);

    // Response is paginated: { success, data: [...], pagination: {...} }
    const students: any[] = json?.data ?? [];
    expect(Array.isArray(students)).toBe(true);
    // seed.js creates at least student1, student2, student3 → at least 1 student
    expect(
      students.length,
      `Expected at least 1 student in the school list, got ${students.length}. ` +
      `Verify seed.js has been run on this environment.`,
    ).toBeGreaterThan(0);
  });

  // ---------------------------------------------------------------------------
  // Test B: Cross-school IDOR — BLOCKED (documented release blocker)
  //
  // All seeded users (student1, student2, admin, teacher) are in the SAME school
  // (Halqa Academy). A true cross-school IDOR test requires users in DIFFERENT
  // schools. Runtime setup is BLOCKED because:
  //   1. POST /api/v1/schools (SUPER_ADMIN) creates School B but does NOT create
  //      a SchoolMembership for SUPER_ADMIN in School B.
  //   2. POST /api/v1/school-memberships/create-school is blocked for SUPER_ADMIN.
  //   3. POST /api/v1/school-memberships/invite requires the caller to have a
  //      school membership in the target school (which SUPER_ADMIN does not have).
  //   4. POST /api/v1/school-memberships/join creates a PENDING record; there is
  //      no way to approve it programmatically without a school admin for School B.
  //
  // RESOLUTION REQUIRED: Extend seed.js to include a second school (School B)
  // with an independently seeded ACTIVE student. Enable this test once that
  // seed data exists. This is a V1 RELEASE BLOCKER.
  // ---------------------------------------------------------------------------
  test.skip('@v1 cross-school IDOR — student in School A cannot read student record in School B', () => {
    // BLOCKED: Requires seeded "School B" + ACTIVE student in School B.
    // Runtime creation is blocked (see comment above).
    // Extend seed.js to include School B + Student B, then remove this skip.
    // Resolution tracked as V1 release blocker in HALQA-RB-012-FINAL-INTEGRITY-REPORT.md.
  });

  // ---------------------------------------------------------------------------
  // Test C: User without school membership cannot access school-scoped routes
  //
  // superadmin@halqa.com has role SUPER_ADMIN but NO SchoolMembership record
  // (seed.js does not create a SchoolMembership for SUPER_ADMIN).
  // requireSchoolMember() explicitly blocks SUPER_ADMIN (platform role) → 403.
  //
  // Architecture rule (structure.md): "SUPER_ADMIN scope — SUPER_ADMIN is a
  // platform admin, not a school admin. Never add global bypasses to
  // requireSchoolMember() or requireSchoolAccess()."
  // ---------------------------------------------------------------------------
  test('@v1 non-member cannot access school-scoped student routes', async () => {
    // superadmin@halqa.com has no SchoolMembership → requireSchoolMember() → 403
    const superToken = await getApiToken(TEST_SUPER_ADMIN_EMAIL, TEST_SUPER_ADMIN_PASSWORD);
    const ctx = await apiRequest.newContext();
    const res = await ctx.get(`${API_BASE}/students`, { headers: getAuthHeaders(superToken) });
    await ctx.dispose();

    // Must be 403 — SUPER_ADMIN without SchoolMembership is explicitly blocked.
    // A 200 here would mean the school-scoped route has been bypassed (architecture violation).
    // A 404 would indicate the wrong URL was used.
    expect(
      res.status(),
      `Expected 403 for SUPER_ADMIN without SchoolMembership on /api/v1/students, got ${res.status()}`,
    ).toBe(403);
  });
});
