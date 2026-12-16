/**
 * playwright.audio.config.ts — Phase 6 / N-21
 *
 * Suite-local Playwright config for the audio E2E suite.
 * Invoked via: npm run test:e2e:audio
 *
 * Key design decisions per 08-authorization-package.md §4.1 N-21:
 *   - testDir: './e2e/voice-audio'  (separate from the existing './e2e' testDir)
 *   - workers: 1, fullyParallel: false  (two-process tests require serial execution)
 *   - retries: 0  (load-bearing: overrides base config's CI retries:2)
 *   - Chromium only
 *   - Artifact/tracing dirs distinct from the base report
 */

import { defineConfig, devices } from '@playwright/test';
import * as path from 'path';

const baseUrl = process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:3000';

export default defineConfig({
  testDir: './e2e/voice-audio',

  // AUTH-R7-002 Part 2: suite-level reconciliation of test-owned stale Voice
  // Club state after every run — runs even when Worker kills bypass per-test
  // finally blocks. Idempotent, UPDATE-only, scoped to the audio-E2E seed
  // users and 'HALQA Audio E2E %' room titles; requires TEST_DB_PASSWORD in
  // the environment (fail-fast; passed to the mysql CLI via MYSQL_PWD).
  globalTeardown: './e2e/voice-audio/globalTeardown.ts',

  /* Serial execution — each spec launches two OS-level Chromium processes */
  fullyParallel: false,
  workers:       1,

  /* retries: 0 is load-bearing — the two-process audio tests are not idempotent */
  retries: 0,

  /* Forbid test.only in CI */
  forbidOnly: !!process.env.CI,

  /* Per-test timeout — AUTH-R7-001: raised from 120 s (CI) / 90 s (local) to 300 s.
   * Root cause: two-browser auth setup (loginViaBrowser×2 + waitForAuthReady×2) has
   * a realistic worst-case of 180–200 s and an arithmetic worst-case of 356 s on
   * Windows under resource contention. The previous 120 s limit caused Worker kills
   * that bypassed finally blocks, leaving stale DB state and profile directories.
   * Evidence: Rerun 6 Gate 7B participant login = 43.1 s for one browser; timing
   * arithmetic from auth.helper.ts source: loginViaBrowser up to 90 s + waitForAuthReady
   * up to 80 s = 170 s per concurrent pair. The CI conditional is removed because CI
   * does not run faster for this suite (same live backend, LiveKit, two Chromium procs).
   * See rerun7-engineering/report.md §2A for full timing analysis. */
  timeout: 300000,

  reporter: process.env.CI ? 'github' : 'html',

  use: {
    baseURL:     baseUrl,
    trace:       'on-first-retry',
    screenshot:  'only-on-failure',
    actionTimeout:     30000,
    navigationTimeout: 45000,
  },

  /* Output directories — distinct from the base playwright-report/ */
  outputDir: './test-results/audio',

  projects: [
    {
      name: 'chromium-audio',
      use: {
        ...devices['Desktop Chrome'],
        // Note: per-test browser launch args are set in process-lifecycle.helper.ts
        // (--use-fake-device-for-media-stream, --use-file-for-fake-audio-capture, etc.)
        // The playwright.audio.config.ts project does not set them here because each
        // spec uses process-lifecycle.helper.ts to launch independent chromium.launch()
        // calls with per-process fixture files.
      },
    },
  ],

  /* HTML report directory */
  reporter: [
    ['html', { outputFolder: path.join(__dirname, 'playwright.audio-report'), open: 'never' }],
    ['list'],
  ],
});
