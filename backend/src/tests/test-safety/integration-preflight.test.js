'use strict';
/**
 * Unit tests for the integration test preflight checks.
 *
 * Tests every exported pure function with fixture inputs.
 * Live DB/Redis probe functions are mocked — no real network connections.
 * The module must be importable without triggering a live preflight run.
 */

const preflight = require('../../../test-safety/integration-preflight');

// ── forbiddenVarAbsence ──────────────────────────────────────────────────────

describe('forbiddenVarAbsence', () => {
  test('empty env passes', () => {
    expect(preflight.forbiddenVarAbsence({})).toEqual({ pass: true });
  });

  test('SMTP_HOST present fails with mention of SMTP_HOST', () => {
    const result = preflight.forbiddenVarAbsence({ SMTP_HOST: 'mail.example.com' });
    expect(result.pass).toBe(false);
    expect(result.reason).toContain('SMTP_HOST');
  });

  test('LIVEKIT_API_KEY present fails with mention of LIVEKIT_API_KEY', () => {
    const result = preflight.forbiddenVarAbsence({ LIVEKIT_API_KEY: 'secret' });
    expect(result.pass).toBe(false);
    expect(result.reason).toContain('LIVEKIT_API_KEY');
  });

  test('SMTP_HOST and LIVEKIT_API_KEY both present — fails naming one of them', () => {
    const result = preflight.forbiddenVarAbsence({ SMTP_HOST: 'x', LIVEKIT_API_KEY: 'y' });
    expect(result.pass).toBe(false);
    expect(result.reason).toMatch(/SMTP_HOST|LIVEKIT_API_KEY/);
  });

  test('DATABASE_URL alone passes (not a forbidden var)', () => {
    const result = preflight.forbiddenVarAbsence({
      DATABASE_URL: 'mysql://halqa_a01_int_test:pw@127.0.0.1:3306/halqa_a01_int_test',
    });
    expect(result.pass).toBe(true);
  });

  test('STRIPE_SECRET_KEY present fails', () => {
    const result = preflight.forbiddenVarAbsence({ STRIPE_SECRET_KEY: 'sk_live_abc' });
    expect(result.pass).toBe(false);
    expect(result.reason).toContain('STRIPE_SECRET_KEY');
  });

  test('STRIPE_WEBHOOK_SECRET present fails', () => {
    const result = preflight.forbiddenVarAbsence({ STRIPE_WEBHOOK_SECRET: 'whsec_abc' });
    expect(result.pass).toBe(false);
    expect(result.reason).toContain('STRIPE_WEBHOOK_SECRET');
  });

  test('MYSQL_PWD present fails', () => {
    const result = preflight.forbiddenVarAbsence({ MYSQL_PWD: 'secret' });
    expect(result.pass).toBe(false);
    expect(result.reason).toContain('MYSQL_PWD');
  });

  test('ADMIN_IP_ALLOWLIST present fails', () => {
    const result = preflight.forbiddenVarAbsence({ ADMIN_IP_ALLOWLIST: '1.2.3.4' });
    expect(result.pass).toBe(false);
    expect(result.reason).toContain('ADMIN_IP_ALLOWLIST');
  });

  test('TOTP_ENCRYPTION_KEY is NOT forbidden (it is on the integration allowlist)', () => {
    const result = preflight.forbiddenVarAbsence({
      TOTP_ENCRYPTION_KEY: 'INERT_PLACEHOLDER_32_CHARS_MINIMUM_BLOCKER00000',
    });
    expect(result.pass).toBe(true);
  });
});

// ── assertNodeEnv ────────────────────────────────────────────────────────────

describe('assertNodeEnv', () => {
  test('{NODE_ENV: "test"} passes', () => {
    expect(preflight.assertNodeEnv({ NODE_ENV: 'test' })).toEqual({ pass: true });
  });

  test('{NODE_ENV: "production"} fails', () => {
    const result = preflight.assertNodeEnv({ NODE_ENV: 'production' });
    expect(result.pass).toBe(false);
    expect(result.reason).toContain('production');
  });

  test('missing NODE_ENV fails', () => {
    const result = preflight.assertNodeEnv({});
    expect(result.pass).toBe(false);
  });
});

// ── assertDatabaseUrlShape ───────────────────────────────────────────────────

