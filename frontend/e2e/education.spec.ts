import { test, expect, request as apiRequest } from '@playwright/test';

/**
 * E2E — Education / School Management flows
 * Covers: role-based data access, IDOR, school authorization boundary,
 *         SUPER_ADMIN without SchoolMembership boundary
 */

const API_BASE = process.env.PLAYWRIGHT_API_URL || 'http://localhost:5000/api/v1';

async function loginAs(page: any, email: string, password: string) {
  await page.goto('/login');
  await page.waitForSelector('input[type="email"], input[name="email"]', { state: 'visible' });
  await page.locator('input[type="email"], input[name="email"]').first().fill(email);
  await page.locator('input[type="password"], input[name="password"]').first().fill(password);
  await page.locator('button[type="submit"]').first().click();
  await page.waitForURL(url => !url.pathname.includes('/login'), { timeout: 15000 });
  await page.waitForSelector('[data-testid="dashboard-shell"], nav, .sidebar, header', { state: 'visible', timeout: 20000 });
}

async function getApiToken(email: string, password: string): Promise<string> {
  const ctx = await apiRequest.newContext({ baseURL: API_BASE });
  const res = await ctx.post('/auth/login', { data: { email, password } });
  const body = await res.json();
  await ctx.dispose();
  return body.accessToken || body.token || body.data?.accessToken || '';
}

/** Returns the first school ID visible to the given token, or null */
async function getSchoolId(token: string): Promise<string | null> {
  const ctx = await apiRequest.newContext({ baseURL: API_BASE });
  const res = await ctx.get('/schools', { headers: { Authorization: `Bearer ${token}` } });
  const body = await res.json();
  await ctx.dispose();
  const schools = body.schools || body.data?.schools || body.data || [];
  if (Array.isArray(schools) && schools.length > 0) return schools[0].id;
  // Single-school response
  if (body.id) return body.id;
  return null;
}

/** Returns the user's own student record ID, or null */
async function getStudentId(token: string, schoolId: string): Promise<string | null> {
  const ctx = await apiRequest.newContext({ baseURL: API_BASE });
  // Try /auth/me first to get userId, then look up student record
  const meRes = await ctx.get('/auth/me', { headers: { Authorization: `Bearer ${token}` } });
  const meBody = await meRes.json();
  const userId = meBody.id || meBody.data?.id || meBody.user?.id;
  if (!userId) { await ctx.dispose(); return null; }

  const studRes = await ctx.get(`/schools/${schoolId}/students`, { headers: { Authorization: `Bearer ${token}` } });
  const studBody = await studRes.json();
  await ctx.dispose();
  const students = studBody.students || studBody.data?.students || studBody.data || [];
  const record = students.find((s: any) => s.userId === userId || s.user?.id === userId);
  return record?.id || null;
}

