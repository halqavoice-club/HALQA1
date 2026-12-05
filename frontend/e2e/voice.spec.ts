import { test, expect } from './fixtures/consent-setup';
import { request as apiRequest } from '@playwright/test';
import {
  getApiToken,
  API_BASE,
  TEST_USER_1_EMAIL,
  TEST_USER_1_PASSWORD,
  TEST_USER_2_EMAIL,
  TEST_USER_2_PASSWORD,
} from './helpers/auth-helper';

/**
 * Delete all voice rooms owned by a user (VC-LC-002 owner-deletion semantics).
 *
 * Lists the caller's rooms via GET /voice/my, then owner-DELETEs each one
 * (any status). Owner DELETE is the deliberate terminal owner action: it
 * soft-deletes the room, clears the one-active-room constraint, and leaves
 * no ENDED clutter behind. Individual failures are swallowed so one bad
 * room does not block the rest of the cleanup.
 *
 * This is called in beforeEach and finally blocks to prevent leftover rooms
 * from causing 409 VOICE_ROOM_ALREADY_ACTIVE on the next test run.
 */
async function deleteAllRoomsForUser(token: string): Promise<void> {
  const ctx = await apiRequest.newContext();
  try {
    // Fetch rooms where the caller is the owner (GET /voice/my)
    const listRes = await ctx.get(`${API_BASE}/voice/my`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!listRes.ok()) return;
    const body = await listRes.json();
    const rooms: any[] = body.data?.rooms ?? body.data ?? [];
    for (const room of rooms) {
      // DELETE /voice/:id — owner-only explicit deletion (any room status)
      await ctx.delete(`${API_BASE}/voice/${room.id}`, {
        headers: { Authorization: `Bearer ${token}` },
      }).catch(() => {});
    }
  } finally {
    await ctx.dispose();
  }
}

/**
 * E2E — Voice Club flows
 * Requirement: 20.6
 *
 * Test tagging strategy:
 *   - Tests with "Voice Club" in the title run ONLY in e2e-consent.yml
 *     (ci.yml uses --grep-invert "Voice Club" to exclude them)
 *   - CI-safe tests are tagged @v1 and do NOT contain "Voice Club" in the title
 *
 * Routes verified against backend/src/app.js + backend/src/routes/voice.routes.js:
 *   GET  /api/v1/voice         — list rooms
 *   POST /api/v1/voice         — create room  (body: { title, privacy? })
 *   POST /api/v1/voice/:id/join  — join room
 *   POST /api/v1/voice/:id/leave — leave room
 *   DELETE /api/v1/voice/:id   — delete room  (host only)
 *
 * Required env vars for CI-safe tests: none (beyond standard auth)
 * Required env vars for Voice Club tests: see e2e-consent.yml
 */

