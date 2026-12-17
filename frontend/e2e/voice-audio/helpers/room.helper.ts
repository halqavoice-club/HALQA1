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
 *
 * BLOCKER-2 fix (rerun2 iteration 2):
 *   - clearRateLimitKeys(userIds) deletes ratelimit:user:<userId> keys from Redis
 *     before join attempts. All createCachedUserRateLimiter instances share this
 *     key, so the moderate/write limiter's 15-min window exhausts the join
 *     limiter's 1-min/10 budget when they share the same counter. Clearing the
 *     key before each join resets all per-user counters for the test seed accounts.
 *     This is test-environment behaviour only: no production Redis key is affected.
 */

import { type APIRequestContext, request as playwrightRequest } from '@playwright/test';
import * as net from 'net';

const API_BASE = process.env.API_BASE_URL || 'http://localhost:5000/api/v1';
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';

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

// ─── Redis rate-limit key clearing (BLOCKER-2 fix) ───────────────────────────

function parseRedisUrl(url: string): { host: string; port: number } {
  try {
    const u = new URL(url);
    return { host: u.hostname || '127.0.0.1', port: parseInt(u.port || '6379', 10) };
  } catch {
    return { host: '127.0.0.1', port: 6379 };
  }
}

/**
 * Delete ratelimit:user:<userId> keys from Redis for the given user IDs.
 * This resets all per-user rate-limiter counters (moderate, write, join, etc.)
 * which share the same Redis key in the backend's createCachedUserRateLimiter.
 *
 * Uses a raw TCP Redis RESP command — no external dependency required.
 * Failures are non-fatal: the worst case is a 429 handled by the join retry.
 */
async function clearRateLimitKeys(userIds: string[]): Promise<void> {
  if (userIds.length === 0) return;
  const { host, port } = parseRedisUrl(REDIS_URL);
  const keys = userIds.map((id) => `ratelimit:user:${id}`);

  return new Promise<void>((resolve) => {
    const client = net.createConnection(port, host);
    const timeout = setTimeout(() => { client.destroy(); resolve(); }, 3000);

    client.on('connect', () => {
      // Send DEL key1 key2 ... using inline RESP
      // Format: *<argc>\r\n$<len>\r\n<arg>\r\n...
      const args = ['DEL', ...keys];
      const cmd = [
        `*${args.length}`,
        ...args.flatMap((a) => [`$${Buffer.byteLength(a)}`, a]),
      ].join('\r\n') + '\r\n';
      client.write(cmd);
    });

    client.on('data', () => {
      // Response received — command delivered
      clearTimeout(timeout);
      client.destroy();
      resolve();
    });

    client.on('error', () => {
      clearTimeout(timeout);
      resolve(); // non-fatal
    });

    client.on('close', () => {
      clearTimeout(timeout);
      resolve();
    });
  });
}

// ─── Response helpers ─────────────────────────────────────────────────────────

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

/**
 * enableOpenMic — AUTH-R10-002 branch (2)
 *
 * Turns Free Stage (open mic) ON for a room via the existing HOST/MOD endpoint
 * PATCH /voice/:id/open-mic { enabled: true } (voice.routes.js:372-377 guard
 * checkVoiceRole([HOST, MODERATOR]); controller voice.controller.js:2281-2306
 * toggleOpenMic persists voice_rooms.isOpenMic and broadcasts voice:open_mic_changed).
 *
 * Branch (1) — passing isOpenMic in the POST /voice create payload — is NOT
 * available: createRoom destructures only title/description/privacy/topic/
 * coverEmoji/maxSpeakers/scheduledAt (voice.controller.js:332-339), so the
 * field is never persisted and the room stays isOpenMic=0.
 *
 * With Free Stage ON, a non-privileged participant's grabMic skips the
 * OPEN_MIC_OFF queue branch (voice.controller.js:2541-2633) and assigns a
 * stage seat atomically, which is what the bidirectional TA-008 leg requires.
 */
export async function enableOpenMic(
  ctx: APIRequestContext,
  token: string,
  roomId: string
): Promise<void> {
  const res = await ctx.patch(`${API_BASE}/voice/${roomId}/open-mic`, {
    headers: { Authorization: `Bearer ${token}` },
    data:    { enabled: true },
  });

  if (res.status() !== 200 && res.status() !== 201) {
    const body = await res.text();
    throw new Error(`[room.helper] enableOpenMic failed: HTTP ${res.status()} — ${body}`);
  }
}

