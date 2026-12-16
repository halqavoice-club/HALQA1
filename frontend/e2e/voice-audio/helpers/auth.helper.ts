/**
 * auth.helper.ts — Phase 6 / N-04
 *
 * Login and token injection for the two audio E2E accounts.
 *
 * loginViaApi: API-only context login (returns token for server-side API calls).
 * loginViaBrowser: Real browser login via the /login form. Establishes the
 *   httpOnly refresh cookie in the persistent context so that when the voice
 *   room page loads, the api.ts 401→refresh interceptor can obtain a fresh
 *   access token and populate the in-memory auth store. This replaces the
 *   addInitScript/injectTokenIntoContext approach which only set
 *   isAuthenticated=true in localStorage but left the memory token null,
 *   causing fetchMe() to fail and the join button to never render.
 *
 * BLOCKER-1 fix: loginViaBrowser navigates a temporary page within the same
 *   persistent context to /login, submits real credentials, and waits for
 *   the redirect. The resulting httpOnly refresh cookie is shared across all
 *   pages in the persistent context. When the voice room page loads, the
 *   api.ts 401→refresh interceptor exchanges the cookie for a fresh access
 *   token, populating _accessTokenMemory so the join button renders.
 */

import { type APIRequestContext, type BrowserContext, type Page, request as playwrightRequest } from '@playwright/test';

const API_BASE = process.env.API_BASE_URL
  ?? (() => { throw new Error('[auth.helper] API_BASE_URL is required — set it in the Playwright env'); })();
const BASE_URL  = process.env.PLAYWRIGHT_BASE_URL
  ?? (() => { throw new Error('[auth.helper] PLAYWRIGHT_BASE_URL is required — set it in the Playwright env'); })();

export interface AudioE2EAccount {
  email:    string;
  password: string;
  userId:   string;
}

export function getHostAccount(): AudioE2EAccount {
  const email    = process.env.AUDIO_E2E_HOST_EMAIL;
  const password = process.env.AUDIO_E2E_HOST_PASSWORD;
  const userId   = process.env.AUDIO_E2E_HOST_USER_ID || '';
  if (!email || !password) {
    throw new Error('[auth.helper] AUDIO_E2E_HOST_EMAIL and AUDIO_E2E_HOST_PASSWORD are required');
  }
  return { email, password, userId };
}

export function getParticipantAccount(): AudioE2EAccount {
  const email    = process.env.AUDIO_E2E_PARTICIPANT_EMAIL;
  const password = process.env.AUDIO_E2E_PARTICIPANT_PASSWORD;
  const userId   = process.env.AUDIO_E2E_PARTICIPANT_USER_ID || '';
  if (!email || !password) {
    throw new Error('[auth.helper] AUDIO_E2E_PARTICIPANT_EMAIL and AUDIO_E2E_PARTICIPANT_PASSWORD are required');
  }
  return { email, password, userId };
}

export interface LoginResult {
  accessToken: string;
  userId:      string;
}

/**
 * Login via the HALQA API request context (no page clicks).
 * Returns the access token and verified userId for use in API-only helpers.
 */
