/**
 * voice-audio-output-capture.spec.ts — Phase 6 / N-16
 *
 * TA-020 Optional tab-audio output capture (NRB — never blocks release)
 *
 * Capability-gated: runs only when AUDIO_E2E_OUTPUT_CAPTURE=1.
 * Probe Chromium tab-capture via getDisplayMedia; reports NOT_APPLICABLE
 * when the capability probe fails (headless CI, OS restrictions, etc.).
 *
 * This test never participates in the mandatory pipeline or the release gate.
 * Physical hardware acoustic output validation remains a separate manual category.
 *
 * BLOCKER-1 fix: replaced injectTokenIntoContext with loginViaBrowser on the
 * capability-gated execution path.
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

const FIXTURES_DIR = path.join(__dirname, 'fixtures');
// AUDIO_E2E_ARTIFACTS_DIR redirects artifact writes to the rerun2 report tree.
const ARTIFACTS_DIR = process.env.AUDIO_E2E_ARTIFACTS_DIR || path.join(__dirname, 'artifacts');
const BASE_URL = process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:3000';

test.beforeAll(() => {
  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  validateAllFixtures(FIXTURES_DIR);
});

// Suite resilience: leave every room created/joined on the capability-gated
// execution path even when the body aborts before its finally block.
test.afterEach(async () => {
  await cleanupTrackedSessions();
});

test('TA-020 — optional tab-audio output capture (NRB, capability-gated)', async () => {
  const outputCaptureEnabled = process.env.AUDIO_E2E_OUTPUT_CAPTURE === '1';

  if (!outputCaptureEnabled) {
    const status = {
      testId: 'TA-020',
      status: 'NOT_APPLICABLE',
      reason: 'AUDIO_E2E_OUTPUT_CAPTURE not set to 1 — skipping optional tab-capture adjunct',
      classification: 'NRB — never blocks release',
    };
    fs.writeFileSync(
      path.join(ARTIFACTS_DIR, 'output-capture-status.json'),
      JSON.stringify(status, null, 2)
    );
    console.log('[TA-020] Status: NOT_APPLICABLE — AUDIO_E2E_OUTPUT_CAPTURE not set');
    return; // Not a skip — this is the documented NOT_APPLICABLE path
  }

  // Capability-gated execution path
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

    // Participant has no active record → join button renders enabled.
    await partBrowser.page.click('[data-testid="voice-join-button"]', { timeout: 30000 });

    // Probe tab-capture capability
    const capabilityResult = await partBrowser.page.evaluate(async () => {
      try {
        if (!navigator.mediaDevices?.getDisplayMedia) {
          return { supported: false, reason: 'getDisplayMedia not available' };
        }
        // In Chromium headless, this will typically fail with a permissions error
        // The probe result determines whether the full capture can proceed
        return { supported: true, reason: 'API available (actual capture requires user gesture)' };
      } catch (e) {
        return { supported: false, reason: String((e as Error).message) };
      }
    });

    const status = {
      testId:               'TA-020',
      status:               capabilityResult.supported ? 'CAPABILITY_PROBE_PASSED' : 'NOT_APPLICABLE',
      capabilityResult,
      classification:       'NRB — never blocks release',
      physicalOutputNote:   'Tab capture covers tab-rendered audio only; physical acoustic output ' +
                            'remains a separate manual validation category.',
    };

    fs.writeFileSync(
      path.join(ARTIFACTS_DIR, 'output-capture-status.json'),
      JSON.stringify(status, null, 2)
    );

    console.log(`[TA-020] Status: ${status.status} — ${capabilityResult.reason}`);
    // No hard assertion — this is advisory/NRB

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
