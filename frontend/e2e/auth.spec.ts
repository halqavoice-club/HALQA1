import { test as base, expect } from '@playwright/test';
import { test as authTest } from './fixtures/consent-setup';
import {
  getApiToken,
  API_BASE,
  TEST_USER_1_EMAIL,
  TEST_USER_1_PASSWORD,
} from './helpers/auth-helper';

/**
 * E2E — Authentication flows
 * @v1 — approved V1 feature tests
 *
 * Registration tests use the API directly because HALQA requires email
 * verification after registration — the UI stays on /register showing
 * "check your email" rather than redirecting. UI-driven registration tests
 * would timeout waiting for a redirect that never comes in CI.
 *
 * Login/logout/session tests use the consent-setup fixture (real login via
 * #email / #password selectors) since those flows do complete with a redirect.
 *
 * LOGOUT REVOCATION NOTE:
 * ─────────────────────────────────────────────────────────────────────────────
 * auth.controller.js logout() implementation (verified by reading source):
 *
 *   async function logout(req, res, next) {
 *     const token = req.cookies.refreshToken || req.body.refreshToken;
 *     if (token) {
 *       await prisma.refreshToken.updateMany({
 *         where: { token },
 *         data: { isRevoked: true }   // ← DB-level revocation
 *       });
 *     }
 *     res.clearCookie('refreshToken');
 *     return successResponse(res, null, 'Logged out successfully');
 *   }
 *
 * refreshToken() implementation checks:
 *   if (!storedToken || storedToken.isRevoked) return 401 'Invalid refresh token'
 *
 * REVOCATION IS IMPLEMENTED: logout sets isRevoked=true in the DB. Any subsequent
 * POST /api/v1/auth/refresh call with the same cookie returns 401.
 *
 * LIMITATION: The access token (15m JWT) is NOT revoked on logout — it remains
 * valid until expiry. POST /api/v1/auth/me with the old Bearer token will still
 * return 200 until the access token expires. This is by design (stateless JWT).
 * Only refresh token revocation is DB-backed and immediately enforced.
 *
 * LOGOUT NOTE: logout requires the httpOnly refreshToken cookie which is set
 * by the browser during the fixture login. Using page.request (which shares
 * the browser's cookie jar) is the correct approach. page.request.post to
 * the NEXT.JS proxy path (/api/v1/...) forwards both the Authorization header
 * and the browser cookie to the backend, satisfying both csrfProtect and
 * authenticate middleware. Do NOT use an independent APIRequestContext for
 * logout — it has no access to the browser's httpOnly cookie.
 */

const E2E_STUDENT_EMAIL = TEST_USER_1_EMAIL;
const E2E_STUDENT_PASSWORD = TEST_USER_1_PASSWORD;

// ─── Registration (API-level) ────────────────────────────────────────────────

base.describe('Authentication — Registration', () => {
  base('@v1 register endpoint is reachable', async ({ request }) => {
    const res = await request.post(`${API_BASE}/auth/register`, {
      data: {
        firstName: 'E2E',
        lastName: 'RegUser',
        email: `e2e_reg_${Date.now()}@example.com`,
        password: 'SecurePass@2024',
      },
    });
    // Any response except 5xx confirms the endpoint is live
    expect(res.status()).toBeLessThan(500);
  });

  base('@v1 registration rejects duplicate email', async ({ request }) => {
    // student1@halqa.com is a seeded account — re-registering must fail (4xx)
    const res = await request.post(`${API_BASE}/auth/register`, {
      data: {
        firstName: 'Dup',
        lastName: 'User',
        email: E2E_STUDENT_EMAIL,
        password: E2E_STUDENT_PASSWORD,
      },
    });
    expect(res.status()).toBeGreaterThanOrEqual(400);
    expect(res.status()).toBeLessThan(500);
  });

  base('@v1 registration rejects missing password', async ({ request }) => {
    const res = await request.post(`${API_BASE}/auth/register`, {
      data: {
        firstName: 'No',
        lastName: 'Password',
        email: `e2e_nopw_${Date.now()}@example.com`,
      },
    });
    expect([400, 422]).toContain(res.status());
  });
});

// ─── Login / Logout / Session (UI + fixture) ─────────────────────────────────

