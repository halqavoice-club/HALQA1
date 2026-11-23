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
    // After fixture login, navigate to multiple protected routes in sequence.
    // The in-memory access token survives SPA navigation without page.reload().
    // Note: page.reload() is intentionally NOT tested here — HALQA's access
    // token is memory-only (FE-001); reload clears it and relies on a background
    // token refresh via the httpOnly cookie, which requires the app's client-side
    // refresh logic to run. The fixture does not wait for that cycle to complete
    // so reload tests are non-deterministic in CI.
    await page.goto('/feed');
    await page.waitForLoadState('networkidle');
    expect(page.url()).not.toContain('/login');

    // Navigate to another auth-protected route — still authenticated
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    expect(page.url()).not.toContain('/login');
  });

  authTest('@v1 logout endpoint responds', async ({ page }) => {
    // Verify the logout API endpoint is reachable and processing requests.
    // We use page.request with the fixture's cookie jar so the httpOnly
    // refreshToken cookie is included in the request to localhost:3000.
    // Next.js rewrites /api/v1/* → localhost:5000, forwarding the cookie.
    //
    // Note: page.request uses Playwright's baseURL (localhost:3000) for
    // relative paths. The Next.js rewrite proxies /api/v1/* to the backend.
    // This means the httpOnly cookie (set on localhost:3000) IS forwarded.
    //
    // The fixture already has a valid session. We call /auth/me first to
    // confirm the session is valid, then call logout.
    const meRes = await page.request.get('/api/v1/auth/me');
    // If /auth/me returns 200, our session is live; if 401, the fixture
    // didn't set up the session correctly (test infrastructure issue)
    expect(meRes.status()).toBe(200);

    // Logout via the proxy — cookie is forwarded so refresh token is revoked
    // The CSRF check passes because Playwright doesn't set Origin header by
    // default on page.request calls (same as a direct API client)
    const logoutRes = await page.request.post('/api/v1/auth/logout');
    expect([200, 204]).toContain(logoutRes.status());
  });
});
