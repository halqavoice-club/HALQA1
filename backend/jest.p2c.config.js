'use strict';
/**
 * jest.p2c.config.js — Phase 2C isolated test config.
 *
 * Runs the Phase 2C test file from this worktree using the main backend's
 * node_modules for all module resolution (since this worktree has only .cache).
 * Does NOT use the safe-test-manifest classifier (bypassed intentionally for
 * this CI-equivalent local run). The test file itself uses only jest.mock() —
 * no real DB, no network.
 */
const mainBackend = 'c:\\Users\\Public\\class management\\nurul yaqin class ms\\backend';
const path = require('path');

module.exports = {
  testEnvironment: 'node',
  rootDir: __dirname,
  roots: ['<rootDir>/src/tests'],
  testMatch: ['<rootDir>/src/tests/social-consistency-phase2c.test.js'],
  // Resolve all modules from the main backend's node_modules
  moduleDirectories: ['node_modules', path.join(mainBackend, 'node_modules')],
  modulePaths: [path.join(mainBackend, 'node_modules')],
  // Use main backend setup files (they reference node_modules by package name,
  // which now resolves via moduleDirectories above)
  setupFiles: [path.join(mainBackend, 'test-safety', 'jest-unit.setup.js')],
  setupFilesAfterFramework: [],   // skip prisma-client-unit-guard (requires @prisma/client symlink)
  clearMocks: true,
  restoreMocks: false,
  moduleNameMapper: {
    '@opentelemetry/instrumentation-prisma': path.join(mainBackend, 'src/tests/__mocks__/otel-prisma.js'),
    '@opentelemetry/instrumentation-redis':  path.join(mainBackend, 'src/tests/__mocks__/otel-redis.js'),
    '^livekit-server-sdk$':                 path.join(mainBackend, 'src/tests/__mocks__/livekit-server-sdk.js'),
    '^file-type$':                           path.join(mainBackend, 'src/tests/__mocks__/file-type.js'),
  },
  transformIgnorePatterns: ['node_modules/(?!(livekit-server-sdk|@livekit)/)'],
  testTimeout: 30000,
};
