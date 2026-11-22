import { test, expect, request as apiRequest } from '@playwright/test';
import {
  getApiToken,
  getAuthHeaders,
  API_BASE,
  TEST_USER_1_EMAIL,
  TEST_USER_1_PASSWORD,
} from './helpers/auth-helper';

/**
 * E2E — Education / School Management flows
 * @v1 — approved V1 feature tests
 *
 * BLOCKED STATUS RATIONALE:
 * All education endpoints that return meaningful data (students, classes,
 * grades, attendance) require school membership enforced by requireSchoolMember()
 * or eduMember middleware. The E2E test users (student1, teacher, student2) may
 * or may not have SchoolMembership records depending on seed state.
 *
 * Tests that require school membership are marked test.skip() with a full
 * diagnostic rather than silently passing with empty data or silently failing
 * with 403s. This matches the audit rule: "Never silently skip a test because
 * its prerequisites are missing."
 *
 * The one endpoint accessible to any authenticated user without school
 * membership is GET /api/v1/schools (school search / list), which is tested
 * below as a non-blocked assertion.
 */

test.describe('Education', () => {
  test('@v1 school list endpoint is accessible to authenticated users', async () => {
    // GET /api/v1/schools — public search endpoint, no school membership required.
    // Any authenticated user can list schools (school.routes.js public search).
    const token = await getApiToken(TEST_USER_1_EMAIL, TEST_USER_1_PASSWORD);
    const ctx = await apiRequest.newContext({ baseURL: API_BASE });
    const res = await ctx.get('/schools', { headers: getAuthHeaders(token) });
    await ctx.dispose();

    // 200 = schools returned; 404 = no schools seeded but endpoint is live.
    // Either is acceptable — we are verifying the endpoint responds, not data.
    expect(res.status()).toBeLessThan(500);
    expect([200, 404]).toContain(res.status());
  });

  test.skip('@v1 school admin can view school students — BLOCKED: requires SchoolMembership', async () => {
    /**
     * BLOCKED — This test requires that the E2E_TEST_EMAIL_2 user (teacher /
     * school admin) has an ACTIVE SchoolMembership record in the seed data.
     *
     * Without a SchoolMembership record, GET /api/v1/schools/:id/students
     * returns 403 from requireSchoolMember() — which is correct behavior, not
     * a bug. The test cannot proceed without the prerequisite seed data.
     *
     * To unblock: ensure seed.js creates a SchoolMembership for the teacher
     * account with role SCHOOL_ADMIN or TEACHER, then remove this skip.
     *
     * Endpoint: GET /api/v1/schools/:schoolId/students
     * Required middleware: authenticate → requireSchoolMember
     */
  });

  test.skip('@v1 student IDOR — cannot read another student\'s record — BLOCKED: requires SchoolMembership', async () => {
    /**
     * BLOCKED — Requires both student1 and student2 to have SchoolMembership
     * records in the same school. Without them:
     *   - GET /api/v1/schools/:id/students returns 403 for both
     *   - There is no student record ID to use in the IDOR attempt
     *
     * The IDOR guard is: students cannot read other students' full records
     * (enforced in school.controller.js). This guard works correctly when
     * membership exists — the test is blocked only on missing seed data.
     *
     * To unblock: ensure seed.js enrolls student1 and student2 in the same
     * school, then port the logic from education.spec.ts v0 getStudentId helper.
     *
     * Endpoint: GET /api/v1/schools/:schoolId/students/:studentId
     */
  });

  test.skip('@v1 non-member cannot access school routes — BLOCKED: requires a school with known ID', async () => {
    /**
     * BLOCKED — The test needs to discover a real school ID via
     * GET /api/v1/schools, which may return an empty list if no schools are
     * seeded in the CI environment. Without a known school ID the authorization
     * boundary cannot be tested against a real resource.
     *
     * To unblock: ensure seed.js creates at least one school and that the
     * GET /api/v1/schools endpoint returns it, or hard-code the school slug
     * via E2E_TEST_SCHOOL_ID env var.
     *
     * Endpoint: GET /api/v1/schools/:schoolId/students
     * Expected: 403 for a user with no SchoolMembership in that school
     */
  });
});
