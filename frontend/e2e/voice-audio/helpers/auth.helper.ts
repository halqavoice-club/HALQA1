/**
 * auth.helper.ts — Phase 6 / N-04
 *
 * Login and token injection for the two audio E2E accounts.
 * Uses API request context (no browser clicks) for credential injection per M-3.
 *
 * The access token is memory-only in HALQA (FE-001), so we inject it via
 * addInitScript + storageState rather than trying to read it from localStorage.
 */

import { type APIRequestContext, type BrowserContext, request as playwrightRequest } from '@playwright/test';

const API_BASE = process.env.API_BASE_URL || 'http://localhost:5000/api/v1';
const BASE_URL  = process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:3000';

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
 * Login via the HALQA API request context (no page clicks — M-3 compliance).
 * Returns the access token and verified userId.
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
 * Inject a bearer token into a Playwright BrowserContext via addInitScript.
 * Sets the token into the HALQA auth store's in-memory location via
 * window.__halqa_e2e_inject_token which providers.tsx can consume, or
 * directly via the Zustand store setter if accessible.
 */
export async function injectTokenIntoContext(
  context: BrowserContext,
  accessToken: string
): Promise<void> {
  await context.addInitScript((token) => {
    // Store the token in a module-level variable that the auth store picks up
    // on first access. This matches the FE-001 in-memory-only pattern.
    // The auth store's setToken() will be called by providers on hydration.
    (window as any).__halqa_e2e_access_token = token;
    // Patch localStorage so the auth store rehydrates with isAuthenticated=true
    // while the token itself stays in memory.
    try {
      const existing = JSON.parse(localStorage.getItem('halqa-auth') || '{}');
      if (!existing.state) existing.state = {};
      existing.state.isAuthenticated = true;
      localStorage.setItem('halqa-auth', JSON.stringify(existing));
    } catch {}
  }, accessToken);
}
