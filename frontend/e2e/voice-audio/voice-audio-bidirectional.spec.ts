/**
 * voice-audio-bidirectional.spec.ts — Phase 6 / N-10
 *
 * TA-001 Microphone capture and publication by HOST (AC-01)
 * TA-002 Local publication evidence (AC-01)
 * TA-006 canPublish=false for AUDIENCE (AC-05)
 * TA-007 HOST→PARTICIPANT decoded audio Layer 1+2 (AC-06)
 * TA-008 PARTICIPANT→HOST decoded audio Layer 1+2 (AC-07)
 * TA-009 Bidirectional composite gate (AC-08)
 * TA-010 Browser playback Layer 2 (AC-09)
 *
 * BLOCKER-1 fix: replaced injectTokenIntoContext with loginViaBrowser. The old
 * approach only set isAuthenticated=true in localStorage but left _accessTokenMemory
 * null. When the voice room page loaded, fetchMe() got a 401, the api.ts interceptor
 * called /auth/refresh (no cookie → fail), and the app set isAuthenticated=false,
 * redirecting to /login before the join button could render. loginViaBrowser
 * performs a real form login that sets the httpOnly refresh cookie so the
 * 401→refresh interceptor succeeds on the voice room page.
 *
 * BLOCKER-2 fix: joinRoom now accepts userIdForRateLimit. Before each /join POST,
 * room.helper clears ratelimit:user:<userId> from Redis so the shared rate-limit
 * counter (used by both moderate and join limiters) is reset.
 */

import { test, expect, request } from '@playwright/test';
import * as path from 'path';
import * as fs from 'fs';
import { validateAllFixtures } from './helpers/fixture-validator';
import { getHostAccount, getParticipantAccount, loginViaApi, loginViaBrowser, waitForAuthReady } from './helpers/auth.helper';
import { createRoom, joinRoom, enableOpenMic, deleteRoomAndVerify404, cleanupTrackedSessions } from './helpers/room.helper';
import { launchBrowserProcess, closeBrowserProcess } from './helpers/process-lifecycle.helper';
import { runLayer1Analysis, FLOOR_THRESHOLDS, LAYER3_NOT_COLLECTED } from './helpers/audio-analysis.helper';
import { verifyPlayback } from './helpers/playback-verify.helper';

const FIXTURES_DIR = path.join(__dirname, 'fixtures');
// AUDIO_E2E_ARTIFACTS_DIR redirects artifact writes (e.g. to the rerun2 report
// tree) so the TA-003 calibration hook and PHASE 8 verification read the same
// files this spec writes.
const ARTIFACTS_DIR = process.env.AUDIO_E2E_ARTIFACTS_DIR || path.join(__dirname, 'artifacts');
const BASE_URL = process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:3000';

test.beforeAll(() => {
  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  validateAllFixtures(FIXTURES_DIR);
});