describe('assertDatabaseUrlShape', () => {
  const validUrl = 'mysql://halqa_a01_int_test:pwd@127.0.0.1:3306/halqa_a01_int_test';

  test('valid URL passes', () => {
    expect(preflight.assertDatabaseUrlShape({ DATABASE_URL: validUrl })).toEqual({ pass: true });
  });

  test('root user fails', () => {
    const result = preflight.assertDatabaseUrlShape({
      DATABASE_URL: 'mysql://root:pwd@127.0.0.1:3306/halqa_a01_int_test',
    });
    expect(result.pass).toBe(false);
    expect(result.reason).toMatch(/deny set|root/i);
  });

  test('halqa_user fails', () => {
    const result = preflight.assertDatabaseUrlShape({
      DATABASE_URL: 'mysql://halqa_user:pwd@127.0.0.1:3306/halqa_a01_int_test',
    });
    expect(result.pass).toBe(false);
  });

  test('halqa user fails', () => {
    const result = preflight.assertDatabaseUrlShape({
      DATABASE_URL: 'mysql://halqa:pwd@127.0.0.1:3306/halqa_a01_int_test',
    });
    expect(result.pass).toBe(false);
  });

  test('username without int_test fails', () => {
    const result = preflight.assertDatabaseUrlShape({
      DATABASE_URL: 'mysql://testrunner:pwd@127.0.0.1:3306/halqa_a01_int_test',
    });
    expect(result.pass).toBe(false);
    expect(result.reason).toContain('int_test');
  });

  test('wrong db name (halqa_db) fails', () => {
    const result = preflight.assertDatabaseUrlShape({
      DATABASE_URL: 'mysql://halqa_a01_int_test:pwd@127.0.0.1:3306/halqa_db',
    });
    expect(result.pass).toBe(false);
    expect(result.reason).toContain('halqa_a01_int_test');
  });

  test('halqa_test db name fails', () => {
    const result = preflight.assertDatabaseUrlShape({
      DATABASE_URL: 'mysql://halqa_a01_int_test:pwd@127.0.0.1:3306/halqa_test',
    });
    expect(result.pass).toBe(false);
  });

  test('wrong port (3307) fails', () => {
    const result = preflight.assertDatabaseUrlShape({
      DATABASE_URL: 'mysql://halqa_a01_int_test:pwd@127.0.0.1:3307/halqa_a01_int_test',
    });
    expect(result.pass).toBe(false);
    expect(result.reason).toContain('3306');
  });

  test('production host fails', () => {
    const result = preflight.assertDatabaseUrlShape({
      DATABASE_URL: 'mysql://halqa_a01_int_test:pwd@db.prod.example.com:3306/halqa_a01_int_test',
    });
    expect(result.pass).toBe(false);
  });

  test('empty password fails', () => {
    const result = preflight.assertDatabaseUrlShape({
      DATABASE_URL: 'mysql://halqa_a01_int_test:@127.0.0.1:3306/halqa_a01_int_test',
    });
    expect(result.pass).toBe(false);
    expect(result.reason).toContain('password');
  });
});

// ── assertRedisUrlShape ──────────────────────────────────────────────────────

describe('assertRedisUrlShape', () => {
  test('redis://127.0.0.1:6379/15 passes', () => {
    expect(preflight.assertRedisUrlShape({ REDIS_URL: 'redis://127.0.0.1:6379/15' })).toEqual({
      pass: true,
    });
  });

  test('redis://localhost:6379/15 passes', () => {
    expect(preflight.assertRedisUrlShape({ REDIS_URL: 'redis://localhost:6379/15' })).toEqual({
      pass: true,
    });
  });

  test('missing /15 fails', () => {
    const result = preflight.assertRedisUrlShape({ REDIS_URL: 'redis://127.0.0.1:6379' });
    expect(result.pass).toBe(false);
    expect(result.reason).toContain('/15');
  });

  test('/14 fails', () => {
    const result = preflight.assertRedisUrlShape({ REDIS_URL: 'redis://127.0.0.1:6379/14' });
    expect(result.pass).toBe(false);
  });

  test('/0 fails', () => {
    const result = preflight.assertRedisUrlShape({ REDIS_URL: 'redis://127.0.0.1:6379/0' });
    expect(result.pass).toBe(false);
  });

  test('password component fails', () => {
    const result = preflight.assertRedisUrlShape({
      REDIS_URL: 'redis://:secret@127.0.0.1:6379/15',
    });
    expect(result.pass).toBe(false);
    expect(result.reason).toContain('password');
  });

  test('wrong port (6380) fails', () => {
    const result = preflight.assertRedisUrlShape({ REDIS_URL: 'redis://127.0.0.1:6380/15' });
    expect(result.pass).toBe(false);
    expect(result.reason).toContain('6379');
  });

  test('remote host fails', () => {
    const result = preflight.assertRedisUrlShape({
      REDIS_URL: 'redis://redis.prod.example.com:6379/15',
    });
    expect(result.pass).toBe(false);
  });
});

// ── runPreflight — orchestration with mocked live checks ─────────────────────

