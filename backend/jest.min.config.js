'use strict';
module.exports = {
  testEnvironment: 'node',
  setupFiles: ['<rootDir>/test-safety/jest-unit.setup.js'],
  setupFilesAfterFramework: ['<rootDir>/test-safety/prisma-client-unit-guard.setup.js'],
  clearMocks: true,
  moduleNameMapper: {
    '@opentelemetry/instrumentation-prisma': '<rootDir>/src/tests/__mocks__/otel-prisma.js',
    '@opentelemetry/instrumentation-redis': '<rootDir>/src/tests/__mocks__/otel-redis.js',
    '^livekit-server-sdk\$': '<rootDir>/src/tests/__mocks__/livekit-server-sdk.js',
    '^file-type\$': '<rootDir>/src/tests/__mocks__/file-type.js',
  },
  transformIgnorePatterns: ['node_modules/(?!(livekit-server-sdk|@livekit)/)'],
  testTimeout: 30000,
};
