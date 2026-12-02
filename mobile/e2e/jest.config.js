/**
 * e2e/jest.config.js — Jest configuration for Detox E2E tests
 * Used by .detoxrc.js testRunner.args.config
 */

/** @type {import('@jest/types').Config.InitialOptions} */
module.exports = {
  rootDir: '..',
  testMatch: ['<rootDir>/e2e/**/*.e2e.ts'],
  testTimeout: 120000,
  maxWorkers: 1,
  globalSetup: 'detox/runners/jest/globalSetup',
  globalTeardown: 'detox/runners/jest/globalTeardown',
  reporters: ['detox/runners/jest/reporter'],
  testEnvironment: 'detox/runners/jest/testEnvironment',
  verbose: true,
  transform: {
    '^.+\\.tsx?$': [
      'ts-jest',
      {
        tsconfig: {
          // Detox specs run in Node; use commonjs modules.
          module: 'commonjs',
          target: 'es2019',
          strict: true,
          skipLibCheck: true,
        },
      },
    ],
  },
};