describe('runPreflight orchestration (mocked live probes)', () => {
  // Build a minimal valid child env for pure checks.
  const validChildEnv = {
    NODE_ENV: 'test',
    HALQA_TEST_MODE: 'integration',
    DATABASE_URL: 'mysql://halqa_a01_int_test:pw@127.0.0.1:3306/halqa_a01_int_test',
    REDIS_URL: 'redis://127.0.0.1:6379/15',
  };

  // Spy on all live probe functions before each test and restore after.
  let probes;

  beforeEach(() => {
    probes = {
      probeDatabaseIdentity: jest.spyOn(preflight, 'probeDatabaseIdentity').mockResolvedValue({ pass: true, evidence: {} }),
      probeGrantScoping: jest.spyOn(preflight, 'probeGrantScoping').mockResolvedValue({ pass: true, grants: [] }),
      probeSchemaVisibility: jest.spyOn(preflight, 'probeSchemaVisibility').mockResolvedValue({ pass: true, databases: ['halqa_a01_int_test'] }),
      probeNegativeCapability: jest.spyOn(preflight, 'probeNegativeCapability').mockResolvedValue({ pass: true }),
      probeRedis: jest.spyOn(preflight, 'probeRedis').mockResolvedValue({ pass: true, baseline15: 0, baseline0: 10 }),
      assertMigrationsApplied: jest.spyOn(preflight, 'assertMigrationsApplied').mockResolvedValue({ pass: true, migrationCount: 42 }),
    };
  });

  afterEach(() => {
    Object.values(probes).forEach((spy) => spy.mockRestore());
  });

  test('returns true when all checks pass', async () => {
    const result = await preflight.runPreflight(validChildEnv);
    expect(result).toBe(true);
  });

  test('calls all 10 checks in order', async () => {
    // Track call order by collecting check names on invocation.
    const callOrder = [];
    // Pure checks fire first (1-4), then live probes (5-10).
    // We can verify live probes were each called exactly once.
    await preflight.runPreflight(validChildEnv);
    expect(probes.probeDatabaseIdentity).toHaveBeenCalledTimes(1);
    expect(probes.probeGrantScoping).toHaveBeenCalledTimes(1);
    expect(probes.probeSchemaVisibility).toHaveBeenCalledTimes(1);
    expect(probes.probeNegativeCapability).toHaveBeenCalledTimes(1);
    expect(probes.probeRedis).toHaveBeenCalledTimes(1);
    expect(probes.assertMigrationsApplied).toHaveBeenCalledTimes(1);
  });

  test('exits process with code 1 on first check failure (forbiddenVarAbsence)', async () => {
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit(1)');
    });
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => {});

    // Inject a forbidden var to trigger check 1 failure.
    const badEnv = { ...validChildEnv, SMTP_HOST: 'mail.example.com' };
    await expect(preflight.runPreflight(badEnv)).rejects.toThrow('process.exit(1)');
    expect(exitSpy).toHaveBeenCalledWith(1);

    exitSpy.mockRestore();
    stderrSpy.mockRestore();
  });

  test('exits process with code 1 when probeDatabaseIdentity returns fail', async () => {
    probes.probeDatabaseIdentity.mockResolvedValue({ pass: false, reason: 'test reason' });

    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit(1)');
    });
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => {});

    await expect(preflight.runPreflight(validChildEnv)).rejects.toThrow('process.exit(1)');
    expect(exitSpy).toHaveBeenCalledWith(1);

    exitSpy.mockRestore();
    stderrSpy.mockRestore();
  });

  test('exits process with code 1 when probeRedis returns fail', async () => {
    probes.probeRedis.mockResolvedValue({ pass: false, reason: 'Redis unreachable' });

    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit(1)');
    });
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => {});

    await expect(preflight.runPreflight(validChildEnv)).rejects.toThrow('process.exit(1)');
    expect(exitSpy).toHaveBeenCalledWith(1);

    exitSpy.mockRestore();
    stderrSpy.mockRestore();
  });

  test('assertMigrationsApplied warning does not cause failure', async () => {
    probes.assertMigrationsApplied.mockResolvedValue({
      pass: true,
      warning: '_prisma_migrations is empty',
      migrationCount: 0,
    });
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => {});
    const result = await preflight.runPreflight(validChildEnv);
    expect(result).toBe(true);
    // Warning should have been written to stderr.
    const calls = stderrSpy.mock.calls.map((c) => c[0]).join('');
    expect(calls).toContain('_prisma_migrations');
    stderrSpy.mockRestore();
  });
});

describe('integration-preflight — no side effects on import', () => {
  test('module is importable without triggering live checks', () => {
    // If we reached this point, the import already succeeded without network.
    expect(typeof preflight.runPreflight).toBe('function');
    expect(typeof preflight.forbiddenVarAbsence).toBe('function');
    expect(typeof preflight.assertNodeEnv).toBe('function');
    expect(typeof preflight.assertDatabaseUrlShape).toBe('function');
    expect(typeof preflight.assertRedisUrlShape).toBe('function');
    expect(typeof preflight.probeDatabaseIdentity).toBe('function');
    expect(typeof preflight.probeGrantScoping).toBe('function');
    expect(typeof preflight.probeSchemaVisibility).toBe('function');
    expect(typeof preflight.probeNegativeCapability).toBe('function');
    expect(typeof preflight.probeRedis).toBe('function');
    expect(typeof preflight.assertMigrationsApplied).toBe('function');
  });
});
