'use strict';

/**
 * infisical-integration.test.js
 *
 * Tests for backend/src/utils/infisical.js
 * All tests run without a real Infisical server — the client is mocked.
 */

// Reset module registry before each test so module-level state (_client, InfisicalSDK)
// is fresh. This is required because infisical.js stores _client as a module-level var.
beforeEach(() => {
  jest.resetModules();
  jest.clearAllMocks();
});

afterEach(() => {
  // Clean up any env vars set in individual tests
  delete process.env.INFISICAL_CLIENT_ID;
  delete process.env.INFISICAL_CLIENT_SECRET;
  delete process.env.INFISICAL_PROJECT_ID;
  delete process.env.INFISICAL_ENVIRONMENT;
  delete process.env.INFISICAL_SECRET_PATH;
  delete process.env.JWT_SECRET;
  delete process.env.DATABASE_URL;
  delete process.env.STRIPE_SECRET_KEY;
});

// ─── Helper — load a fresh infisical module with optional mock SDK ────────────

function loadModule(mockSdk = null) {
  if (mockSdk) {
    jest.mock('@infisical/sdk', () => mockSdk, { virtual: true });
  } else {
    // Simulate SDK not installed
    jest.mock('@infisical/sdk', () => { throw new Error('MODULE_NOT_FOUND'); }, { virtual: true });
  }
  return require('../utils/infisical');
}

// ─── Test 1 ──────────────────────────────────────────────────────────────────
test('getSecret() returns process.env value when INFISICAL_CLIENT_ID is not set', async () => {
  delete process.env.INFISICAL_CLIENT_ID;
  process.env.JWT_SECRET = 'test-jwt-secret-value';

  const { getSecret } = loadModule();
  const result = await getSecret('JWT_SECRET');

  expect(result).toBe('test-jwt-secret-value');
});

// ─── Test 2 ──────────────────────────────────────────────────────────────────
test('getSecret() returns process.env fallback when Infisical client throws', async () => {
  process.env.INFISICAL_CLIENT_ID = 'fake-client-id';
  process.env.INFISICAL_PROJECT_ID = 'fake-project-id';
  process.env.JWT_SECRET = 'fallback-value';

  const mockGetSecret = jest.fn().mockRejectedValue(new Error('Network timeout'));
  const mockSdk = {
    InfisicalClient: jest.fn().mockImplementation(() => ({
      auth: () => ({ universalAuth: { login: jest.fn().mockResolvedValue({}) } }),
      secrets: () => ({ getSecret: mockGetSecret }),
    })),
  };

  const { initializeInfisical, getSecret } = loadModule(mockSdk);

  // Set secret before init so _client is set
  process.env.INFISICAL_CLIENT_SECRET = 'fake-secret';
  await initializeInfisical();

  const result = await getSecret('JWT_SECRET');
  expect(result).toBe('fallback-value');
});

// ─── Test 3 ──────────────────────────────────────────────────────────────────
test('getSecret() does not log the secret value, only the name', async () => {
  process.env.INFISICAL_CLIENT_ID = 'fake-client-id';
  process.env.INFISICAL_PROJECT_ID = 'fake-project-id';
  process.env.INFISICAL_CLIENT_SECRET = 'fake-secret';
  process.env.JWT_SECRET = 'super-secret-value-do-not-log';

  const mockGetSecret = jest.fn().mockRejectedValue(new Error('Infisical down'));
  const mockSdk = {
    InfisicalClient: jest.fn().mockImplementation(() => ({
      auth: () => ({ universalAuth: { login: jest.fn().mockResolvedValue({}) } }),
      secrets: () => ({ getSecret: mockGetSecret }),
    })),
  };

  const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const { initializeInfisical, getSecret } = loadModule(mockSdk);
  await initializeInfisical();
  await getSecret('JWT_SECRET');

  // The secret VALUE must never appear in any log call
  for (const call of warnSpy.mock.calls) {
    const logLine = call.join(' ');
    expect(logLine).not.toContain('super-secret-value-do-not-log');
    // The name IS allowed to appear
    expect(logLine).toContain('JWT_SECRET');
  }

  warnSpy.mockRestore();
});

