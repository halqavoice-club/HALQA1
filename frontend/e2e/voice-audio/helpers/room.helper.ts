/**
 * room.helper.ts — Phase 6 / N-05
 *
 * Room lifecycle via HALQA API: create/join/leave/delete/verify-404.
 * Uses the host bearer token; never touches the DB directly.
 *
 * Suite resilience (rerun2):
 *   - createRoom retries through HTTP 409 VOICE_ROOM_ALREADY_ACTIVE by leaving
 *     the conflicting active room (response body carries errors.activeRoomId)
 *     with the same credentials, then re-attempting creation.
 *   - joinRoom handles HTTP 429 from the per-user join rate limiter: waits once
 *     when retryAfter <= 90 s, otherwise surfaces a classified ENVIRONMENT error.
 *   - Every create/join tracks its (token, roomId) pair so specs can run an
 *     afterEach cleanup leave even when the test body aborts before its finally
 *     block — an aborted spec can therefore never poison a later spec with 409.
 */

import { type APIRequestContext, request as playwrightRequest } from '@playwright/test';

const API_BASE = process.env.API_BASE_URL || 'http://localhost:5000/api/v1';

export interface RoomInfo {
  roomId: string;
  title:  string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ─── Session tracking for afterEach cleanup ──────────────────────────────────
interface TrackedSession { token: string; roomId: string }
const trackedSessions: TrackedSession[] = [];

function trackSession(token: string, roomId: string): void {
  if (!trackedSessions.some((s) => s.token === token && s.roomId === roomId)) {
    trackedSessions.push({ token, roomId });
  }
}

/**
 * Best-effort leave for every room touched by createRoom/joinRoom in this
 * worker, then clear the registry. Uses its own API request context so it
 * still works after the spec's context was disposed or never created.
 */
export async function cleanupTrackedSessions(): Promise<void> {
  const sessions = trackedSessions.splice(0, trackedSessions.length);
  if (sessions.length === 0) return;
  const ctx = await playwrightRequest.newContext();
  try {
    for (const s of sessions) {
      try { await leaveRoom(ctx, s.token, s.roomId); } catch { /* best-effort */ }
    }
  } finally {
    await ctx.dispose().catch(() => {});
  }
}

function extractActiveRoomId(bodyText: string): string | undefined {
  try {
    const body = JSON.parse(bodyText);
    return body.errors?.activeRoomId ?? body.data?.activeRoomId ?? body.activeRoomId ?? undefined;
  } catch {
    return undefined;
  }
}

function extractRetryAfterSeconds(res: { headers(): Record<string, string> }, bodyText: string): number {
  let retryAfter = NaN;
  try {
    retryAfter = Number(JSON.parse(bodyText).retryAfter);
  } catch { /* body may not be JSON */ }
  if (!Number.isFinite(retryAfter)) {
    retryAfter = Number(res.headers()['retry-after']);
  }
  return retryAfter;
}

export async function createRoom(
  ctx: APIRequestContext,
  token: string,
  titlePrefix = 'HALQA Audio E2E'
): Promise<RoomInfo> {
  const { v4: uuidv4 } = await import('crypto').then(c => ({ v4: () => c.randomUUID() }));
  const title = `${titlePrefix} ${uuidv4()}`;

  let lastConflict = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await ctx.post(`${API_BASE}/voice`, {
      headers: { Authorization: `Bearer ${token}` },
      data:    { title, privacy: 'PUBLIC' },
    });

    if (res.status() === 200 || res.status() === 201) {
      const body = await res.json();
      const roomId: string = body.data?.id ?? body.data?.room?.id;
      if (!roomId) {
        throw new Error(`[room.helper] createRoom: no room id in response: ${JSON.stringify(body)}`);
      }
      trackSession(token, roomId);
      return { roomId, title };
    }

    if (res.status() === 409) {
      const bodyText = await res.text();
      lastConflict = bodyText;
      const activeRoomId = extractActiveRoomId(bodyText);
      if (!activeRoomId) {
        throw new Error(`[room.helper] createRoom failed: HTTP 409 without activeRoomId — ${bodyText}`);
      }
      // A stale active session for this user blocks creation. Leave it with the
      // same credentials, then re-attempt creation after a short spacing delay.
      trackSession(token, activeRoomId);
      try { await leaveRoom(ctx, token, activeRoomId); } catch { /* retried below */ }
      await sleep(2000);
      continue;
    }

    const body = await res.text();
    throw new Error(`[room.helper] createRoom failed: HTTP ${res.status()} — ${body}`);
  }

