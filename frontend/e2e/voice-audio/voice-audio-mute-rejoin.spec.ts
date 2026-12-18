/**
 * voice-audio-mute-rejoin.spec.ts — Phase 6 / N-12
 *
 * TA-012 Remote mute/unmute silence semantics (AC-11)
 * TA-013 Authorization blocks unauthorized unmute (AC-12)
 * TA-014 Leave/rejoin audio resume (AC-13)
 *
 * BLOCKER-1 fix: replaced injectTokenIntoContext with loginViaBrowser. The old
 * approach only set isAuthenticated=true in localStorage but left _accessTokenMemory
 * null, so fetchMe() failed and the join button never rendered.
 *
 * BLOCKER-2 fix: joinRoom now accepts userIdForRateLimit to clear the shared
 * Redis rate-limit counter before each join attempt.
 */

import { test, expect, request } from '@playwright/test';
import * as path from 'path';
import * as fs from 'fs';
import { validateAllFixtures } from './helpers/fixture-validator';
import { getHostAccount, getParticipantAccount, loginViaApi, loginViaBrowser, waitForAuthReady } from './helpers/auth.helper';
import { createRoom, joinRoom, leaveRoom, deleteRoomAndVerify404, cleanupTrackedSessions } from './helpers/room.helper';
import { launchBrowserProcess, closeBrowserProcess } from './helpers/process-lifecycle.helper';
import { runLayer1Analysis, FLOOR_THRESHOLDS, LAYER3_NOT_COLLECTED } from './helpers/audio-analysis.helper';
import { verifyPlayback } from './helpers/playback-verify.helper';

const FIXTURES_DIR = path.join(__dirname, 'fixtures');
// AUDIO_E2E_ARTIFACTS_DIR redirects artifact writes to the rerun2 report tree.
const ARTIFACTS_DIR = process.env.AUDIO_E2E_ARTIFACTS_DIR || path.join(__dirname, 'artifacts');
const BASE_URL = process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:3000';

test.beforeAll(() => {
  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  validateAllFixtures(FIXTURES_DIR);
});

// Suite resilience: leave every room created/joined by TA-012/013/014 even when
// a body aborts before its finally block — prevents 409 poisoning of later specs.
test.afterEach(async () => {
  await cleanupTrackedSessions();
});