// ─── Test 4 ──────────────────────────────────────────────────────────────────
test('validateCriticalSecrets() throws when JWT_SECRET is missing in production mode', async () => {
  const savedNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  delete process.env.INFISICAL_CLIENT_ID; // use process.env path
  delete process.env.JWT_SECRET;
  process.env.DATABASE_URL = 'mysql://root@localhost/test';
  process.env.STRIPE_SECRET_KEY = 'sk_test_placeholder';

  const { validateCriticalSecrets } = loadModule();

  await expect(validateCriticalSecrets()).rejects.toThrow('JWT_SECRET');

  process.env.NODE_ENV = savedNodeEnv;
});

// ─── Test 5 ──────────────────────────────────────────────────────────────────
test('validateCriticalSecrets() throws when DATABASE_URL is missing in production mode', async () => {
  const savedNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  delete process.env.INFISICAL_CLIENT_ID;
  process.env.JWT_SECRET = 'some-secret';
  delete process.env.DATABASE_URL;
  process.env.STRIPE_SECRET_KEY = 'sk_test_placeholder';

  const { validateCriticalSecrets } = loadModule();

  await expect(validateCriticalSecrets()).rejects.toThrow('DATABASE_URL');

  process.env.NODE_ENV = savedNodeEnv;
});

// ─── Test 6 ──────────────────────────────────────────────────────────────────
test('validateCriticalSecrets() throws when STRIPE_SECRET_KEY is missing in production mode', async () => {
  const savedNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  delete process.env.INFISICAL_CLIENT_ID;
  process.env.JWT_SECRET = 'some-secret';
  process.env.DATABASE_URL = 'mysql://root@localhost/test';
  delete process.env.STRIPE_SECRET_KEY;

  const { validateCriticalSecrets } = loadModule();

  await expect(validateCriticalSecrets()).rejects.toThrow('STRIPE_SECRET_KEY');

  process.env.NODE_ENV = savedNodeEnv;
});

// ─── Test 7 ──────────────────────────────────────────────────────────────────
test('validateCriticalSecrets() does NOT throw in development mode when secrets are missing', async () => {
  const savedNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'development';
  delete process.env.INFISICAL_CLIENT_ID;
  delete process.env.JWT_SECRET;
  delete process.env.DATABASE_URL;
  delete process.env.STRIPE_SECRET_KEY;

  jest.spyOn(console, 'warn').mockImplementation(() => {});
  const { validateCriticalSecrets } = loadModule();

  // Must not throw
  await expect(validateCriticalSecrets()).resolves.toBeUndefined();

  jest.restoreAllMocks();
  process.env.NODE_ENV = savedNodeEnv;
});

// ─── Test 8 ──────────────────────────────────────────────────────────────────
test('getSecret() returns undefined gracefully when secret not in process.env and Infisical unreachable', async () => {
  process.env.INFISICAL_CLIENT_ID = 'fake-client-id';
  process.env.INFISICAL_PROJECT_ID = 'fake-project-id';
  process.env.INFISICAL_CLIENT_SECRET = 'fake-secret';
  // Secret NOT in process.env either
  delete process.env.NONEXISTENT_SECRET;

  const mockGetSecret = jest.fn().mockRejectedValue(new Error('Connection refused'));
  const mockSdk = {
    InfisicalClient: jest.fn().mockImplementation(() => ({
      auth: () => ({ universalAuth: { login: jest.fn().mockResolvedValue({}) } }),
      secrets: () => ({ getSecret: mockGetSecret }),
    })),
  };

  jest.spyOn(console, 'warn').mockImplementation(() => {});
  const { initializeInfisical, getSecret } = loadModule(mockSdk);
  await initializeInfisical();

  const result = await getSecret('NONEXISTENT_SECRET');
  expect(result).toBeUndefined();

  jest.restoreAllMocks();
});