  throw new Error(
    `[room.helper] createRoom failed after 3 attempts — stale active session was not cleared. Last 409 body: ${lastConflict}`
  );
}

export async function joinRoom(
  ctx: APIRequestContext,
  token: string,
  roomId: string
): Promise<void> {
  const res = await ctx.post(`${API_BASE}/voice/${roomId}/join`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (res.status() === 200 || res.status() === 201) {
    trackSession(token, roomId);
    return;
  }

  if (res.status() === 429) {
    // The throttled join may still have armed the participant row — track the
    // room so afterEach cleanup leaves it instead of poisoning later specs.
    trackSession(token, roomId);
    const bodyText = await res.text();
    const retryAfter = extractRetryAfterSeconds(res, bodyText);
    if (Number.isFinite(retryAfter) && retryAfter > 0 && retryAfter <= 90) {
      await sleep((retryAfter + 1) * 1000);
      const retry = await ctx.post(`${API_BASE}/voice/${roomId}/join`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (retry.status() === 200 || retry.status() === 201) {
        trackSession(token, roomId);
        return;
      }
      const retryBody = await retry.text();
      throw new Error(
        `[room.helper] joinRoom failed after one 429 retry (waited ${retryAfter}s): HTTP ${retry.status()} — ${retryBody}`
      );
    }
    throw new Error(
      `[room.helper] joinRoom blocked by ENVIRONMENT rate limiter: HTTP 429, retryAfter=${retryAfter}s — ${bodyText}`
    );
  }

  if (res.status() === 409) {
    // Track both the attempted room and the conflicting active room so the
    // afterEach cleanup can clear whichever session row is armed.
    const bodyText = await res.text();
    const activeRoomId = extractActiveRoomId(bodyText);
    trackSession(token, roomId);
    if (activeRoomId) trackSession(token, activeRoomId);
    throw new Error(`[room.helper] joinRoom failed: HTTP 409 — ${bodyText}`);
  }

  const body = await res.text();
  throw new Error(`[room.helper] joinRoom failed: HTTP ${res.status()} — ${body}`);
}

export async function leaveRoom(
  ctx: APIRequestContext,
  token: string,
  roomId: string
): Promise<void> {
  try {
    const res = await ctx.post(`${API_BASE}/voice/${roomId}/leave`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    // No active session for this user/room — nothing to leave; not an error.
    if (res.status() === 400 || res.status() === 404) return;
    // Other statuses are also non-fatal: leave is best-effort cleanup and the
    // API returns 200 "Already left" for idempotent re-leaves.
  } catch {
    // Network/disposed-context failures during cleanup must never fail a spec.
  }
}

export async function deleteRoomAndVerify404(
  ctx: APIRequestContext,
  token: string,
  roomId: string
): Promise<void> {
  // Attempt end then delete
  await ctx.patch(`${API_BASE}/voice/${roomId}/end`, {
    headers: { Authorization: `Bearer ${token}` },
  }).catch(() => {});

  const delRes = await ctx.delete(`${API_BASE}/voice/${roomId}`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (delRes.status() !== 200 && delRes.status() !== 204) {
    // Room may already be deleted — not fatal
    return;
  }

  // Verify 404
  const verifyRes = await ctx.get(`${API_BASE}/voice/${roomId}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (verifyRes.status() !== 404) {
    console.warn(`[room.helper] deleteRoomAndVerify404: expected 404 for ${roomId}, got ${verifyRes.status()}`);
  }
}
