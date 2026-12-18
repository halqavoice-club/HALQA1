/**
 * process-lifecycle.helper.ts — Phase 6 / N-08
 *
 * Launch and teardown two independent Chromium OS processes for the audio E2E suite.
 * Each process gets its own --user-data-dir and per-process fixture capture flag.
 *
 * Per 05-stats-turn-ttl-ci.md §4.5 — flag-permissive group flags:
 *   --use-fake-device-for-media-stream
 *   --use-file-for-fake-audio-capture=<per-process fixture>
 *   --autoplay-policy=no-user-gesture-required  (omitted for TA-011 autoplay process)
 *   --no-sandbox
 *   --disable-dev-shm-usage
 *   --disable-background-timer-throttling
 *   --disable-renderer-backgrounding
 *   --user-data-dir=<unique ephemeral dir>  (applied via launchPersistentContext)
 *   ignoreDefaultArgs: ['--mute-audio']
 *   context permission: microphone
 *
 * Chromium rejects `--user-data-dir` passed to chromium.launch ("Pass userDataDir
 * parameter to browserType.launchPersistentContext(userDataDir, options)
 * instead"). The audio suite therefore launches each OS-level process as a
 * persistent context over its own ephemeral profile directory and creates the
 * test page inside that same context — the page inherits the per-process
 * autoplay policy and fake-audio-capture source exactly as before.
 */

import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import * as crypto from 'crypto';
import { chromium, type BrowserContext, type Page } from '@playwright/test';
import { attachContextDiagnostics, flushContextDiagnostics } from './diagnostics.helper';

const BASE_URL = process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:3000';

export type ProcessGroup = 'flag-permissive' | 'autoplay-production' | 'relay-forced';

export interface BrowserHandle {
  // Persistent-context launch: the context IS the browser session. `browser`
  // and `context` both reference it so existing close paths keep working.
  browser:    BrowserContext;
  context:    BrowserContext;
  page:       Page;
  profileDir: string;
}

function buildArgs(fixtureAbsPath: string, group: ProcessGroup): { args: string[]; profileDir: string } {
  const profileDir = path.join(os.tmpdir(), `halqa-audio-e2e-${crypto.randomUUID()}`);
  fs.mkdirSync(profileDir, { recursive: true });

  const base = [
    '--use-fake-device-for-media-stream',
    `--use-file-for-fake-audio-capture=${fixtureAbsPath}`,
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
  ];

  if (group === 'flag-permissive') {
    base.push('--autoplay-policy=no-user-gesture-required');
  }

  if (group === 'relay-forced') {
    base.push('--autoplay-policy=no-user-gesture-required');
    // Firewall-level direct-candidate blocking is the secondary forcing mechanism
    // on the self-hosted runner; the rtcConfig relay-only gate handles the browser side.
  }

  return { args: base, profileDir };
}

export async function launchBrowserProcess(
  fixtureAbsPath: string,
  group: ProcessGroup = 'flag-permissive'
): Promise<BrowserHandle> {
  const { args, profileDir } = buildArgs(fixtureAbsPath, group);

  // AUTH-R10-003 launch-path audit (recorded, no behavioral change needed):
  // every voice-room-loading browser in this suite is launched through THIS
  // function — the bidirectional/autoplay/mute-rejoin/network/sfu/turn/output
  // specs all call launchBrowserProcess, which carries both
  // --use-fake-device-for-media-stream and the per-process
  // --use-file-for-fake-audio-capture fixture flag, plus the launch-context
  // microphone permission grant below (the same profile the passing SFU/host
  // legs use). The auth-restoration acceptance spec's independent
  // chromium.launch/browser.newContext paths never enable a mic and were
  // brought up to the same flags/permissions in that spec directly.
  const context = await chromium.launchPersistentContext(profileDir, {
    args,
    ignoreDefaultArgs: ['--mute-audio'],
    baseURL: BASE_URL,
    permissions: ['microphone'],
  });

  const page = await context.newPage();

  // AUTH-R10-001: attach per-page diagnostics capture (console at ALL levels,
  // pageerror, and /voice|/livekit-token|/mic-status|/mute request/response
  // events) to every context this helper launches. The label derives from the
  // per-process fixture so artifacts identify the host/participant browser.
  attachContextDiagnostics(context, path.basename(fixtureAbsPath).replace(/\.wav$/i, ''));

  return { browser: context, context, page, profileDir };
}

const CLEANUP_ARTIFACTS_DIR =
  process.env.AUDIO_E2E_ARTIFACTS_DIR ||
  path.join(process.cwd(), 'test-results', 'audio', 'cleanup-failures');

/**
 * closeBrowserProcess — Phase 6 R6 / AUTH-R6-004
 *
 * Closes the browser context and removes the ephemeral profile directory using
 * async filesystem operations with a deadline-based retry loop for Windows
 * EPERM/EBUSY/ENOTEMPTY errors.
 *
 * Returns VERIFIED_CLEAN when the directory is confirmed removed, or
 * CLEANUP_FAILED when the deadline is reached or a non-retryable error occurs.
 * Never throws — test results are always preserved regardless of cleanup outcome.
 *
 * Total cleanup budget: 35 s (covers the reported 15–30 s Windows lock window).
 * Retryable errors: EPERM, EBUSY, ENOTEMPTY.
 */
