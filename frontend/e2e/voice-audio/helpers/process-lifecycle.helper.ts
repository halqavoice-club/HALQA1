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

  const context = await chromium.launchPersistentContext(profileDir, {
    args,
    ignoreDefaultArgs: ['--mute-audio'],
    baseURL: BASE_URL,
    permissions: ['microphone'],
  });

  const page = await context.newPage();

  return { browser: context, context, page, profileDir };
}

const CLEANUP_ARTIFACTS_DIR =
  process.env.AUDIO_E2E_ARTIFACTS_DIR ||
  path.join(process.cwd(), 'test-results', 'audio', 'cleanup-failures');

/**
 * closeBrowserProcess — Phase 6 R5 / AUTH-2
 *
 * Closes the browser context and removes the ephemeral profile directory using
 * async filesystem operations with bounded retries for Windows EPERM/EBUSY errors.
 *
 * Returns VERIFIED_CLEAN when the directory is confirmed removed, or
 * CLEANUP_FAILED when it still exists after all retries. Never throws —
 * test results are always preserved regardless of cleanup outcome.
 *
 * Retry behaviour: 10 attempts × 1000 ms intervals.
 * Retryable errors: EPERM, EBUSY, ENOTEMPTY (Windows file-lock transients).
 */
export async function closeBrowserProcess(
  handle: BrowserHandle
): Promise<{ status: 'VERIFIED_CLEAN' | 'CLEANUP_FAILED'; path: string }> {
  // Close page and context first; give the OS time to release file handles.
  await handle.page.close().catch(() => {});
  await handle.context.close().catch(() => {});

  const profileDir = handle.profileDir;

  if (!profileDir) {
    return { status: 'VERIFIED_CLEAN', path: '' };
  }

  const MAX_RETRIES = 10;
  const RETRY_INTERVAL_MS = 1000;
  const RETRYABLE = new Set(['EPERM', 'EBUSY', 'ENOTEMPTY']);

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      await fs.promises.rm(profileDir, { recursive: true, force: true });
      // Verify the directory is actually gone.
      try {
        await fs.promises.access(profileDir);
        // Directory still exists — treat as retryable if attempts remain.
      } catch {
        // access() threw ENOENT — directory is gone.
        return { status: 'VERIFIED_CLEAN', path: profileDir };
      }
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (!RETRYABLE.has(code ?? '')) {
        // Non-retryable error — stop immediately.
        break;
      }
    }

    if (attempt < MAX_RETRIES) {
      await new Promise<void>((resolve) => setTimeout(resolve, RETRY_INTERVAL_MS));
    }
  }

  // Final check after all retries exhausted.
  let stillExists = false;
  try {
    await fs.promises.access(profileDir);
    stillExists = true;
  } catch {
    return { status: 'VERIFIED_CLEAN', path: profileDir };
  }

  if (stillExists) {
    // Write diagnostic artifact — do not throw.
    try {
      await fs.promises.mkdir(CLEANUP_ARTIFACTS_DIR, { recursive: true });
      const artifactName = `cleanup-failure-${Date.now()}-${path.basename(profileDir)}.json`;
      const artifactPath = path.join(CLEANUP_ARTIFACTS_DIR, artifactName);
      await fs.promises.writeFile(
        artifactPath,
        JSON.stringify(
          {
            profileDir,
            retriesAttempted: MAX_RETRIES,
            timestamp: new Date().toISOString(),
            pid: process.pid,
          },
          null,
          2
        )
      );
    } catch {
      // Diagnostic write failure is non-fatal.
    }
    return { status: 'CLEANUP_FAILED', path: profileDir };
  }

  return { status: 'VERIFIED_CLEAN', path: profileDir };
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