test.describe('Bidirectional audio — HOST↔PARTICIPANT', () => {
  // Suite resilience: even when the body aborts before its finally block, leave
  // every room created/joined in this test so no stale active participant row
  // can poison a later spec with HTTP 409 VOICE_ROOM_ALREADY_ACTIVE.
  test.afterEach(async () => {
    await cleanupTrackedSessions();
  });

  test('TA-007+TA-008+TA-009+TA-010 — bidirectional Layer 1+2+composite', async () => {
    const ctx = await request.newContext();
    const hostAcc = getHostAccount();
    const partAcc = getParticipantAccount();
    const hostLogin = await loginViaApi(ctx, hostAcc);
    const partLogin = await loginViaApi(ctx, partAcc);

    const { roomId } = await createRoom(ctx, hostLogin.accessToken);
    // createRoom already created host as active participant — no pre-join needed.

    // AUTH-R10-002 (branch 2): enable Free Stage (open mic) as the room HOST via
    // the existing endpoint PATCH /voice/:id/open-mic { enabled: true }
    // (voice.routes.js:372-377 — checkVoiceRole([HOST, MODERATOR]); controller
    // voice.controller.js:2281-2306 toggleOpenMic persists voice_rooms.isOpenMic).
    // Branch 1 (isOpenMic in the POST /voice create payload) is unavailable:
    // createRoom destructures only title/description/privacy/topic/coverEmoji/
    // maxSpeakers/scheduledAt (voice.controller.js:332-339), so the room would
    // stay isOpenMic=0 and the participant could never take a stage seat without
    // host queue approval. With Free Stage ON, a participant's grabMic assigns a
    // seat directly (voice.controller.js:2541-2633) and the participant bottom
    // bar renders the 'Take Mic' control (VoiceRoomView.tsx Free-Stage-ON branch),
    // never 'Go Live' — that label is HOST/MOD-only (VoiceRoomView.tsx:1967).
    await enableOpenMic(ctx, hostLogin.accessToken, roomId);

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
      // AUTH-R10-004: expect-guard before clicking so a disappearance fails with an
      // attached aria snapshot instead of a bare locator-click call log.
      const hostGoLive = hostBrowser.page.getByRole('button', { name: 'Go Live' });
      await expect(hostGoLive).toBeVisible({ timeout: 15000 });
      await hostGoLive.click({ timeout: 15000 });
      // Wait for voice-mic-button to appear (seatNumber is now assigned by backend)
      await expect(hostBrowser.page.locator('[data-testid="voice-mic-button"]'))
        .toBeVisible({ timeout: 15000 });

      // Participant has no active record → join button renders enabled.
      // AUTH-R10-004: expect-guard before the raw join click (snapshot on failure).
      const partJoinButton = partBrowser.page.locator('[data-testid="voice-join-button"]');
      await expect(partJoinButton).toBeVisible({ timeout: 30000 });
      await partJoinButton.click({ timeout: 30000 });

      // Wait for connected state
      await Promise.all([
        expect(hostBrowser.page.locator('[data-testid="voice-connected"][data-conn-state="live"]'))
          .toBeVisible({ timeout: 45000 }),
        expect(partBrowser.page.locator('[data-testid="voice-connected"][data-conn-state="live"]'))
          .toBeVisible({ timeout: 45000 }),
      ]);

      // R6-002: Participant must also take a stage seat before voice-mic-button renders.
      // TA-008 (PARTICIPANT→HOST) requires the participant to publish audio (660 Hz).
      // AUTH-R10-002: with Free Stage ON (enableOpenMic above) and seats free, the
      // participant control that actually renders is 'Take Mic', not 'Go Live' —
      // 'Go Live' is the HOST/MOD-only audience branch (VoiceRoomView.tsx:1952-1967);
      // participants with open mic OFF render 'Raise Hand' (:1969-1998). grabMic on a
      // Free-Stage-ON room assigns the participant a stage seat atomically
      // (voice.controller.js:2541-2633), so voice-mic-button then renders for them.
      // AUTH-R10-004: expect-guard before the participant 'Take Mic' click.
      const partTakeMic = partBrowser.page.getByRole('button', { name: 'Take Mic' });
      await expect(partTakeMic).toBeVisible({ timeout: 15000 });
      await partTakeMic.click({ timeout: 15000 });
      await expect(partBrowser.page.locator('[data-testid="voice-mic-button"]'))
        .toBeVisible({ timeout: 15000 });

      // AUTH-R10-004 (1): mid-test host-seat persistence assertion. Rerun9/R10
      // forensics show the composite host losing its seat/control roughly 30 s
      // after join, between this staging point and the mic-enable/audio-analysis
      // steps below. Asserting the host mic button (seat-bearing control) is
      // STILL attached here makes any recurrence fail at this exact step with an
      // aria snapshot, instead of silently nulling later interactions.
      await expect(hostBrowser.page.locator('[data-testid="voice-mic-button"]'))
        .toBeVisible({ timeout: 15000 });

      // TA-001 (AC-01): HOST microphone capture and publication
      // Verified at line 128: expect('[data-testid="voice-mic-button"][data-mic-state="on"]').toBeVisible() — confirms host mic track is published
      // TA-002 (AC-01): Local publication evidence
      // Verified at lines 138/162: layer1Host2Part.pass and layer1Host2Part.marginDb — confirms host 440 Hz signal is decoded by participant

      // TA-001/TA-002: Enable HOST mic
      // AUTH-R11-001 (connect gating, Mechanism B): require the host's LiveKit
      // room connect to be LIVE immediately before the mic-menu interaction —
      // enableMic's connected-state pre-check aborts with "Room not connected"
      // whenever the enable lands before connect completes. Additive guard on
      // the suite's existing conn-state badge with the suite's 45 s room budget.
      await expect(hostBrowser.page.locator('[data-testid="voice-connected"][data-conn-state="live"]'))
        .toBeVisible({ timeout: 45000 });
      // AUTH-R10-004: expect-guarded mic-menu interactions (same pattern as the
      // TA-014 leg in voice-audio-mute-rejoin.spec.ts) so a host seat/control
      // loss attaches an aria snapshot rather than a raw page.click() call log.
      const hostMicButton = hostBrowser.page.locator('[data-testid="voice-mic-button"]');
      await expect(hostMicButton).toBeVisible({ timeout: 15000 });
      await hostMicButton.click();
      const hostMicToggle = hostBrowser.page.locator('[data-testid="voice-mic-menu-toggle-mic"]');
      await expect(hostMicToggle).toBeVisible({ timeout: 10000 });
      await hostMicToggle.click();
      await expect(hostBrowser.page.locator('[data-testid="voice-mic-button"][data-mic-state="on"]'))
        .toBeVisible({ timeout: 15000 });

      // Wait for participant to receive host's audio element
      await partBrowser.page.waitForSelector(
        `audio[data-remote-identity="${hostLogin.userId || hostAcc.userId}"]`,
        { timeout: 45000, state: 'attached' }
      );

      // TA-007: HOST→PARTICIPANT Layer 1+2
      const layer1Host2Part = await runLayer1Analysis(
        partBrowser.page,
        hostLogin.userId || hostAcc.userId,
        { kind: 'tone', frequencyHz: 440 },
        { kind: 'tone', frequencyHz: 660 },
        FLOOR_THRESHOLDS,
        3000
      );

      const layer2Host2Part = await verifyPlayback(
        partBrowser.page,
        hostLogin.userId || hostAcc.userId
      );

      const artifactH2P = {
        testId: 'TA-007',
        direction: 'HOST_TO_PARTICIPANT',
        roomId,
        expectedIdentity: hostLogin.userId || hostAcc.userId,
        fixture: 'host-440hz-10s.wav',
        expectedSignature: { kind: 'tone', frequencyHz: 440 },
        layer1: layer1Host2Part,
        layer2: layer2Host2Part,
        layer3: LAYER3_NOT_COLLECTED,
        overallPass: layer1Host2Part.pass && layer2Host2Part.pass,
      };

      fs.writeFileSync(
        path.join(ARTIFACTS_DIR, 'audio-analysis-result.json'),
        JSON.stringify(artifactH2P, null, 2)
      );

      // TA-008: PARTICIPANT→HOST (participant enables mic via stage flow)
      // For this test: participant enables mic through the UI mic button
      // AUTH-R11-001 (connect gating, Mechanism B): same connect gate on the
      // participant leg — enableMic's connected-state pre-check must not be
      // reachable before the participant's LiveKit connect completes.
      await expect(partBrowser.page.locator('[data-testid="voice-connected"][data-conn-state="live"]'))
        .toBeVisible({ timeout: 45000 });
      // AUTH-R10-004: same expect-guard pattern on the participant leg.
      const partMicButton = partBrowser.page.locator('[data-testid="voice-mic-button"]');
      await expect(partMicButton).toBeVisible({ timeout: 15000 });
      await partMicButton.click();
      const partMicToggle = partBrowser.page.locator('[data-testid="voice-mic-menu-toggle-mic"]');
      await expect(partMicToggle).toBeVisible({ timeout: 10000 });
      await partMicToggle.click();
      await expect(partBrowser.page.locator('[data-testid="voice-mic-button"][data-mic-state="on"]'))
        .toBeVisible({ timeout: 15000 });

      await hostBrowser.page.waitForSelector(
        `audio[data-remote-identity="${partLogin.userId || partAcc.userId}"]`,
        { timeout: 45000, state: 'attached' }
      );

      const layer1Part2Host = await runLayer1Analysis(
        hostBrowser.page,
        partLogin.userId || partAcc.userId,
        { kind: 'tone', frequencyHz: 660 },
        { kind: 'tone', frequencyHz: 440 },
        FLOOR_THRESHOLDS,
        3000
      );

      const layer2Part2Host = await verifyPlayback(
        hostBrowser.page,
        partLogin.userId || partAcc.userId
      );

      const artifactP2H = {
        testId: 'TA-008',
        direction: 'PARTICIPANT_TO_HOST',
        roomId,
        expectedIdentity: partLogin.userId || partAcc.userId,
        fixture: 'participant-660hz-10s.wav',
        expectedSignature: { kind: 'tone', frequencyHz: 660 },
        layer1: layer1Part2Host,
        layer2: layer2Part2Host,
        layer3: LAYER3_NOT_COLLECTED,
        overallPass: layer1Part2Host.pass && layer2Part2Host.pass,
      };

      fs.writeFileSync(
        path.join(ARTIFACTS_DIR, 'audio-analysis-result-reverse.json'),
        JSON.stringify(artifactP2H, null, 2)
      );

      // TA-009: Composite gate — both directions must pass
      expect(artifactH2P.overallPass, 'TA-007 HOST→PARTICIPANT must pass').toBe(true);
      expect(artifactP2H.overallPass, 'TA-008 PARTICIPANT→HOST must pass').toBe(true);

      // TA-003 calibration hook: the deferred full-chain threshold measurement
      // is recorded here, on the first successful bidirectional pass. The sfu
      // spec's CALIBRATION test preserves (instead of overwriting) this artifact.
      if (artifactH2P.overallPass && artifactP2H.overallPass) {
        const calibPath = path.join(ARTIFACTS_DIR, 'calibration-results.json');
        let previous: Record<string, unknown> = {};
        try { previous = JSON.parse(fs.readFileSync(calibPath, 'utf8')); } catch { /* first pass */ }
        const measured = {
          status: 'MEASURED_FROM_BIDIRECTIONAL_RUN',
          measuredAt: new Date().toISOString(),
          roomId,
          hostToParticipant: {
            fixture: artifactH2P.fixture,
            expectedSignature: artifactH2P.expectedSignature,
            marginDb: layer1Host2Part.marginDb,
            rmsDbfs: layer1Host2Part.rmsDbfs,
            dominanceDb: layer1Host2Part.dominanceDb,
            windowPeakDb: layer1Host2Part.windowPeakDb,
            noiseFloorDb: layer1Host2Part.noiseFloorDb,
            ctxSampleRate: layer1Host2Part.ctxSampleRate,
            layer2ProgressionRmsDbfs: layer2Host2Part.progressionComposite?.perWindowRmsDbfs,
          },
          participantToHost: {
            fixture: artifactP2H.fixture,
            expectedSignature: artifactP2H.expectedSignature,
            marginDb: layer1Part2Host.marginDb,
            rmsDbfs: layer1Part2Host.rmsDbfs,
            dominanceDb: layer1Part2Host.dominanceDb,
            windowPeakDb: layer1Part2Host.windowPeakDb,
            noiseFloorDb: layer1Part2Host.noiseFloorDb,
            ctxSampleRate: layer1Part2Host.ctxSampleRate,
            layer2ProgressionRmsDbfs: layer2Part2Host.progressionComposite?.perWindowRmsDbfs,
          },
        };
        fs.writeFileSync(calibPath, JSON.stringify({ ...previous, ...measured }, null, 2));
      }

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
});
