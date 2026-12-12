'use strict';
/**
 * livekitConfig.test.js — Unit tests for backend/src/config/livekitConfig.js
 * ─────────────────────────────────────────────────────────────────────────────
 * LK-007 Phase 6A: covers validateLiveKitUrl (dev + prod profiles) and
 * createRoomServiceClient (env-var factory).
 *
 * NOTE: Do NOT call jest.mock('livekit-server-sdk') here.
 * jest.unit.config.js maps livekit-server-sdk → __mocks__/livekit-server-sdk.js
 * (MockRoomServiceClient) automatically.  A jest.mock() call in this file
 * would be silently overridden by the moduleNameMapper.
 *
 * MockRoomServiceClient stores: this._host, this._apiKey, this._apiSecret
 * (confirmed from backend/src/tests/__mocks__/livekit-server-sdk.js).
 */

const { validateLiveKitUrl, createRoomServiceClient } = require('../../config/livekitConfig');

// ─── validateLiveKitUrl — development profile ────────────────────────────────

describe('validateLiveKitUrl — development profile', () => {
  const opts = { profile: 'development' };

  test('ws://localhost:7880 is valid', () => {
    expect(validateLiveKitUrl('ws://localhost:7880', opts)).toEqual({ valid: true });
  });

  test('ws://127.0.0.1:7880 is valid', () => {
    expect(validateLiveKitUrl('ws://127.0.0.1:7880', opts)).toEqual({ valid: true });
  });

  test('empty string is invalid', () => {
    const result = validateLiveKitUrl('', opts);
    expect(result.valid).toBe(false);
    expect(typeof result.reason).toBe('string');
  });

  test('null is invalid', () => {
    const result = validateLiveKitUrl(null, opts);
    expect(result.valid).toBe(false);
    expect(typeof result.reason).toBe('string');
  });

  test('CHANGE_ME is invalid', () => {
    const result = validateLiveKitUrl('CHANGE_ME', opts);
    expect(result.valid).toBe(false);
    expect(typeof result.reason).toBe('string');
  });

  test('ws://REPLACE_WITH_something is invalid', () => {
    const result = validateLiveKitUrl('ws://REPLACE_WITH_something', opts);
    expect(result.valid).toBe(false);
    expect(typeof result.reason).toBe('string');
  });

  test('ws://example.com is invalid (placeholder pattern)', () => {
    const result = validateLiveKitUrl('ws://example.com', opts);
    expect(result.valid).toBe(false);
    expect(typeof result.reason).toBe('string');
  });

  test('wss://test.livekit.cloud is VALID in dev profile (no Cloud rejection in dev)', () => {
    expect(validateLiveKitUrl('wss://test.livekit.cloud', opts)).toEqual({ valid: true });
  });
});

// ─── validateLiveKitUrl — production profile ─────────────────────────────────

describe('validateLiveKitUrl — production profile', () => {
  const opts = { profile: 'production' };

  test('wss://livekit.yourdomain.com is valid', () => {
    expect(validateLiveKitUrl('wss://livekit.yourdomain.com', opts)).toEqual({ valid: true });
  });

  test('wss://test.livekit.cloud is invalid (Cloud suffix rejection)', () => {
    const result = validateLiveKitUrl('wss://test.livekit.cloud', opts);
    expect(result.valid).toBe(false);
    expect(typeof result.reason).toBe('string');
  });

  test('wss://HALQA.LIVEKIT.CLOUD is invalid (case-insensitive Cloud rejection)', () => {
    const result = validateLiveKitUrl('wss://HALQA.LIVEKIT.CLOUD', opts);
    expect(result.valid).toBe(false);
    expect(typeof result.reason).toBe('string');
  });

  test('http://localhost:7880 is invalid in production (wrong scheme)', () => {
    const result = validateLiveKitUrl('http://localhost:7880', opts);
    expect(result.valid).toBe(false);
    expect(typeof result.reason).toBe('string');
  });

  test('empty string is invalid in production', () => {
    const result = validateLiveKitUrl('', opts);
    expect(result.valid).toBe(false);
    expect(typeof result.reason).toBe('string');
  });
});

// ─── createRoomServiceClient ──────────────────────────────────────────────────

