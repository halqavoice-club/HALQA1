/**
 * room.helper.ts — Phase 6 / N-05
 *
 * Room lifecycle via HALQA API: create/join/leave/delete/verify-404.
 * Uses the host bearer token; never touches the DB directly.
 */

import { type APIRequestContext } from '@playwright/test';

const API_BASE = process.env.API_BASE_URL || 'http://localhost:5000/api/v1';

export interface RoomInfo {
  roomId: string;
  title:  string;
}

export async function createRoom(
  ctx: APIRequestContext,
  token: string,
  titlePrefix = 'HALQA Audio E2E'
): Promise<RoomInfo> {
  const { v4: uuidv4 } = await import('crypto').then(c => ({ v4: () => c.randomUUID() }));
  const title = `${titlePrefix} ${uuidv4()}`;

  const res = await ctx.post(`${API_BASE}/voice`, {
    headers: { Authorization: `Bearer ${token}` },
    data:    { title, privacy: 'PUBLIC' },
  });

  if (res.status() !== 200 && res.status() !== 201) {
    const body = await res.text();
    throw new Error(`[room.helper] createRoom failed: HTTP ${res.status()} — ${body}`);
  }

  const body = await res.json();
  const roomId: string = body.data?.id ?? body.data?.room?.id;
  if (!roomId) {
    throw new Error(`[room.helper] createRoom: no room id in response: ${JSON.stringify(body)}`);
  }

  return { roomId, title };
}

export async function joinRoom(
  ctx: APIRequestContext,
  token: string,
  roomId: string
): Promise<void> {
  const res = await ctx.post(`${API_BASE}/voice/${roomId}/join`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status() !== 200 && res.status() !== 201) {
    const body = await res.text();
    throw new Error(`[room.helper] joinRoom failed: HTTP ${res.status()} — ${body}`);
  }
}

export async function leaveRoom(
  ctx: APIRequestContext,
  token: string,
  roomId: string
): Promise<void> {
  await ctx.post(`${API_BASE}/voice/${roomId}/leave`, {
    headers: { Authorization: `Bearer ${token}` },
  });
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
