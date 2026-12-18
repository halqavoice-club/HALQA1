/**
 * voice-audio-autoplay.spec.ts — Phase 6 / N-11
 *
 * TA-011 Autoplay-blocked recovery through the real Enable Audio control (AC-10)
 *
 * Production autoplay policy: NO --autoplay-policy=no-user-gesture-required flag.
 *
 * BLOCKER-1 fix: replaced injectTokenIntoContext with loginViaBrowser. The old
 * approach only set isAuthenticated=true in localStorage but left _accessTokenMemory
 * null, so fetchMe() failed and the join button never rendered.
 *
 * BLOCKER-2 fix: joinRoom now accepts userIdForRateLimit to clear the shared
 * Redis rate-limit counter before the join attempt.
 */

import { test, expect, request } from '@playwright/test';
import * as path from 'path';
import * as fs from 'fs';
import { validateAllFixtures } from './helpers/fixture-validator';
import { getHostAccount, getParticipantAccount, loginViaApi, loginViaBrowser, waitForAuthReady } from './helpers/auth.helper';
import { createRoom, joinRoom, deleteRoomAndVerify404, cleanupTrackedSessions } from './helpers/room.helper';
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

// Suite resilience: leave every room created/joined in this test even when the
// body aborts before its finally block — prevents 409 poisoning of later specs.
test.afterEach(async () => {
  await cleanupTrackedSessions();
});

