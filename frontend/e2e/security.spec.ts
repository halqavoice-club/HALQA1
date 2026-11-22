import { test, expect, request as apiRequest } from '@playwright/test';
import {
  getApiToken,
  getAuthHeaders,
  API_BASE,
  TEST_USER_1_EMAIL,
  TEST_USER_1_PASSWORD,
} from './helpers/auth-helper';

/**
 * E2E — Security / Authorization flows
 * @v1 — approved V1 feature tests
 *
 * Covers: unauthenticated redirects, missing-token rejection,
 *         unauthenticated logout attempt.
 */

test.describe('Security', () => {
  test('@v1 unauthenticated logout attempt returns 401', async () => {
    // POST /api/v1/auth/logout with NO Authorization header and NO cookies.
    // Middleware chain: csrfProtect → authenticate → logout handler.
    // - csrfProtect: passes (no Origin header on a raw API call → allowed)
    // - authenticate: no Bearer token → 401
    // A fresh APIRequestContext has no cookies and sends no Origin, so the
    // request reaches `authenticate` which rejects it with 401.
    const ctx = await apiRequest.newContext({ baseURL: API_BASE });
    const res = await ctx.post('/auth/logout', {
      // Explicitly omit Authorization; fresh context has no stored cookies
    });
    await ctx.dispose();

    expect(
      res.status(),
      `Expected 401 for /auth/logout with no token, got ${res.status()}`,
    ).toBe(401);
  });

  test('@v1 protected route requires auth', async () => {
    // GET /api/v1/posts/feed with no Authorization header must return 401.
    // The authenticate middleware rejects any request missing a valid Bearer token.
    const ctx = await apiRequest.newContext({ baseURL: API_BASE });
    const res = await ctx.get('/posts/feed');
    await ctx.dispose();

    expect(
      res.status(),
      `Expected 401 for /posts/feed with no token, got ${res.status()}`,
    ).toBe(401);
  });
});