export async function loginViaApi(
  ctx: APIRequestContext,
  account: AudioE2EAccount
): Promise<LoginResult> {
  const res = await ctx.post(`${API_BASE}/auth/login`, {
    data: { email: account.email, password: account.password },
  });

  if (res.status() !== 200) {
    const body = await res.text();
    throw new Error(`[auth.helper] Login failed for "${account.email}": HTTP ${res.status()} — ${body}`);
  }

  const body = await res.json();
  if (body.data?.requiresTOTP) {
    throw new Error(`[auth.helper] "${account.email}" has 2FA enabled — use a test account without 2FA.`);
  }

  const accessToken: string | undefined = body.data?.accessToken;
  if (!accessToken) {
    throw new Error(`[auth.helper] Login response missing data.accessToken: ${JSON.stringify(body)}`);
  }

  // Verify/resolve userId
  const meRes = await ctx.get(`${API_BASE}/auth/me`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const meBody = await meRes.json();
  const resolvedId: string =
    meBody.data?.id ?? meBody.data?.user?.id ?? meBody.user?.id ?? meBody.id ?? account.userId;

  if (!resolvedId) {
    throw new Error(`[auth.helper] Could not resolve userId for "${account.email}": ${JSON.stringify(meBody)}`);
  }

  return { accessToken, userId: resolvedId };
}

/**
 * Perform a real browser login via the /login page within the given persistent
 * context. This establishes the httpOnly refresh cookie in the browser's cookie
 * jar so that subsequent page loads can silently re-authenticate via the
 * api.ts 401→refresh interceptor.
 *
 * A temporary page is opened inside the existing persistent context, navigated
 * to /login, the credentials are filled and submitted, and the page is closed
 * after the redirect completes. The main test page (voice room) is unaffected.
 *
 * Call this once per browser handle before navigating to the voice room page.
 */
export async function loginViaBrowser(
  context: BrowserContext,
  account: AudioE2EAccount
): Promise<void> {
  const loginPage: Page = await context.newPage();
  try {
    // Use 'load' (not 'domcontentloaded') so the React bundle has executed
    // and react-hook-form's onSubmit handler is wired to the form before we
    // interact. 'domcontentloaded' fires before JS runs, leaving the form in
    // native-HTML fallback mode (GET redirect loop).
    await loginPage.goto(`${BASE_URL}/login`, { waitUntil: 'load', timeout: 30000 });

    // Wait for the submit button to be enabled — confirms React hydration and
    // react-hook-form registration are complete (disabled={isLoading||googleLoading}).
    const submitBtn = loginPage.locator('button[type="submit"]');
    await submitBtn.waitFor({ state: 'visible', timeout: 15000 });
    await loginPage.waitForFunction(
      () => {
        const btn = document.querySelector('button[type="submit"]');
        return btn && !(btn as HTMLButtonElement).disabled;
      },
      { timeout: 15000 }
    );

    // Fill credentials using locator API (more reliable than fill on id selector)
    await loginPage.locator('#email').fill(account.email);
    await loginPage.locator('#password').fill(account.password);

    // Brief pause — ensures react-hook-form's onChange validators have run
    // and the submit button is not transiently disabled after fill events.
    await loginPage.waitForTimeout(300);

    // Click submit and wait for navigation away from /login
    await Promise.all([
      loginPage.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 30000 }),
      submitBtn.click(),
    ]);
  } finally {
    // Close the temporary login page; the httpOnly refresh cookie persists
    // in the context's cookie jar and will be sent on all subsequent requests.
    await loginPage.close().catch(() => {});
  }
}

/**
 * @deprecated Use loginViaBrowser instead. This function sets isAuthenticated=true
 * in localStorage but does not establish the httpOnly refresh cookie, so the
 * api.ts interceptor cannot obtain a memory token and the join button never
 * renders. Kept for reference only; callers have been migrated to loginViaBrowser.
 */
export async function injectTokenIntoContext(
  context: BrowserContext,
  _accessToken: string
): Promise<void> {
  // No-op: replaced by loginViaBrowser which establishes a real httpOnly
  // refresh cookie so the 401→refresh interceptor can hydrate _accessTokenMemory.
  void context;
}

/**
 * waitForAuthReady — Phase 6 R5 / AUTH-1
 *
 * Confirms the browser's authentication store is hydrated before the test
 * navigates to a voice room. Navigates to /feed, waits for the authenticated
 * dashboard shell to render, then waits for networkidle so in-flight API
 * calls (which trigger 401→refresh and populate _accessTokenMemory) complete.
 *
 * Selector: data-testid="dashboard-shell" in (dashboard)/layout.tsx:103.
 * This element only renders when the authenticated layout wrapper mounts.
 *
 * Does NOT expose token values. Does NOT inject tokens into localStorage.
 * Does NOT substitute API-context authentication for browser authentication.
 */
export async function waitForAuthReady(
  page: Page,
  timeoutMs = 45000
): Promise<void> {
  await page.goto(`${BASE_URL}/feed`, { waitUntil: 'load', timeout: 30000 });
  await page.locator('[data-testid="dashboard-shell"]').waitFor({
    state: 'visible',
    timeout: timeoutMs,
  });
  // Allow in-flight API calls to settle, ensuring _accessTokenMemory is populated.
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
}
