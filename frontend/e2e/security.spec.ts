import { test, expect, request as apiRequest } from '@playwright/test';

/**
 * E2E — Security / Authorization flows
 * Covers: unauthenticated redirects, role escalation, missing-token rejection
 */

const API_BASE = process.env.PLAYWRIGHT_API_URL || 'http://localhost:5000/api/v1';

async function getApiToken(email: string, password: string): Promise<string> {
  const ctx = await apiRequest.newContext({ baseURL: API_BASE });
  const res = await ctx.post('/auth/login', { data: { email, password } });
  const body = await res.json();
  await ctx.dispose();
  return body.accessToken || body.token || body.data?.accessToken || '';
}

async function getSchoolId(token: string): Promise<string | null> {
  const ctx = await apiRequest.newContext({ baseURL: API_BASE });
  const res = await ctx.get('/schools', { headers: { Authorization: `Bearer ${token}` } });
  const body = await res.json();
  await ctx.dispose();
  const schools = body.schools || body.data?.schools || body.data || [];
  if (Array.isArray(schools) && schools.length > 0) return schools[0].id;
  if (body.id) return body.id;
  return null;
}

test.describe('Security', () => {
  test('@v1 protected pages redirect to login when unauthenticated', async ({ page }) => {
    // Visit three protected routes in a fresh (unauthenticated) context
    for (const route of ['/feed', '/voice-club', '/dashboard']) {
      await page.goto(route);
      await expect(page, `Expected ${route} to redirect to /login`).toHaveURL(/\/login/, { timeout: 10000 });
    }
  });

  test('@v1 STUDENT cannot perform TEACHER role actions (role escalation)', async () => {
    const studentToken = await getApiToken('student1@halqa.com', 'Student@2024');
    if (!studentToken) { test.skip(); return; }

    const adminToken = await getApiToken('admin@halqa-academy.com', 'Admin@2024');
    const schoolId = await getSchoolId(adminToken);
    if (!schoolId) { test.skip(); return; }

    // Students must not be able to create classes — that is a TEACHER/ADMIN action
    const ctx = await apiRequest.newContext({ baseURL: API_BASE });
    const res = await ctx.post(`/schools/${schoolId}/classes`, {
      headers: { Authorization: `Bearer ${studentToken}` },
      data: { name: 'E2E Escalation Class', gradeLevel: '1' },
    });
    await ctx.dispose();

    expect(
      res.status(),
      `Expected 403 or 401 when STUDENT attempts to create a class, got ${res.status()}`
    ).toBeGreaterThanOrEqual(401);
    expect([401, 403]).toContain(res.status());
  });

  test('@v1 state-changing request without valid token is rejected', async () => {
    // POST /auth/logout with no Authorization header and no cookie.
    // The backend applies csrfProtect before authenticate on this route, so
    // a raw request with neither a CSRF token nor an auth token is rejected
    // as either 401 (no auth) or 403 (CSRF / forbidden). Both are correct
    // rejections — the key assertion is that the request is NOT accepted (not 2xx).
    const ctx = await apiRequest.newContext({ baseURL: API_BASE });
    const res = await ctx.post('/auth/logout', {
      // Explicitly omit Authorization header; no stored cookies in a fresh context
      data: {},
    });
    await ctx.dispose();

    expect(
      res.status(),
      `Expected 401 or 403 for /auth/logout with no token, got ${res.status()}`
    ).toBeGreaterThanOrEqual(401);
    expect(
      res.status(),
      `Expected 401 or 403 for /auth/logout with no token, got ${res.status()}`
    ).toBeLessThan(500);
    expect([401, 403]).toContain(res.status());
  });
});