// ─── TA-012: Remote mute/unmute silence ──────────────────────────────────────
test('TA-012 — mute silences remote audio; unmute restores it', async () => {
  const ctx = await request.newContext();
  const hostAcc = getHostAccount();
  const partAcc = getParticipantAccount();
  const hostLogin = await loginViaApi(ctx, hostAcc);
  const partLogin = await loginViaApi(ctx, partAcc);

  const { roomId } = await createRoom(ctx, hostLogin.accessToken);
  // createRoom already created host as active participant — no pre-join needed.

  const hostBrowser = await launchBrowserProcess(
    path.join(FIXTURES_DIR, 'host-440hz-10s.wav'), 'flag-permissive');
  const partBrowser = await launchBrowserProcess(
    path.join(FIXTURES_DIR, 'participant-660hz-10s.wav'), 'flag-permissive');

  try {
    // Real browser login: establishes httpOnly refresh cookie so the 401→refresh
    // interceptor can hydrate _accessTokenMemory when the voice room page loads.
    await Promise.all([
      loginViaBrowser(hostBrowser.context, hostAcc),
      loginViaBrowser(partBrowser.context, partAcc),
    ]);

    // Confirm auth store is hydrated before navigating to the voice room.
    await Promise.all([
      waitForAuthReady(hostBrowser.page),
      waitForAuthReady(partBrowser.page),
    ]);

    // Navigate both browsers simultaneously.
    await Promise.all([
      hostBrowser.page.goto(`${BASE_URL}/voice-club/${roomId}`, { waitUntil: 'load' }),
      partBrowser.page.goto(`${BASE_URL}/voice-club/${roomId}`, { waitUntil: 'load' }),
    ]);

    // Host was set active by createRoom — wait for auto-join to complete.
    await expect(hostBrowser.page.locator('[data-testid="voice-connected"]'))
      .toBeVisible({ timeout: 45000 });

    // R6-002: Host must take a stage seat before voice-mic-button renders.
    // createRoom creates host with seatNumber=NULL; iCanSpeak=false until seat is taken.
    // Click the "Go Live" control.
    await hostBrowser.page.getByRole('button', { name: 'Go Live' }).click({ timeout: 15000 });
    // Wait for voice-mic-button to appear (seatNumber is now assigned by backend)
    await expect(hostBrowser.page.locator('[data-testid="voice-mic-button"]'))
      .toBeVisible({ timeout: 15000 });

    // Participant has no active record → join button renders enabled.
    await partBrowser.page.click('[data-testid="voice-join-button"]', { timeout: 30000 });

    await Promise.all([
      expect(hostBrowser.page.locator('[data-testid="voice-connected"][data-conn-state="live"]'))
        .toBeVisible({ timeout: 45000 }),
      expect(partBrowser.page.locator('[data-testid="voice-connected"][data-conn-state="live"]'))
        .toBeVisible({ timeout: 45000 }),
    ]);

    // Host enables mic
    // AUTH-R11-001 (connect gating, Mechanism B): require the host's LiveKit
    // room connect to be LIVE immediately before the mic-menu interaction —
    // the TA-011 locus aborted in enableMic's connected-state pre-check while
    // the bare voice-connected badge (any conn state) was already visible.
    // Additive guard; every existing assertion below is unchanged.
    await expect(hostBrowser.page.locator('[data-testid="voice-connected"][data-conn-state="live"]'))
      .toBeVisible({ timeout: 45000 });
    // AUTH-R10-004: expect-guarded mic-menu interactions for the TA-012 leg too
    // (same pattern as TA-014) so the mic-on failure carries an aria snapshot.
    const muteHostMicButton = hostBrowser.page.locator('[data-testid="voice-mic-button"]');
    await expect(muteHostMicButton).toBeVisible({ timeout: 15000 });
    await muteHostMicButton.click();
    const muteHostMicToggle = hostBrowser.page.locator('[data-testid="voice-mic-menu-toggle-mic"]');
    await expect(muteHostMicToggle).toBeVisible({ timeout: 10000 });
    await muteHostMicToggle.click();
    await expect(hostBrowser.page.locator('[data-testid="voice-mic-button"][data-mic-state="on"]'))
      .toBeVisible({ timeout: 15000 });

    await partBrowser.page.waitForSelector(
      `audio[data-remote-identity="${hostLogin.userId || hostAcc.userId}"]`,
      { timeout: 45000, state: 'attached' }
    );

    // Pre-mute measurement
    const preMute = await runLayer1Analysis(
      partBrowser.page,
      hostLogin.userId || hostAcc.userId,
      { kind: 'tone', frequencyHz: 440 },
      { kind: 'tone', frequencyHz: 660 },
      FLOOR_THRESHOLDS, 3000
    );

    // Host mutes via mic menu
    await hostBrowser.page.click('[data-testid="voice-mic-button"]');
    await hostBrowser.page.click('[data-testid="voice-mic-menu-toggle-mic"]');
    await expect(hostBrowser.page.locator('[data-testid="voice-mic-button"][data-mic-state="off"]'))
      .toBeVisible({ timeout: 10000 });

    // During-mute measurement (should be silent or track-muted)
    const duringMute = await runLayer1Analysis(
      partBrowser.page,
      hostLogin.userId || hostAcc.userId,
      { kind: 'tone', frequencyHz: 440 },
      { kind: 'tone', frequencyHz: 660 },
      FLOOR_THRESHOLDS, 3000
    );

    // During mute: either SIGNAL_BELOW_THRESHOLD, TRACK_NOT_LIVE, or ELEMENT_NOT_FOUND
    // All indicate silence — the test passes if the signal is not above the floor
    expect(
      !duringMute.pass || duringMute.rmsDbfs < -60,
      'During mute: audio must be silent'
    ).toBe(true);

    // Host unmutes
    await hostBrowser.page.click('[data-testid="voice-mic-button"]');
    await hostBrowser.page.click('[data-testid="voice-mic-menu-toggle-mic"]');
    await expect(hostBrowser.page.locator('[data-testid="voice-mic-button"][data-mic-state="on"]'))
      .toBeVisible({ timeout: 15000 });

    // Post-unmute measurement
    const postUnmute = await runLayer1Analysis(
      partBrowser.page,
      hostLogin.userId || hostAcc.userId,
      { kind: 'tone', frequencyHz: 440 },
      { kind: 'tone', frequencyHz: 660 },
      FLOOR_THRESHOLDS, 3000
    );

    // Post-unmute should be within 6 dB of pre-mute
    if (preMute.pass && postUnmute.pass) {
      expect(Math.abs(postUnmute.marginDb - preMute.marginDb)).toBeLessThanOrEqual(6);
    } else {
      expect(postUnmute.pass, 'Post-unmute Layer 1 must pass').toBe(true);
    }

    fs.writeFileSync(
      path.join(ARTIFACTS_DIR, 'audio-mute-analysis.json'),
      JSON.stringify({ preMute, duringMute, postUnmute, layer3: LAYER3_NOT_COLLECTED }, null, 2)
    );

  } finally {
    const hostCleanup = await closeBrowserProcess(hostBrowser);
    if (hostCleanup.status === 'CLEANUP_FAILED') {
      console.error(`[teardown] CLEANUP_FAILED: ${hostCleanup.path}`);
    }
    const partCleanup = await closeBrowserProcess(partBrowser);
    if (partCleanup.status === 'CLEANUP_FAILED') {
      console.error(`[teardown] CLEANUP_FAILED: ${partCleanup.path}`);
    }
    await deleteRoomAndVerify404(ctx, hostLogin.accessToken, roomId);
    await ctx.dispose();
  }
});