test.describe('Voice', () => {
  test.beforeEach(async ({ page }) => {
    // consent-setup fixture already logged in; wait for dashboard shell hydration
    await page.waitForSelector('[data-testid="dashboard-shell"], .sidebar, nav', { timeout: 20000 });

    // Pre-clean: delete any rooms left by prior runs for both voice test accounts.
    // Each test account owner-DELETEs its own rooms (VC-LC-002 owner-deletion
    // semantics). Without this, a leftover room fires a 409 on the very first
    // POST /voice of the next run before any test assertion executes.
    try {
      const tokenA = await getApiToken(TEST_USER_1_EMAIL, TEST_USER_1_PASSWORD);
      const tokenB = await getApiToken(TEST_USER_2_EMAIL, TEST_USER_2_PASSWORD);
      await Promise.all([
        deleteAllRoomsForUser(tokenA),
        deleteAllRoomsForUser(tokenB),
      ]);
    } catch {
      // Non-fatal: if cleanup fails the test itself will surface the conflict
    }
  });

  // ---------------------------------------------------------------------------
  // CI-SAFE tests — no LiveKit secrets required
  // ---------------------------------------------------------------------------

  test('@v1 lists available voice rooms', async ({ page }) => {
    // CI-SAFE: does not require LiveKit secrets — only tests page render and API data
    await page.goto('/voice-club');

    // Either a list of rooms, an empty state, or a "Start Room" prompt should appear
    const roomsOrEmpty = page.locator(
      '[data-testid="voice-room-card"], [data-testid="empty-state"], .vc-room-card, button:has-text("Start Room"), button:has-text("Start a Room"), [data-testid="voice-room-list"]'
    );
    await expect(roomsOrEmpty.first()).toBeVisible({ timeout: 35000 });
  });

  test('@v1 unauthenticated voice room entry is rejected', async ({ browser }) => {
    // CI-SAFE: does not require LiveKit secrets — tests auth guard only
    // Open a fresh context with no auth state
    const freshCtx = await browser.newContext();
    const freshPage = await freshCtx.newPage();

    await freshPage.goto('/voice-club');

    // Should redirect to /login — the route is protected
    await expect(freshPage).toHaveURL(/\/login/, { timeout: 10000 });

    await freshCtx.close();
  });

  // ---------------------------------------------------------------------------
  // One-active-room rule — API-level test, tagged @v1, no "Voice Club" in title
  // so it runs in ci.yml and does NOT require LiveKit credentials.
  //
  // Design (matches controller logic in voice.controller.js joinRoom()):
  //   1. Create room A via POST /api/v1/voice
  //   2. Join room A via POST /api/v1/voice/:id/join
  //   3. Create room B via POST /api/v1/voice
  //      → rejected 409 VOICE_ROOM_ALREADY_ACTIVE (createRoom enforces invariant too)
  //   4. Assert user remains in room A (GET /api/v1/voice/:id returns A's participant)
  //   5. Leave room A via POST /api/v1/voice/:id/leave
  //   6. Clean up: delete room A (host-only DELETE /api/v1/voice/:id)
  //
  // The backend enforces the one-room invariant inside a serializing DB transaction
  // (SELECT ... FOR UPDATE + READ COMMITTED) — no fabricated IDs used.
  // ---------------------------------------------------------------------------

  test('@v1 one-active-room rule — joining a second room while in the first is rejected', async ({ page }) => {
    // CI-SAFE: API-level only — does not require LiveKit secrets.
    // Backend returns 409 VOICE_ROOM_ALREADY_ACTIVE when user attempts to join
    // a second room while already an active participant in another room.
    //
    // Scenario (Task 5):
    //   User A creates room A → joins room A (reconnect, 200)
    //   User B creates room B
    //   User A attempts to JOIN room B while still in room A → 409
    //   Assert User A is still in room A, not in room B
    const tokenA = await getApiToken(TEST_USER_1_EMAIL, TEST_USER_1_PASSWORD);
    const tokenB = await getApiToken(TEST_USER_2_EMAIL, TEST_USER_2_PASSWORD);

    // --- Step 1: User A creates room A ---
    const createARes = await page.request.post(`${API_BASE}/voice`, {
      headers: { Authorization: `Bearer ${tokenA}` },
      data: { title: `E2E Room A ${Date.now()}`, privacy: 'PUBLIC' },
    });
    expect(
      createARes.status(),
      `Expected 201 creating room A, got ${createARes.status()}: ${await createARes.text()}`
    ).toBe(201);
    const roomA = (await createARes.json()).data;
    expect(roomA?.id).toBeTruthy();

    // --- Step 2: User B creates room B ---
    const createBRes = await page.request.post(`${API_BASE}/voice`, {
      headers: { Authorization: `Bearer ${tokenB}` },
      data: { title: `E2E Room B ${Date.now()}`, privacy: 'PUBLIC' },
    });
    expect(
      createBRes.status(),
      `Expected 201 creating room B, got ${createBRes.status()}: ${await createBRes.text()}`
    ).toBe(201);
    const roomB = (await createBRes.json()).data;
    expect(roomB?.id).toBeTruthy();

    try {
      // --- Step 3: User A joins room A (host reconnect — expected 200) ---
      // createRoom() inserts a HOST VoiceParticipant with isActive=true.
      // joinRoom() on the same room finds the existing participant and runs
      // the reconnect path → 200. 400 must NOT be accepted (would indicate
      // the room is in a bad state).
      const joinARes = await page.request.post(`${API_BASE}/voice/${roomA.id}/join`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      expect(
        [200, 201].includes(joinARes.status()),
        `Joining room A as host should be 200 (reconnect) or 201, got ${joinARes.status()}. ` +
        `A 400 means the room is in a bad state — investigate voice.controller.js joinRoom().`
      ).toBe(true);

      // --- Step 4: User A attempts to JOIN room B while still active in room A ---
      // The backend's one-room invariant fires: User A is already an active
      // participant in room A, so joining room B must return 409.
      const joinBRes = await page.request.post(`${API_BASE}/voice/${roomB.id}/join`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      expect(
        joinBRes.status(),
        `Expected 409 when User A tries to join room B while in room A, got ${joinBRes.status()}`
      ).toBe(409);

      const joinBBody = await joinBRes.json();
      expect(joinBBody.errors?.code).toBe('VOICE_ROOM_ALREADY_ACTIVE');
      const activeRoomId: string = joinBBody.errors?.activeRoomId;
      expect(activeRoomId).toBe(roomA.id);

      // --- Step 5: Verify User A is still an active participant in room A ---
      const roomARes = await page.request.get(`${API_BASE}/voice/${roomA.id}`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      expect(roomARes.status()).toBe(200);
      const roomAData = (await roomARes.json()).data;
      const participantsA: any[] = roomAData?.participants ?? [];
      const userAStillInA = participantsA.some((p: any) => p.isActive === true);
      expect(
        userAStillInA,
        'Expected at least one active participant in room A — User A must not have been auto-transferred'
      ).toBe(true);

      // --- Step 6: Verify User A is NOT a participant in room B ---
      const roomBRes = await page.request.get(`${API_BASE}/voice/${roomB.id}`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      });
      expect(roomBRes.status()).toBe(200);
      const roomBData = (await roomBRes.json()).data;
      const participantsB: any[] = roomBData?.participants ?? [];
      // Get User A's userId to check room B participant list
      const meRes = await page.request.get(`${API_BASE}/auth/me`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      const meBody = await meRes.json();
      const userAId: string | undefined = meBody.data?.id ?? meBody.data?.user?.id;
      if (userAId) {
        const userAInB = participantsB.some((p: any) => p.userId === userAId && p.isActive === true);
        expect(
          userAInB,
          'User A must NOT be an active participant in room B after the 409 rejection'
        ).toBe(false);
      }

    } finally {
      // --- Cleanup: each owner DELETEs the room they created (VC-LC-002 owner
      // deletion — terminal, clears the one-active-room constraint for the
      // next run). roomA is owned by TEST_USER_1, roomB by TEST_USER_2.
      // Fallback chain: if DELETE fails, owner PATCH /voice/:id/end, then
      // retry the DELETE.
      const deleteRoom = async (roomId: string, token: string) => {
        const delRes = await page.request.delete(`${API_BASE}/voice/${roomId}`, {
          headers: { Authorization: `Bearer ${token}` },
        }).catch(() => null);
        if (!delRes || !delRes.ok()) {
          await page.request.patch(`${API_BASE}/voice/${roomId}/end`, {
            headers: { Authorization: `Bearer ${token}` },
          }).catch(() => {});
          await page.request.delete(`${API_BASE}/voice/${roomId}`, {
            headers: { Authorization: `Bearer ${token}` },
          }).catch(() => {});
        }
      };
      await deleteRoom(roomA.id, tokenA);
      await deleteRoom(roomB.id, tokenB);
    }
  });

  // ---------------------------------------------------------------------------
  // Voice Club tests — require LiveKit secrets (excluded from ci.yml via
  // --grep-invert "Voice Club"; run only in e2e-consent.yml)
  // ---------------------------------------------------------------------------

  test('@v1 Voice Club lists available rooms', async ({ page }) => {
    // CI-SAFE: does not require LiveKit secrets — verifies room list renders via UI
    await page.goto('/voice-club');

    const roomsOrEmpty = page.locator(
      '[data-testid="voice-room-card"], [data-testid="empty-state"], .vc-room-card, button:has-text("Start Room"), button:has-text("Start a Room")'
    );
    await expect(roomsOrEmpty.first()).toBeVisible({ timeout: 35000 });
  });

  test('@v1 Voice Club joins room as audience', async ({ page }) => {
    // CI-SAFE: does not require LiveKit secrets — mocks WebRTC; tests only the
    // API-level join gate and UI transition, not actual audio connection
    await page.goto('/voice-club');

    // Intercept LiveKit token request to prevent real WebRTC setup
    await page.route('**/livekit/**', route => route.fulfill({ status: 200, body: '{}' }));
    // Mock uses correct /api/v1/voice/:id/join path (not the old /voice-rooms path)
    await page.route('**/api/v1/voice/*/join', route => route.fulfill({
      status: 200,
      body: JSON.stringify({ success: true, data: { token: 'mock_livekit_token', role: 'AUDIENCE' } }),
    }));

    const joinBtn = page.locator('button:has-text("Join"), button:has-text("Enter"), [data-testid="join-room-btn"]').first();
    const joinVisible = await joinBtn.isVisible({ timeout: 10000 }).catch(() => false);
    if (!joinVisible) {
      test.skip('No rooms available in CI — no live LiveKit server configured for this workflow. This test runs in e2e-consent.yml where a LiveKit server is available.');
      return;
    }

    await joinBtn.click();

    // Room entry UI or controls should appear — not necessarily audio
    const roomUi = page.locator(
      'button:has-text("Leave"), .vc-bar-btn, [data-testid="voice-room-controls"], [aria-label="Leave"], [data-testid="room-ui"]'
    );
    await expect(roomUi.first()).toBeVisible({ timeout: 15000 });
  });

  // ---------------------------------------------------------------------------
  // The existing voice room list / join / leave tests (renamed with Voice Club
  // tag so they run in e2e-consent.yml where a real LiveKit server is available)
  // ---------------------------------------------------------------------------

  test('voice room list loads and shows rooms or empty state (Voice Club)', async ({ page }) => {
    await page.goto('/voice-club');

    const roomsOrEmpty = page.locator(
      '[data-testid="voice-room-card"], [data-testid="empty-state"], .vc-room-card, button:has-text("Start Room"), button:has-text("Start a Room")'
    );
    await expect(roomsOrEmpty.first()).toBeVisible({ timeout: 35000 });
  });

  test('user can join and leave a voice room (Voice Club)', async ({ page }) => {
    await page.goto('/voice-club');

    const joinBtn = page.locator('button:has-text("Join"), button:has-text("Enter")').first();
    const joinVisible = await joinBtn.isVisible().catch(() => false);
    if (!joinVisible) {
      test.skip('No rooms available in CI — no live LiveKit server configured for this workflow. Tagged Voice Club; runs in e2e-consent.yml only where a real LiveKit server is available.');
      return;
    }

    await joinBtn.click();

    const roomUI = page.locator('button:has-text("Leave"), .vc-bar-btn, [aria-label="Leave class"]');
    await expect(roomUI.first()).toBeVisible({ timeout: 15000 });

    const leaveBtn = page.locator('button:has-text("Leave")').first();
    await leaveBtn.click();

    await expect(page).toHaveURL(/voice-club/, { timeout: 10000 });
  });
});