test.describe('Education', () => {
  test('@v1 school admin can view school data', async ({ page }) => {
    await loginAs(page, 'admin@halqa-academy.com', 'Admin@2024');

    // Navigate to school admin dashboard
    await page.goto('/admin');
    const altNav = page.locator('a[href*="admin"], a[href*="school"], [data-testid="nav-admin"]').first();
    const altVisible = await altNav.isVisible({ timeout: 5000 }).catch(() => false);
    if (altVisible) await altNav.click();

    // School dashboard should show some data (students, stats, etc.)
    const dashContent = page.locator(
      '[data-testid="school-dashboard"], [data-testid="admin-dashboard"], h1, h2, [data-testid="stats"], table'
    );
    await expect(dashContent.first()).toBeVisible({ timeout: 20000 });
  });

  test('@v1 teacher can view their class data', async ({ page }) => {
    await loginAs(page, 'teacher@halqa-academy.com', 'Teacher@2024');

    await page.goto('/classes');
    const altNav = page.locator('a[href*="class"], a[href*="student"], [data-testid="nav-classes"]').first();
    const altVisible = await altNav.isVisible({ timeout: 5000 }).catch(() => false);
    if (altVisible) await altNav.click();

    // Class list or class detail should render
    const classContent = page.locator(
      '[data-testid="class-list"], [data-testid="class-card"], table, h1, h2, [data-testid="class-name"]'
    );
    await expect(classContent.first()).toBeVisible({ timeout: 20000 });
  });

  test('@v1 student can view own data', async ({ page }) => {
    await loginAs(page, 'student1@halqa.com', 'Student@2024');

    // Navigate to profile or grades
    await page.goto('/profile');
    const gradeNav = page.locator('a[href*="grade"], a[href*="profile"], [data-testid="nav-profile"]').first();
    const gradeVisible = await gradeNav.isVisible({ timeout: 5000 }).catch(() => false);
    if (gradeVisible) await gradeNav.click();

    // Profile or grade data should render
    const profileContent = page.locator(
      '[data-testid="student-profile"], [data-testid="grades"], [data-testid="profile-card"], h1, h2, table'
    );
    await expect(profileContent.first()).toBeVisible({ timeout: 20000 });
  });

  test('@v1 student cannot view another student\'s data (IDOR)', async () => {
    const token1 = await getApiToken('student1@halqa.com', 'Student@2024');
    const token2 = await getApiToken('student2@halqa.com', 'Student@2024');
    const adminToken = await getApiToken('admin@halqa-academy.com', 'Admin@2024');

    const schoolId = await getSchoolId(adminToken);
    if (!schoolId) { test.skip(); return; }

    const student1Id = await getStudentId(token1, schoolId);
    if (!student1Id) { test.skip(); return; }

    // student2 attempts to GET student1's record directly
    const ctx2 = await apiRequest.newContext({ baseURL: API_BASE });
    const res = await ctx2.get(`/schools/${schoolId}/students/${student1Id}`, {
      headers: { Authorization: `Bearer ${token2}` },
    });
    await ctx2.dispose();

    expect(
      res.status(),
      `Expected 403 or 401 when student2 reads student1's record, got ${res.status()}`
    ).toBeGreaterThanOrEqual(401);
    expect([401, 403]).toContain(res.status());
  });

  test('@v1 non-member cannot access school routes (school authorization boundary)', async () => {
    // Register a fresh user with no school membership
    const freshEmail = `e2e_nomember_${Date.now()}@example.com`;
    const regCtx = await apiRequest.newContext({ baseURL: API_BASE });
    await regCtx.post('/auth/register', {
      data: { email: freshEmail, password: 'SecurePass@2024', name: 'E2E NoMember' },
    });
    await regCtx.dispose();

    const freshToken = await getApiToken(freshEmail, 'SecurePass@2024');
    if (!freshToken) { test.skip(); return; }

    // Get school ID using admin token
    const adminToken = await getApiToken('admin@halqa-academy.com', 'Admin@2024');
    const schoolId = await getSchoolId(adminToken);
    if (!schoolId) { test.skip(); return; }

    // Fresh user (no membership) attempts to access school students list
    const freshCtx = await apiRequest.newContext({ baseURL: API_BASE });
    const res = await freshCtx.get(`/schools/${schoolId}/students`, {
      headers: { Authorization: `Bearer ${freshToken}` },
    });
    await freshCtx.dispose();

    expect(
      res.status(),
      `Expected 403 or 401 from non-member accessing school routes, got ${res.status()}`
    ).toBeGreaterThanOrEqual(401);
    expect([401, 403]).toContain(res.status());
  });

  test('@v1 SUPER_ADMIN without SchoolMembership cannot access school data', async () => {
    // superadmin@halqa.com is a SUPER_ADMIN with no explicit SchoolMembership record
    // Per architecture rule: SUPER_ADMIN must have SchoolMembership to access school data
    const superToken = await getApiToken('superadmin@halqa.com', 'Admin@2024');
    if (!superToken) { test.skip(); return; }

    const adminToken = await getApiToken('admin@halqa-academy.com', 'Admin@2024');
    const schoolId = await getSchoolId(adminToken);
    if (!schoolId) { test.skip(); return; }

    const superCtx = await apiRequest.newContext({ baseURL: API_BASE });
    const res = await superCtx.get(`/schools/${schoolId}/students`, {
      headers: { Authorization: `Bearer ${superToken}` },
    });
    await superCtx.dispose();

    expect(
      res.status(),
      `Expected 403 when SUPER_ADMIN without SchoolMembership accesses school data, got ${res.status()}`
    ).toBeGreaterThanOrEqual(401);
    expect([401, 403]).toContain(res.status());
  });
});
