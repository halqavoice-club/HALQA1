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
 *   --user-data-dir=<unique ephemeral dir>
 *   ignoreDefaultArgs: ['--mute-audio']
 *   context permission: microphone
 */

import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import * as crypto from 'crypto';
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';

const BASE_URL = process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:3000';

export type ProcessGroup = 'flag-permissive' | 'autoplay-production' | 'relay-forced';

export interface BrowserHandle {
  browser:  Browser;
  context:  BrowserContext;
  page:     Page;
  profileDir: string;
}

function buildArgs(fixtureAbsPath: string, group: ProcessGroup): string[] {
  const profileDir = path.join(os.tmpdir(), `halqa-audio-e2e-${crypto.randomUUID()}`);
  fs.mkdirSync(profileDir, { recursive: true });

  const base = [
    '--use-fake-device-for-media-stream',
    `--use-file-for-fake-audio-capture=${fixtureAbsPath}`,
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    `--user-data-dir=${profileDir}`,
  ];

  if (group === 'flag-permissive') {
    base.push('--autoplay-policy=no-user-gesture-required');
  }

  if (group === 'relay-forced') {
    base.push('--autoplay-policy=no-user-gesture-required');
    // Firewall-level direct-candidate blocking is the secondary forcing mechanism
    // on the self-hosted runner; the rtcConfig relay-only gate handles the browser side.
  }

  return base;
}

export async function launchBrowserProcess(
  fixtureAbsPath: string,
  group: ProcessGroup = 'flag-permissive'
): Promise<BrowserHandle> {
  const args = buildArgs(fixtureAbsPath, group);

  // Extract profile dir from args for cleanup
  const profileArg = args.find(a => a.startsWith('--user-data-dir='));
  const profileDir = profileArg ? profileArg.replace('--user-data-dir=', '') : '';

  const browser = await chromium.launch({
    args,
    ignoreDefaultArgs: ['--mute-audio'],
  });

  const context = await browser.newContext({
    baseURL: BASE_URL,
    permissions: ['microphone'],
  });

  const page = await context.newPage();

  return { browser, context, page, profileDir };
}

export async function closeBrowserProcess(handle: BrowserHandle): Promise<void> {
  try {
    await handle.page.close().catch(() => {});
    await handle.context.close().catch(() => {});
    await handle.browser.close().catch(() => {});
  } finally {
    // Remove ephemeral profile directory
    if (handle.profileDir && fs.existsSync(handle.profileDir)) {
      fs.rmSync(handle.profileDir, { recursive: true, force: true });
    }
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
  await Promise.allSettled(handles.map(h => closeBrowserProcess(h)));
}
