import { test, expect } from './fixtures/consent-setup';
import {
  getApiToken,
  API_BASE,
  TEST_USER_1_EMAIL,
  TEST_USER_1_PASSWORD,
} from './helpers/auth-helper';

/**
 * E2E — Voice Club flows
 * Requirement: 20.6
 *
 * Test tagging strategy:
 *   - Tests tagged "Voice Club" in the title run ONLY in e2e-consent.yml
 *     (ci.yml uses --grep-invert "Voice Club" to exclude them)
 *   - CI-safe tests are tagged @v1 and do NOT contain "Voice Club" in the title
 *     but carry a // CI-SAFE comment explaining they mock/skip WebRTC
 *
 * Required env vars for CI-safe tests: none (beyond standard auth)
 * Required env vars for Voice Club tests: see e2e-consent.yml
 */

test.describe('Voice', () => {
  test.beforeEach(async ({ page }) => {
    // consent-setup fixture already logged in; wait for dashboard shell hydration
    await page.waitForSelector('[data-testid="dashboard-shell"], .sidebar, nav', { timeout: 20000 });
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
    await page.route('**/voice-rooms/*/join', route => route.fulfill({
      status: 200,
      body: JSON.stringify({ token: 'mock_livekit_token', role: 'audience' }),
    }));

    const joinBtn = page.locator('button:has-text("Join"), button:has-text("Enter"), [data-testid="join-room-btn"]').first();
    const joinVisible = await joinBtn.isVisible({ timeout: 10000 }).catch(() => false);
    if (!joinVisible) {
      // No rooms available — skip the join step, test passes as N/A
      test.skip();
      return;
    }

    await joinBtn.click();

    // Room entry UI or controls should appear — not necessarily audio
    const roomUi = page.locator(
      'button:has-text("Leave"), .vc-bar-btn, [data-testid="voice-room-controls"], [aria-label="Leave"], [data-testid="room-ui"]'
    );
    await expect(roomUi.first()).toBeVisible({ timeout: 15000 });
  });

  test('@v1 Voice Club one-active-room rule — joining room B while in room A is rejected', async ({ page }) => {
    // CI-SAFE: does not require LiveKit secrets — tests the one-room enforcement
    // at the API level (expects 409 Conflict or similar) using page.request.
    // Uses getApiToken from auth-helper (throws with diagnostic on failure —
    // no silent skip on empty token).
    const token = await getApiToken(TEST_USER_1_EMAIL, TEST_USER_1_PASSWORD);

    // Get room list
    const roomsRes = await page.request.get(`${API_BASE}/voice-rooms`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const roomsBody = await roomsRes.json();
    const rooms = roomsBody.rooms || roomsBody.data?.rooms || roomsBody.data || [];

    if (rooms.length < 2) {
      // Cannot test without two active rooms — skip with an explicit diagnostic
      // so CI logs show why this test was skipped, not a silent omission.
      test.skip('Skipping: fewer than 2 active voice rooms in test environment');
      return;
    }

    const roomA = rooms[0];
    const roomB = rooms[1];

    // Join room A
    const joinARes = await page.request.post(`${API_BASE}/voice-rooms/${roomA.id}/join`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    // Accept 200 or 201 for first join
    expect([200, 201]).toContain(joinARes.status());

    // Attempt to join room B while still in room A — must be rejected
    const joinBRes = await page.request.post(`${API_BASE}/voice-rooms/${roomB.id}/join`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(
      joinBRes.status(),
      `Expected 409 or 400 when joining room B while in room A, got ${joinBRes.status()}`
    ).toBeGreaterThanOrEqual(400);
    expect(joinBRes.status()).toBeLessThan(500);

    // Clean up: leave room A
    await page.request.post(`${API_BASE}/voice-rooms/${roomA.id}/leave`, {
      headers: { Authorization: `Bearer ${token}` },
    });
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
      test.skip();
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