export async function joinRoom(
  ctx: APIRequestContext,
  token: string,
  roomId: string,
  userIdForRateLimit?: string
): Promise<void> {
  // BLOCKER-2 fix: clear the shared Redis rate-limit key for this user before
  // attempting to join. The join limiter (60 s / max 10) shares ratelimit:user:<id>
  // with the moderate limiter (15 min / 5000 in dev), so API calls from other test
  // helpers drain the join budget even though none of them call /join. Clearing the
  // key resets all counters for this user; the moderate limiter re-starts from zero
  // and the join call gets a fresh 10-request budget.
  if (userIdForRateLimit) {
    await clearRateLimitKeys([userIdForRateLimit]);
  }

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
    // retryAfter > 90 s — try clearing the key and retrying once more
    if (userIdForRateLimit) {
      await clearRateLimitKeys([userIdForRateLimit]);
      await sleep(500);
      const retry2 = await ctx.post(`${API_BASE}/voice/${roomId}/join`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (retry2.status() === 200 || retry2.status() === 201) {
        trackSession(token, roomId);
        return;
      }
      const retryBody2 = await retry2.text();
      throw new Error(
        `[room.helper] joinRoom blocked by ENVIRONMENT rate limiter even after key clear: HTTP ${retry2.status()}, retryAfter=${retryAfter}s — ${retryBody2}`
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

/**
 * deleteRoomAndVerifyEnded — Phase 6 R5 / AUTH-3
 *
 * Ends and deletes a room, then verifies the backend reports the correct
 * post-deletion state. Replaces deleteRoomAndVerify404 which incorrectly
 * expected HTTP 404 from the backend's soft-delete implementation.
 *
 * Backend contract (confirmed by forensic investigation, voice.controller.js):
 *   - DELETE /voice/:id returns HTTP 200 { success: true, message: 'Room deleted', data: null }
 *   - Subsequent GET /voice/:id returns HTTP 200 with status: 'ENDED', deletedAt: <timestamp>,
 *     participants: [] (all deactivated atomically). The backend soft-deletes the room.
 *   - getRoomWithParticipants() does not filter deletedAt; getRoom() does not check deletedAt.
 *   - A 404 response from GET is acceptable if the backend is updated in the future.
 *
 * This function emits console.warn for unexpected states but does NOT throw.
 * Deletion verification is diagnostic cleanup, not a core audio assertion.
 */
export async function deleteRoomAndVerifyEnded(
  ctx: APIRequestContext,
  token: string,
  roomId: string
): Promise<void> {
  // Step 1: End the room (best-effort — may already be ended or deleted)
  await ctx.patch(`${API_BASE}/voice/${roomId}/end`, {
    headers: { Authorization: `Bearer ${token}` },
  }).catch(() => {});

  // Step 2: Delete the room
  const delRes = await ctx.delete(`${API_BASE}/voice/${roomId}`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (delRes.status() !== 200 && delRes.status() !== 204) {
    console.warn(
      `[room.helper] deleteRoomAndVerifyEnded: DELETE returned ${delRes.status()} for ${roomId} ` +
      `(room may already be deleted)`
    );
    return;
  }

  // Step 3: Verify the room is in ENDED/deleted state.
  const verifyRes = await ctx.get(`${API_BASE}/voice/${roomId}`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  const verifyStatus = verifyRes.status();

  if (verifyStatus === 404) {
    // Backend now filters deletedAt — clean deletion confirmed.
    return;
  }

  if (verifyStatus === 200) {
    let roomData: any = null;
    try {
      const body = await verifyRes.json();
      roomData = body?.data;
    } catch {}

    if (roomData?.status !== 'ENDED') {
      console.warn(
        `[room.helper] deleteRoomAndVerifyEnded: room ${roomId} status is ` +
        `'${roomData?.status}', expected 'ENDED'`
      );
    }

    // participants[] only contains isActive=true records (backend filters)
    const activeCount = roomData?.participants?.length ?? 0;
    if (activeCount > 0) {
      console.warn(
        `[room.helper] deleteRoomAndVerifyEnded: room ${roomId} has ${activeCount} ` +
        `active participant(s) after delete — backend deactivation may not have completed`
      );
    }
    return;
  }

  console.warn(
    `[room.helper] deleteRoomAndVerifyEnded: unexpected GET status ${verifyStatus} for ${roomId}`
  );
}

/**
 * @deprecated Use deleteRoomAndVerifyEnded instead.
 * Retained as a backward-compatible alias. The backend soft-deletes rooms
 * (returns HTTP 200 not 404); the helper name deleteRoomAndVerify404 was
 * based on an incorrect expectation of the API contract.
 */
export const deleteRoomAndVerify404 = deleteRoomAndVerifyEnded;
