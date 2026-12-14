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

  /* Serial execution — each spec launches two OS-level Chromium processes */
  fullyParallel: false,
  workers:       1,

  /* retries: 0 is load-bearing — the two-process audio tests are not idempotent */
  retries: 0,

  /* Forbid test.only in CI */
  forbidOnly: !!process.env.CI,

  /* Per-test timeout — audio analysis windows can run up to 60 s */
  timeout: process.env.CI ? 120000 : 90000,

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
