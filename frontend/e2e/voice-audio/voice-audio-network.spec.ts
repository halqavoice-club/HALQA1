/**
 * voice-audio-network.spec.ts — Phase 6 / N-13
 *
 * TA-015 Network disruption recovery (AC-14)
 *
 * Uses context.setOffline() to simulate network disruption and verifies
 * that the LiveKit reconnect ladder restores decoded audio within 45 s.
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

test('TA-015 — network disruption recovery: audio resumes within 45 s', async () => {
  // ── AUTH-R8-002 DIAGNOSTIC INSTRUMENTATION ─────────────────────────────────
  // Capture console.error, pageerror, and component stack from VoiceRoomErrorBoundary.
  // Authorized per owner decision AUTH-R8-002 (Phase 6/7 diagnostic).
  // All captured data written to artifact file. Original test behavior preserved.
  const diagnosticArtifacts: Array<{
    type: 'console.error' | 'pageerror';
    timestamp: string;
    message: string;
    args?: string[];
    stack?: string;
    location?: { url: string; lineNumber: number; columnNumber: number };
  }> = [];
  // ───────────────────────────────────────────────────────────────────────────

  const ctx = await request.newContext();
  const hostAcc = getHostAccount();
  const partAcc = getParticipantAccount();
  const hostLogin = await loginViaApi(ctx, hostAcc);
  const partLogin = await loginViaApi(ctx, partAcc);

  const { roomId } = await createRoom(ctx, hostLogin.accessToken);
  // createRoom already created host as active participant — no pre-join needed.

  // Use broadband fixtures for network tests per 03-acceptance-matrix.md AC-14
  const hostBrowser = await launchBrowserProcess(
    path.join(FIXTURES_DIR, 'speech-like-host.wav'), 'flag-permissive');
  const partBrowser = await launchBrowserProcess(
    path.join(FIXTURES_DIR, 'speech-like-participant.wav'), 'flag-permissive');

  try {
    // ── AUTH-R8-002: Attach diagnostic listeners after browser processes launch ──
    // Capture console.error from both pages (catches VoiceRoomErrorBoundary output).
    // Capture pageerror events (unhandled JS exceptions).
    // No token/cookie values are captured — only error messages and stack traces.
    for (const { label, pg } of [
      { label: 'host', pg: hostBrowser.page },
      { label: 'participant', pg: partBrowser.page },
    ]) {
      pg.on('console', (msg) => {
        if (msg.type() === 'error') {
          const entry: typeof diagnosticArtifacts[0] = {
            type: 'console.error',
            timestamp: new Date().toISOString(),
            message: `[${label}] ${msg.text()}`,
            location: msg.location() as any,
          };
          // Capture string representations of all args (never includes tokens — these are error messages)
          const argTexts: string[] = [];
          for (const arg of msg.args()) {
            arg.jsonValue().then((v: unknown) => {
              try { argTexts.push(JSON.stringify(v).slice(0, 2000)); } catch {}
            }).catch(() => {});
          }
          setTimeout(() => { if (argTexts.length) entry.args = argTexts; }, 500);
          diagnosticArtifacts.push(entry);
        }
      });
      pg.on('pageerror', (err: Error) => {
        diagnosticArtifacts.push({
          type: 'pageerror',
          timestamp: new Date().toISOString(),
          message: `[${label}] ${err.message}`,
          stack: err.stack,
        });
      });
    }
    // ── END AUTH-R8-002 instrumentation setup ───────────────────────────────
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

    // R6-003: Host must take a stage seat before voice-mic-button renders.
    // createRoom creates host with seatNumber=NULL; iCanSpeak=false until seat is taken.
    // Network disruption must NOT begin until AFTER both stage-seat + voice-connected.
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

    // AUTH-R11-001 connect gate: standalone host conn-state guard before mic-menu
    // interaction (additive; mirrors the pattern in autoplay/bidirectional/mute-rejoin
    // so Mechanism B 'Room not connected' cannot fire before connect on this leg too).
    await expect(hostBrowser.page.locator('[data-testid="voice-connected"][data-conn-state="live"]'))
      .toBeVisible({ timeout: 45000 });

    // Host enables mic
    // AUTH-R11-001 (connect gating, Mechanism B): require the host's LiveKit
    // room connect to be LIVE immediately before the mic-menu interaction —
    // enableMic's connected-state pre-check aborts with "Room not connected"
    // whenever the enable lands before connect completes. Additive guard on
    // the suite's existing conn-state badge with the suite's 45 s room budget.
    // AUTH-R10-004: expect-guarded mic-menu interactions (TA-015 mic-on leg of
    // the trio) so a seat/control loss or mic-on failure attaches an aria snapshot.
    const networkHostMicButton = hostBrowser.page.locator('[data-testid="voice-mic-button"]');
    await expect(networkHostMicButton).toBeVisible({ timeout: 15000 });
    await networkHostMicButton.click();
    const networkHostMicToggle = hostBrowser.page.locator('[data-testid="voice-mic-menu-toggle-mic"]');
    await expect(networkHostMicToggle).toBeVisible({ timeout: 10000 });
    await networkHostMicToggle.click();
    await expect(hostBrowser.page.locator('[data-testid="voice-mic-button"][data-mic-state="on"]'))
      .toBeVisible({ timeout: 15000 });

    // Wait for participant to get host audio
    await partBrowser.page.waitForSelector(
      `audio[data-remote-identity="${hostLogin.userId || hostAcc.userId}"]`,
      { timeout: 45000, state: 'attached' }
    );

    // Pre-disruption baseline
    const preDisruption = await runLayer1Analysis(
      partBrowser.page,
      hostLogin.userId || hostAcc.userId,
      { kind: 'broadband', spectrum: 'white' },
      { kind: 'broadband', spectrum: 'pink' },
      FLOOR_THRESHOLDS, 3000
    );

    // Record offline window start timestamp
    const offlineStart = Date.now();

    // Simulate network disruption on the participant's context
    await partBrowser.context.setOffline(true);
    await partBrowser.page.waitForTimeout(5000); // 5 s offline window
    await partBrowser.context.setOffline(false);

    const offlineEnd = Date.now();
    const disruptionMs = offlineEnd - offlineStart;

    // Wait for reconnection (up to 45 s budget)
    const recoveryStart = Date.now();
    await expect(partBrowser.page.locator('[data-testid="voice-connected"][data-conn-state="live"]'))
      .toBeVisible({ timeout: 45000 });

    const recoveryMs = Date.now() - recoveryStart;

    // Post-recovery Layer 1
    const postRecovery = await runLayer1Analysis(
      partBrowser.page,
      hostLogin.userId || hostAcc.userId,
      { kind: 'broadband', spectrum: 'white' },
      { kind: 'broadband', spectrum: 'pink' },
      FLOOR_THRESHOLDS, 3000
    );

    const layer2Recovery = await verifyPlayback(
      partBrowser.page,
      hostLogin.userId || hostAcc.userId
    );

    const artifact = {
      testId: 'TA-015',
      roomId,
      offlineWindowMs: disruptionMs,
      recoveryMs,
      preDisruption,
      postRecovery,
      layer2: layer2Recovery,
      layer3: LAYER3_NOT_COLLECTED,
      overallPass: postRecovery.pass && layer2Recovery.pass,
    };

    fs.writeFileSync(
      path.join(ARTIFACTS_DIR, 'audio-network-recovery.json'),
      JSON.stringify(artifact, null, 2)
    );

    expect(postRecovery.pass, 'Post-recovery Layer 1 must pass within 45 s').toBe(true);
    expect(layer2Recovery.pass, 'Post-recovery Layer 2 must pass').toBe(true);

  } finally {
    // ── AUTH-R8-002: Write diagnostic artifact before browser teardown ────────
    // Wait 600ms for any pending arg.jsonValue() promises to resolve
    await new Promise<void>(r => setTimeout(r, 600));
    if (diagnosticArtifacts.length > 0 || true) {
      // Always write the artifact (even when empty) to prove the listener ran
      const diagPath = path.join(ARTIFACTS_DIR, 'r8b-diagnostic-console-errors.json');
      fs.writeFileSync(diagPath, JSON.stringify({
        capturedAt: new Date().toISOString(),
        testId: 'TA-015',
        totalEvents: diagnosticArtifacts.length,
        events: diagnosticArtifacts,
      }, null, 2));
      console.log(`[AUTH-R8-002] Diagnostic artifact written: ${diagPath} (${diagnosticArtifacts.length} events)`);
    }
    // ── END AUTH-R8-002 artifact write ────────────────────────────────────────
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
}, 120000); // Extended timeout for 45 s recovery window
