import { request as apiRequest, type APIRequestContext } from '@playwright/test';

/**
 * Shared authentication helper for HALQA E2E tests.
 *
 * All helpers go directly to the backend via PLAYWRIGHT_API_URL (bypassing
 * the Next.js proxy) so they work in API-only tests that have no browser page.
 *
 * Login response contract (auth.controller.js):
 *   POST /api/v1/auth/login → 200
 *   {
 *     success: true,
 *     message: "Login successful",
 *     data: { user, accessToken, refreshToken, expiresIn, mustChangePassword }
 *   }
 *   Token field: data.accessToken  (NOT root-level accessToken)
 */

export const API_BASE =
  process.env.PLAYWRIGHT_API_URL || 'http://localhost:5000/api/v1';

// ─── Seeded test user constants ───────────────────────────────────────────────
// CI supplies these as repository secrets. Local dev uses the seeded defaults.
// Never hardcode passwords — always go through these constants.

export const TEST_USER_1_EMAIL =
  process.env.E2E_TEST_EMAIL || 'student1@halqa.com';
export const TEST_USER_1_PASSWORD =
  process.env.E2E_TEST_PASSWORD || 'Student@2024';

export const TEST_USER_2_EMAIL =
  process.env.E2E_TEST_EMAIL_2 || 'teacher@halqa-academy.com';
export const TEST_USER_2_PASSWORD =
  process.env.E2E_TEST_PASSWORD_2 || 'Teacher@2024';

export const TEST_USER_3_EMAIL =
  process.env.E2E_TEST_EMAIL_3 || 'student2@halqa.com';
export const TEST_USER_3_PASSWORD =
  process.env.E2E_TEST_PASSWORD_3 || 'Student@2024';

// Task 2b — Education test users (seeded in seed.js)
export const TEST_ADMIN_EMAIL =
  process.env.E2E_TEST_ADMIN_EMAIL || 'admin@halqa-academy.com';
export const TEST_ADMIN_PASSWORD =
  process.env.E2E_TEST_ADMIN_PASSWORD || 'Admin@2024';

export const TEST_SUPER_ADMIN_EMAIL =
  process.env.E2E_TEST_SUPER_ADMIN_EMAIL || 'superadmin@halqa.com';
export const TEST_SUPER_ADMIN_PASSWORD =
  process.env.E2E_TEST_SUPER_ADMIN_PASSWORD || 'Admin@2024';

// ─── Core helpers ─────────────────────────────────────────────────────────────

/**
 * Obtain a JWT access token for the given user by calling the real backend
 * login endpoint. Throws immediately with a full diagnostic if login fails
 * or if the response is missing the access token — never returns an empty
 * string that would let tests silently continue with a useless Bearer header.
 *
 * Uses APIRequestContext so this can be called from tests that have no page.
 */
export async function getApiToken(
  email: string,
  password: string,
): Promise<string> {
  // Use newContext() WITHOUT baseURL, then call the absolute URL directly.
  // NEVER use newContext({ baseURL: API_BASE }) with a leading-slash path like
  // '/auth/login' — standard URL resolution drops the /api/v1 path segment:
  //   baseURL='http://localhost:5000/api/v1' + '/auth/login'
  //   → http://localhost:5000/auth/login   ← WRONG (backend 404 catch-all)
  const ctx = await apiRequest.newContext();
  let body: any;
  let status: number;

  try {
    const res = await ctx.post(`${API_BASE}/auth/login`, { data: { email, password } });
    status = res.status();
    body = await res.json();
  } finally {
    await ctx.dispose();
  }

  // Reject non-200 responses immediately with a useful message
  if (status !== 200 || !body?.success) {
    throw new Error(
      `[auth-helper] Login failed for "${email}": HTTP ${status} — ` +
        JSON.stringify(body),
    );
  }

  // 2FA accounts cannot be used in E2E — the challengeToken path has no
  // automated TOTP step. Fail loudly so the developer knows which account
  // to fix rather than getting cryptic 401s downstream.
  if (body.data?.requiresTOTP) {
    throw new Error(
      `[auth-helper] "${email}" has 2FA enabled. ` +
        `Use a test account without 2FA for E2E tests.`,
    );
  }

  // The access token lives at data.accessToken per the login response contract
  const token: string | undefined = body.data?.accessToken;

  if (!token) {
    throw new Error(
      `[auth-helper] Login response for "${email}" is missing data.accessToken. ` +
        `Full response: ${JSON.stringify(body)}`,
    );
  }

  return token;
}

/**
 * Returns the Authorization header object for a Bearer token.
 */
export function getAuthHeaders(token: string): { Authorization: string } {
  return { Authorization: `Bearer ${token}` };
}

/**
 * Fetches the authenticated user's own ID from /auth/me.
 * Uses an existing APIRequestContext so the caller controls lifecycle.
 */
export async function getMyUserId(
  ctx: APIRequestContext,
  token: string,
): Promise<string> {
  const res = await ctx.get(`${API_BASE}/auth/me`, {
    headers: getAuthHeaders(token),
  });
  const body = await res.json();
  const id: string | undefined =
    body.data?.id ?? body.data?.user?.id ?? body.user?.id ?? body.id;
  if (!id) {
    throw new Error(
      `[auth-helper] /auth/me did not return a user ID. Response: ${JSON.stringify(body)}`,
    );
  }
  return id;
}

/**
 * Asserts that an API path is absolute (starts with the full API base URL)
 * or starts with /api/v1. Throws if a bare leading-slash path is passed,
 * which silently drops the /api/v1 segment when used with
 * newContext({ baseURL: API_BASE }).
 *
 * Usage:
 *   assertApiPath(`${API_BASE}/students`) // passes — absolute URL
 *   assertApiPath('/api/v1/students')     // passes — explicit /api/v1 prefix
 *   assertApiPath('/students')            // throws — missing /api/v1 segment
 */
export function assertApiPath(path: string): void {
  if (
    !path.startsWith('http://') &&
    !path.startsWith('https://') &&
    !path.startsWith('/api/v1')
  ) {
    throw new Error(
      `[auth-helper] assertApiPath: "${path}" does not start with an absolute URL ` +
        `or /api/v1. Use absolute \${API_BASE}/... URLs to avoid /api/v1 segment ` +
        `loss when used with a baseURL APIRequestContext.`,
    );
  }
}