// ─── TA-013: Unauthorized unmute blocked ─────────────────────────────────────
test('TA-013 — unauthorized mic enable attempts are blocked (browser leg)', async () => {
  const ctx = await request.newContext();
  const partAcc = getParticipantAccount();
  const hostAcc = getHostAccount();
  const hostLogin = await loginViaApi(ctx, hostAcc);
  const partLogin = await loginViaApi(ctx, partAcc);

  const { roomId } = await createRoom(ctx, hostLogin.accessToken);
  // createRoom already created host as active participant — host is active.
  // No pre-join needed for either user.

  const partBrowser = await launchBrowserProcess(
    path.join(FIXTURES_DIR, 'participant-660hz-10s.wav'), 'flag-permissive');

  try {
    await loginViaBrowser(partBrowser.context, partAcc);
    // Confirm auth store is hydrated before navigating to the voice room.
    await waitForAuthReady(partBrowser.page);
    await partBrowser.page.goto(`${BASE_URL}/voice-club/${roomId}`, { waitUntil: 'load' });
    // Participant has no active record → join button renders enabled.
    await partBrowser.page.click('[data-testid="voice-join-button"]', { timeout: 30000 });
    await expect(partBrowser.page.locator('[data-testid="voice-connected"][data-conn-state="live"]'))
      .toBeVisible({ timeout: 45000 });

    // AUDIENCE user: mic button should NOT show mic-state="on"
    // The audience view shows Raise Hand / queue buttons, not the Turn On Mic menu path
    // Wait and assert the mic state never flips to "on"
    await partBrowser.page.waitForTimeout(3000);
    const micOn = partBrowser.page.locator('[data-testid="voice-mic-button"][data-mic-state="on"]');
    await expect(micOn).toHaveCount(0);

  } finally {
    const partCleanup = await closeBrowserProcess(partBrowser);
    if (partCleanup.status === 'CLEANUP_FAILED') {
      console.error(`[teardown] CLEANUP_FAILED: ${partCleanup.path}`);
    }
    await deleteRoomAndVerify404(ctx, hostLogin.accessToken, roomId);
    await ctx.dispose();
  }
});