describe('createRoomServiceClient', () => {
  let savedEnv;

  beforeEach(() => {
    savedEnv = {
      LIVEKIT_URL: process.env.LIVEKIT_URL,
      LIVEKIT_API_KEY: process.env.LIVEKIT_API_KEY,
      LIVEKIT_API_SECRET: process.env.LIVEKIT_API_SECRET,
    };
    // Clear before each test so we control the state.
    delete process.env.LIVEKIT_URL;
    delete process.env.LIVEKIT_API_KEY;
    delete process.env.LIVEKIT_API_SECRET;
  });

  afterEach(() => {
    if (savedEnv.LIVEKIT_URL !== undefined) {
      process.env.LIVEKIT_URL = savedEnv.LIVEKIT_URL;
    } else {
      delete process.env.LIVEKIT_URL;
    }
    if (savedEnv.LIVEKIT_API_KEY !== undefined) {
      process.env.LIVEKIT_API_KEY = savedEnv.LIVEKIT_API_KEY;
    } else {
      delete process.env.LIVEKIT_API_KEY;
    }
    if (savedEnv.LIVEKIT_API_SECRET !== undefined) {
      process.env.LIVEKIT_API_SECRET = savedEnv.LIVEKIT_API_SECRET;
    } else {
      delete process.env.LIVEKIT_API_SECRET;
    }
  });

  test('returns non-null client when all 3 env vars are set', () => {
    process.env.LIVEKIT_URL = 'wss://livekit.yourdomain.com';
    process.env.LIVEKIT_API_KEY = 'testkey';
    process.env.LIVEKIT_API_SECRET = 'testsecret';

    const client = createRoomServiceClient();
    expect(client).not.toBeNull();
  });

  test('client._host equals normalized URL and client._apiKey equals key', () => {
    process.env.LIVEKIT_URL = 'wss://livekit.yourdomain.com';
    process.env.LIVEKIT_API_KEY = 'mykey';
    process.env.LIVEKIT_API_SECRET = 'mysecret';

    const client = createRoomServiceClient();
    expect(client._host).toBe('https://livekit.yourdomain.com');
    expect(client._apiKey).toBe('mykey');
  });

  test('returns null when LIVEKIT_URL is absent', () => {
    process.env.LIVEKIT_API_KEY = 'key';
    process.env.LIVEKIT_API_SECRET = 'secret';
    // LIVEKIT_URL not set
    expect(createRoomServiceClient()).toBeNull();
  });

  test('returns null when LIVEKIT_API_KEY is absent', () => {
    process.env.LIVEKIT_URL = 'wss://livekit.yourdomain.com';
    process.env.LIVEKIT_API_SECRET = 'secret';
    // LIVEKIT_API_KEY not set
    expect(createRoomServiceClient()).toBeNull();
  });

  test('ws://localhost:7880 → client._host === "http://localhost:7880"', () => {
    process.env.LIVEKIT_URL = 'ws://localhost:7880';
    process.env.LIVEKIT_API_KEY = 'devkey';
    process.env.LIVEKIT_API_SECRET = 'secret';

    const client = createRoomServiceClient();
    expect(client._host).toBe('http://localhost:7880');
  });

  test('wss://yourdomain.com → client._host === "https://yourdomain.com"', () => {
    process.env.LIVEKIT_URL = 'wss://yourdomain.com';
    process.env.LIVEKIT_API_KEY = 'prodkey';
    process.env.LIVEKIT_API_SECRET = 'prodsecret';

    const client = createRoomServiceClient();
    expect(client._host).toBe('https://yourdomain.com');
  });

  test('client stores _apiSecret (not _secret)', () => {
    process.env.LIVEKIT_URL = 'wss://livekit.yourdomain.com';
    process.env.LIVEKIT_API_KEY = 'k';
    process.env.LIVEKIT_API_SECRET = 'sec';

    const client = createRoomServiceClient();
    // MockRoomServiceClient stores apiSecret as _apiSecret (see __mocks__/livekit-server-sdk.js).
    expect(client._apiSecret).toBe('sec');
    // _secret is NOT a property on MockRoomServiceClient.
    expect(client._secret).toBeUndefined();
  });
});