test('TA-011 — autoplay-blocked banner appears then Enable Audio gesture unlocks playback', async () => {
  const ctx = await request.newContext();
  const hostAcc = getHostAccount();
  const partAcc = getParticipantAccount();
  const hostLogin = await loginViaApi(ctx, hostAcc);
  const partLogin = await loginViaApi(ctx, partAcc);

  const { roomId } = await createRoom(ctx, hostLogin.accessToken);
  // createRoom already created host as active participant — no pre-join needed.

  // Host browser: flag-permissive (publishes audio)
  const hostBrowser = await launchBrowserProcess(
    path.join(FIXTURES_DIR, 'host-440hz-10s.wav'), 'flag-permissive');
  // Participant browser: autoplay-production (no --autoplay-policy flag)
  const partBrowser = await launchBrowserProcess(
    path.join(FIXTURES_DIR, 'participant-660hz-10s.wav'), 'autoplay-production');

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

    // Navigate both
    await Promise.all([
      hostBrowser.page.goto(`${BASE_URL}/voice-club/${roomId}`, { waitUntil: 'load' }),
      partBrowser.page.goto(`${BASE_URL}/voice-club/${roomId}`, { waitUntil: 'load' }),
    ]);

    // Host joins and enables mic (flag-permissive, no autoplay issue).
    // Host was set active by createRoom — wait for auto-join to complete.
    await expect(hostBrowser.page.locator('[data-testid="voice-connected"]'))
      .toBeVisible({ timeout: 45000 });

    // R6-002: Host must take a stage seat before voice-mic-button renders.
    // createRoom creates host with seatNumber=NULL; iCanSpeak=false until seat is taken.
    // Click the "Go Live" control.
    // AUTH-R10-004 (2): expect-guarded host staging steps so a missing control
    // fails with an attached aria snapshot (same pattern as the bidirectional
    // spec and the TA-014 leg) instead of a bare click/locator call log.
    const hostGoLive = hostBrowser.page.getByRole('button', { name: 'Go Live' });
    await expect(hostGoLive).toBeVisible({ timeout: 15000 });
    await hostGoLive.click({ timeout: 15000 });
    // Wait for voice-mic-button to appear (seatNumber is now assigned by backend)
    await expect(hostBrowser.page.locator('[data-testid="voice-mic-button"]'))
      .toBeVisible({ timeout: 15000 });

    // AUTH-R11-001 (connect gating, Mechanism B): the host's LiveKit room
    // connect must be LIVE before the first mic-menu interaction — enableMic's
    // connected-state pre-check aborted with "Room not connected" in the TA-011
    // locus while the bare voice-connected badge (any conn state) was visible.
    // Gate on the same conn-state badge the suite already uses, same 45 s room
    // wait budget as the join/connected expects above.
    await expect(hostBrowser.page.locator('[data-testid="voice-connected"][data-conn-state="live"]'))
      .toBeVisible({ timeout: 45000 });

    const autoplayHostMicButton = hostBrowser.page.locator('[data-testid="voice-mic-button"]');
    await expect(autoplayHostMicButton).toBeVisible({ timeout: 15000 });
    await autoplayHostMicButton.click();
    const autoplayHostMicToggle = hostBrowser.page.locator('[data-testid="voice-mic-menu-toggle-mic"]');
    await expect(autoplayHostMicToggle).toBeVisible({ timeout: 10000 });
    await autoplayHostMicToggle.click();
    await expect(hostBrowser.page.locator('[data-testid="voice-mic-button"][data-mic-state="on"]'))
      .toBeVisible({ timeout: 15000 });

    // Participant joins (production autoplay policy)
    await partBrowser.page.click('[data-testid="voice-join-button"]', { timeout: 30000 });
    await expect(partBrowser.page.locator('[data-testid="voice-connected"][data-conn-state="live"]'))
      .toBeVisible({ timeout: 45000 });

    // Assert no prior user activation (M-3 — the join button click IS a user activation
    // but it happens before audio subscription; the autoplay banner should still appear
    // because the AudioContext resume requires a gesture AFTER the audio element exists)
    // Per spec: check banner appears within 10 s of audio element attachment
    const bannerLocator = partBrowser.page.locator('.vc-audio-blocked-banner[role="alert"]');
    await expect(bannerLocator).toBeVisible({ timeout: 10000 });

    // Screenshot pre-gesture
    await partBrowser.page.screenshot({
      path: path.join(ARTIFACTS_DIR, 'autoplay-pre-gesture.png'),
    });

    // Trusted gesture: click Enable Audio button
    await partBrowser.page.click('.vc-audio-blocked-btn', { timeout: 5000 });

    // Banner should disappear within 5 s
    await expect(bannerLocator).toBeHidden({ timeout: 5000 });

    // Screenshot post-gesture
    await partBrowser.page.screenshot({
      path: path.join(ARTIFACTS_DIR, 'autoplay-post-gesture.png'),
    });

    // Wait for host audio element
    await partBrowser.page.waitForSelector(
      `audio[data-remote-identity="${hostLogin.userId || hostAcc.userId}"]`,
      { timeout: 20000, state: 'attached' }
    );

    // Post-gesture Layer 1 + Layer 2 analysis
    const layer1 = await runLayer1Analysis(
      partBrowser.page,
      hostLogin.userId || hostAcc.userId,
      { kind: 'tone', frequencyHz: 440 },
      { kind: 'tone', frequencyHz: 660 },
      FLOOR_THRESHOLDS,
      3000
    );

    const layer2 = await verifyPlayback(
      partBrowser.page,
      hostLogin.userId || hostAcc.userId,
      true  // skipPlayCall=true for TA-011 autoplay path
    );

    const artifact = {
      testId: 'TA-011',
      direction: 'HOST_TO_PARTICIPANT_AUTOPLAY',
      roomId,
      expectedIdentity: hostLogin.userId || hostAcc.userId,
      fixture: 'host-440hz-10s.wav',
      layer1,
      layer2,
      layer3: LAYER3_NOT_COLLECTED,
      overallPass: layer1.pass && layer2.pass,
      autoplayBannerAppeared: true,
      autoplayBannerCleared: true,
    };

    fs.writeFileSync(
      path.join(ARTIFACTS_DIR, 'audio-analysis-autoplay.json'),
      JSON.stringify(artifact, null, 2)
    );

    expect(artifact.overallPass, 'Post-gesture audio must pass Layers 1+2').toBe(true);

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