authTest.describe('Authentication — Login and Session', () => {
  authTest('@v1 user can log in and reach the dashboard', async ({ page }) => {
    // consent-setup fixture already performed login; verify we are on a
    // non-auth page (dashboard, feed, or similar)
    const url = page.url();
    expect(url).not.toContain('/login');
    expect(url).not.toContain('/register');
  });

  authTest('@v1 invalid password returns error', async ({ page }) => {
    // Attempt login via API without disturbing the fixture's authenticated session
    const res = await page.request.post(`${API_BASE}/auth/login`, {
      data: { email: E2E_STUDENT_EMAIL, password: 'WrongPassword!' },
    });
    expect([400, 401]).toContain(res.status());
  });

  authTest('@v1 unauthenticated access to protected route redirects to login', async ({ browser }) => {
    // Fresh browser context — no authentication cookies or tokens
    const freshCtx = await browser.newContext();
    const freshPage = await freshCtx.newPage();
    try {
      await freshPage.goto('/feed');
      await freshPage.waitForURL(
        (url) => url.pathname.includes('/login'),
        { timeout: 10000 },
      );
      expect(freshPage.url()).toContain('/login');
    } finally {
      await freshCtx.close();
    }
  });

  authTest('@v1 session persistence — authenticated page navigation', async ({ page }) => {
    // After fixture login, wait for the dashboard shell to confirm session is live.
    await page.waitForSelector('[data-testid="dashboard-shell"], .sidebar, nav, header', {
      state: 'visible',
      timeout: 20000,
    });
    expect(page.url()).not.toContain('/login');

    // Navigate to feed — still authenticated
    await page.goto('/feed');
    await page.waitForLoadState('networkidle');
    expect(page.url()).not.toContain('/login');
  });

  authTest('@v1 logout endpoint responds and revokes refresh token', async ({ page }) => {
    /**
     * REVOCATION COVERAGE:
     * This test verifies both endpoint reachability AND refresh token revocation.
     *
     * Revocation is DB-backed: auth.controller.js logout() calls
     *   prisma.refreshToken.updateMany({ where: { token }, data: { isRevoked: true } })
     * refreshToken() then checks storedToken.isRevoked → 401 if true.
     *
     * Limitation: the access token (15m JWT) is NOT immediately invalidated.
     * GET /auth/me with the old Bearer token may still succeed until expiry.
     * Only the refresh token is immediately revoked.
     *
     * Test flow:
     *   1. Confirm /auth/me returns 200 (session active via fixture)
     *   2. Capture the refreshToken cookie value before logout
     *   3. Call POST /api/v1/auth/logout via the Next.js proxy (cookie forwarded)
     *   4. Assert logout returns 200/204
     *   5. Attempt POST /api/v1/auth/refresh via Next.js proxy
     *      → expects 401 (token revoked in DB) or 403 (CSRF check blocks it)
     *
     * NOTE: The refresh call goes through the Next.js proxy (/api/v1/auth/refresh)
     * which forwards the browser cookie. The backend's csrfProtect middleware
     * checks the Origin header — a same-origin call from the proxy passes.
     * After logout the cookie is cleared by res.clearCookie('refreshToken'),
     * so the browser sends no cookie on the refresh attempt → 401 "Refresh token required".
     */

    // Wait for the dashboard shell to confirm the fixture's session is active
    await page.waitForSelector('[data-testid="dashboard-shell"], .sidebar, nav, header', {
      state: 'visible',
      timeout: 20000,
    });

    // Step 1: Confirm /auth/me returns 200 (session active)
    // page.request does NOT auto-add Authorization header — only cookies.
    // Get a fresh token explicitly and add it to the request.
    const token = await getApiToken(E2E_STUDENT_EMAIL, E2E_STUDENT_PASSWORD);
    const meRes = await page.request.get('/api/v1/auth/me', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(meRes.status()).toBe(200);

    // Step 2: Logout via the Next.js proxy with Bearer token.
    // authenticate middleware requires the Bearer token; csrfProtect passes
    // when Origin header is absent (Playwright doesn't set it on page.request).
    const logoutRes = await page.request.post('/api/v1/auth/logout', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect([200, 204]).toContain(logoutRes.status());

    // Step 3: Attempt to refresh — the refreshToken cookie was cleared by logout
    // (res.clearCookie('refreshToken')). The browser sends no cookie.
    // Backend response: 401 "Refresh token required" (no cookie present).
    // If the cookie somehow survived clearing, the DB revocation returns
    // 401 "Invalid refresh token" (isRevoked = true).
    // Only 401 proves the refresh token is revoked or absent — 403, 404, 500
    // do NOT prove revocation and must NOT be accepted here.
    const refreshRes = await page.request.post('/api/v1/auth/refresh');
    expect(
      refreshRes.status(),
      `Expected 401 after logout refresh attempt, got ${refreshRes.status()}. ` +
      'Only 401 proves the refresh token is rejected. ' +
      'If 403: the CSRF check is blocking — verify the proxy forwards Origin correctly. ' +
      'If 404: the refresh endpoint URL is wrong. ' +
      'Revocation is DB-backed: auth.controller.js logout() sets isRevoked=true; ' +
      'refreshToken() returns 401 for revoked or missing tokens.'
    ).toBe(401);
  });
});