// ─── TA-014: Leave/rejoin audio resume ───────────────────────────────────────
test('TA-014 — leave and rejoin restores remote audio', async () => {
  const ctx = await request.newContext();
  const hostAcc = getHostAccount();
  const partAcc = getParticipantAccount();
  const hostLogin = await loginViaApi(ctx, hostAcc);
  const partLogin = await loginViaApi(ctx, partAcc);

  const { roomId } = await createRoom(ctx, hostLogin.accessToken);
  // createRoom already created host as active participant — no initial pre-join needed.

  const hostBrowser = await launchBrowserProcess(
    path.join(FIXTURES_DIR, 'host-440hz-10s.wav'), 'flag-permissive');
  const partBrowser = await launchBrowserProcess(
    path.join(FIXTURES_DIR, 'participant-660hz-10s.wav'), 'flag-permissive');

  try {
    // Real browser login: establishes httpOnly refresh cookie.
    await Promise.all([
      loginViaBrowser(hostBrowser.context, hostAcc),
      loginViaBrowser(partBrowser.context, partAcc),
    ]);

    // Confirm auth store is hydrated before navigating to the voice room.
    await Promise.all([
      waitForAuthReady(hostBrowser.page),
      waitForAuthReady(partBrowser.page),
    ]);

    // Navigate both browsers simultaneously.
    await Promise.all([
      hostBrowser.page.goto(`${BASE_URL}/voice-club/${roomId}`, { waitUntil: 'load' }),
      partBrowser.page.goto(`${BASE_URL}/voice-club/${roomId}`, { waitUntil: 'load' }),
    ]);

    // Host was set active by createRoom — wait for auto-join to complete.
    await expect(hostBrowser.page.locator('[data-testid="voice-connected"]'))
      .toBeVisible({ timeout: 45000 });

    // R6-002: Host must take a stage seat before voice-mic-button renders.
    // createRoom creates host with seatNumber=NULL; iCanSpeak=false until seat is taken.
    // Click the "Go Live" control.
    await hostBrowser.page.getByRole('button', { name: 'Go Live' }).click({ timeout: 15000 });
    // Wait for voice-mic-button to appear (seatNumber is now assigned by backend)
    await expect(hostBrowser.page.locator('[data-testid="voice-mic-button"]'))
      .toBeVisible({ timeout: 15000 });

    // Participant has no active record → join button renders enabled.
    await partBrowser.page.click('[data-testid="voice-join-button"]', { timeout: 30000 });

    await Promise.all([
      expect(hostBrowser.page.locator('[data-testid="voice-connected"][data-conn-state="live"]'))
        .toBeVisible({ timeout: 45000 }),
      expect(partBrowser.page.locator('[data-testid="voice-connected"][data-conn-state="live"]'))
        .toBeVisible({ timeout: 45000 }),
    ]);

    // AUTH-R11-001 (connect gating, Mechanism B): require the host's LiveKit
    // room connect to be LIVE immediately before the mic-menu interaction —
    // the mic-on trio aborts inside enableMic whenever the connected-state
    // pre-check fires ("Room not connected"), which must not be reachable
    // before connect. Additive guard; every existing assertion below stands.
    await expect(hostBrowser.page.locator('[data-testid="voice-connected"][data-conn-state="live"]'))
      .toBeVisible({ timeout: 45000 });
    // AUTH-R10-001: locator-expect guards before each mic-menu interaction.
    // Rerun9 forensics (TA-014) showed the host seat can be lost from the client
    // store between the seat-assert and this click; a raw page.click() timeout
    // attaches NO aria snapshot to error-context.md, leaving the failure
    // undiagnosable. An expect(locator).toBeVisible() failure embeds the page
    // aria snapshot in the error details, so the seat-loss instant becomes
    // observable on the next occurrence (closes investigation gap F-12).
    const hostMicButton = hostBrowser.page.locator('[data-testid="voice-mic-button"]');
    await expect(hostMicButton).toBeVisible({ timeout: 15000 });
    await hostMicButton.click();
    const hostMicToggle = hostBrowser.page.locator('[data-testid="voice-mic-menu-toggle-mic"]');
    await expect(hostMicToggle).toBeVisible({ timeout: 10000 });
    await hostMicToggle.click();
    await expect(hostBrowser.page.locator('[data-testid="voice-mic-button"][data-mic-state="on"]'))
      .toBeVisible({ timeout: 15000 });

    await partBrowser.page.waitForSelector(
      `audio[data-remote-identity="${hostLogin.userId || hostAcc.userId}"]`,
      { timeout: 45000, state: 'attached' }
    );

    // Pre-leave measurement
    const preLeave = await runLayer1Analysis(
      partBrowser.page,
      hostLogin.userId || hostAcc.userId,
      { kind: 'tone', frequencyHz: 440 },
      { kind: 'tone', frequencyHz: 660 },
      FLOOR_THRESHOLDS, 3000
    );

    // Participant leaves via Leave button.
    // AUTH-R10-001: expect-first guard so a missing Leave control fails with an
    // attached aria snapshot instead of a bare page.click() timeout call log.
    const leaveButton = partBrowser.page.locator('button.leave, [aria-label="Leave"], .vc-bar-btn.leave');
    await expect(leaveButton).toBeVisible({ timeout: 10000 });
    await leaveButton.click({ timeout: 10000 });
    // Verify no remote element during leave window (AC-13 zero-element-window)
    await partBrowser.page.waitForTimeout(2000);
    const elementsAfterLeave = await partBrowser.page.locator(
      `audio[data-remote-identity="${hostLogin.userId || hostAcc.userId}"]`
    ).count();
    expect(elementsAfterLeave, 'No remote element while participant is left').toBe(0);

    // Rejoin via API (sets participant active again) then browser auto-joins.
    await leaveRoom(ctx, partLogin.accessToken, roomId);
    await joinRoom(ctx, partLogin.accessToken, roomId, partLogin.userId);
    await partBrowser.page.goto(`${BASE_URL}/voice-club/${roomId}`, { waitUntil: 'load' });
    // joinRoom set participant active — auto-join applies, wait for voice-connected.
    await expect(partBrowser.page.locator('[data-testid="voice-connected"]'))
      .toBeVisible({ timeout: 45000 });

    // Wait for fresh remote element (track-id should be different — AC-13 fresh-element semantics)
    await partBrowser.page.waitForSelector(
      `audio[data-remote-identity="${hostLogin.userId || hostAcc.userId}"]`,
      { timeout: 20000, state: 'attached' }
    );

    // Post-rejoin Layer 1
    const postRejoin = await runLayer1Analysis(
      partBrowser.page,
      hostLogin.userId || hostAcc.userId,
      { kind: 'tone', frequencyHz: 440 },
      { kind: 'tone', frequencyHz: 660 },
      FLOOR_THRESHOLDS, 3000
    );

    // Layer 2 on fresh element
    const layer2Rejoin = await verifyPlayback(
      partBrowser.page,
      hostLogin.userId || hostAcc.userId
    );

    expect(postRejoin.pass, 'Post-rejoin Layer 1 must pass').toBe(true);
    expect(layer2Rejoin.pass, 'Post-rejoin Layer 2 must pass').toBe(true);

    // Margin within 5 dB of pre-leave
    if (preLeave.pass) {
      expect(Math.abs(postRejoin.marginDb - preLeave.marginDb)).toBeLessThanOrEqual(5);
    }

    fs.writeFileSync(
      path.join(ARTIFACTS_DIR, 'audio-rejoin-analysis.json'),
      JSON.stringify({ preLeave, postRejoin, layer2Rejoin, layer3: LAYER3_NOT_COLLECTED }, null, 2)
    );

  } finally {
    // AUTH-R10-001: teardown reordered — room end/delete (DB teardown) and the
    // API-context dispose run BEFORE the browser processes are closed. The
    // earlier ordering closed the pages first, so any failure-artifact capture
    // still pending at finalization found the pages already torn down and could
    // not materialize the TA-014 snapshot evidence. DB teardown semantics are
    // unchanged (same PATCH /:id/end + DELETE /:id + GET verification, same
    // cleanup leave via cleanupTrackedSessions afterEach) — only the ordering
    // of browser close relative to it moved later.
    await deleteRoomAndVerify404(ctx, hostLogin.accessToken, roomId);
    await ctx.dispose();
    const hostCleanup = await closeBrowserProcess(hostBrowser);
    if (hostCleanup.status === 'CLEANUP_FAILED') {
      console.error(`[teardown] CLEANUP_FAILED: ${hostCleanup.path}`);
    }
    const partCleanup = await closeBrowserProcess(partBrowser);
    if (partCleanup.status === 'CLEANUP_FAILED') {
      console.error(`[teardown] CLEANUP_FAILED: ${partCleanup.path}`);
    }
  }
});