export async function closeBrowserProcess(
  handle: BrowserHandle
): Promise<{ status: 'VERIFIED_CLEAN' | 'CLEANUP_FAILED'; path: string }> {
  try {
    // Capture PID before closing so the artifact has it even after context teardown.
    const browserPid = (handle.context as any)._browser?._process?.pid ?? 'unknown';

    // AUTH-R10-001: persist the captured diagnostics BEFORE closing the page
    // and context — after close, the page listeners are gone and any late
    // console/network events would be lost. Best-effort: never fails a test.
    await flushContextDiagnostics(handle.context).catch(() => {});

    // Close page and context first; give the OS time to release file handles.
    await handle.page.close().catch(() => {});
    await handle.context.close().catch(() => {});

    const profileDir = handle.profileDir;

    if (!profileDir) {
      return { status: 'VERIFIED_CLEAN', path: '' };
    }

    // 2-second pre-delay: allows the OS to release file handles after close().
    await new Promise<void>(r => setTimeout(r, 2000));

    const CLEANUP_DEADLINE_MS = 35000; // 35 s total (covers 15–30 s Windows lock window)
    const RETRY_INTERVAL_MS = 1000;
    const RETRYABLE = new Set(['EPERM', 'EBUSY', 'ENOTEMPTY']);
    const startTime = Date.now();
    let retryCount = 0;
    let lastErrorCode: string | undefined;

    while (Date.now() - startTime < CLEANUP_DEADLINE_MS) {
      try {
        await fs.promises.rm(profileDir, { recursive: true, force: true });
        // Verify the directory is actually gone.
        try {
          await fs.promises.access(profileDir);
          // Directory still exists — loop again.
        } catch {
          // access() threw ENOENT — directory is confirmed gone.
          return { status: 'VERIFIED_CLEAN', path: profileDir };
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        lastErrorCode = code;
        if (!RETRYABLE.has(code ?? '')) break; // non-retryable, stop immediately
      }
      retryCount++;
      await new Promise<void>(r => setTimeout(r, RETRY_INTERVAL_MS));
    }

    // Deadline exhausted or non-retryable error — write CLEANUP_FAILED artifact.
    const artifactsDir = process.env.AUDIO_E2E_ARTIFACTS_DIR || path.join(process.cwd(), 'test-results', 'audio', 'cleanup-failures');
    await fs.promises.mkdir(artifactsDir, { recursive: true });
    let directoryExists = false;
    try { await fs.promises.access(profileDir); directoryExists = true; } catch { /* absent */ }
    const artifact = {
      runId: process.env.PLAYWRIGHT_WORKER_INDEX ?? 'unknown',
      testTitle: 'unknown',
      browserPid,
      profilePath: profileDir,
      errorCode: lastErrorCode ?? 'none',
      retryCount,
      elapsedMs: Date.now() - startTime,
      directoryExists,
      timestamp: new Date().toISOString(),
    };
    const artifactFile = path.join(artifactsDir, `cleanup-failed-${Date.now()}.json`);
    await fs.promises.writeFile(artifactFile, JSON.stringify(artifact, null, 2));
    return { status: 'CLEANUP_FAILED', path: profileDir };

  } catch (unexpectedErr) {
    // Unexpected error in the cleanup function itself — write artifact and return CLEANUP_FAILED.
    try {
      const artifactsDir = process.env.AUDIO_E2E_ARTIFACTS_DIR || path.join(process.cwd(), 'test-results', 'audio', 'cleanup-failures');
      await fs.promises.mkdir(artifactsDir, { recursive: true });
      const artifact = {
        runId: process.env.PLAYWRIGHT_WORKER_INDEX ?? 'unknown',
        testTitle: 'unknown',
        browserPid: 'unknown',
        profilePath: handle.profileDir ?? '',
        errorCode: (unexpectedErr as NodeJS.ErrnoException).code ?? 'UNEXPECTED',
        retryCount: 0,
        elapsedMs: 0,
        directoryExists: false,
        timestamp: new Date().toISOString(),
      };
      const artifactFile = path.join(artifactsDir, `cleanup-failed-${Date.now()}.json`);
      await fs.promises.writeFile(artifactFile, JSON.stringify(artifact, null, 2));
    } catch {
      // Diagnostic write failure is non-fatal.
    }
    return { status: 'CLEANUP_FAILED', path: handle.profileDir ?? '' };
  }
}

export async function launchTwoBrowserProcesses(
  hostFixturePath: string,
  participantFixturePath: string,
  group: ProcessGroup = 'flag-permissive'
): Promise<{ host: BrowserHandle; participant: BrowserHandle }> {
  const [host, participant] = await Promise.all([
    launchBrowserProcess(hostFixturePath, group),
    launchBrowserProcess(participantFixturePath, group),
  ]);
  return { host, participant };
}

export async function closeAllBrowserProcesses(handles: BrowserHandle[]): Promise<void> {
  const results = await Promise.allSettled(handles.map(h => closeBrowserProcess(h)));
  for (const result of results) {
    if (result.status === 'fulfilled' && result.value.status === 'CLEANUP_FAILED') {
      console.error(`[teardown] CLEANUP_FAILED: ${result.value.path}`);
    }
  }
}
