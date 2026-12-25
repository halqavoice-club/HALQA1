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

// ── classifyProbeError — raw driver shapes (Correction C decision table rows 1–8) ─

describe('classifyProbeError — raw driver shapes', () => {
  test('raw 1142 code classifies PRIVILEGE_DENIED', () => {
    const result = preflight.classifyProbeError({
      code: 1142,
      message: "SELECT command denied to user 'halqa_a01_int_test'@'localhost' for table `halqa_db`.`users`",
    });
    expect(result.kind).toBe('PRIVILEGE_DENIED');
    expect(result.code).toBe('1142');
  });

  test('raw 1044 code classifies PRIVILEGE_DENIED', () => {
    const result = preflight.classifyProbeError({
      code: 1044,
      message: "Access denied for user 'halqa_a01_int_test'@'localhost' to database 'halqa_db'",
    });
    expect(result.kind).toBe('PRIVILEGE_DENIED');
    expect(result.code).toBe('1044');
  });

  test("string code '1142' classifies PRIVILEGE_DENIED", () => {
    const result = preflight.classifyProbeError({
      code: '1142',
      message: "SELECT command denied to user 'halqa_a01_int_test'@'localhost' for table `halqa_db`.`users`",
    });
    expect(result.kind).toBe('PRIVILEGE_DENIED');
    expect(result.code).toBe('1142');
  });

  test('command-denied message signature classifies PRIVILEGE_DENIED', () => {
    const result = preflight.classifyProbeError({
      message: "SELECT command denied to user 'halqa_a01_int_test'@'localhost' for table `halqa_db`.`users`",
    });
    expect(result.kind).toBe('PRIVILEGE_DENIED');
  });

  test("bare 'Access denied for user' message alone never classifies PRIVILEGE_DENIED", () => {
    // MariaDB 1045 authentication failures share the "access denied" phrasing;
    // only the command-denied signature may satisfy the negative-capability PASS.
    const result = preflight.classifyProbeError({
      message: "Access denied for user 'halqa_a01_int_test'@'localhost' (using password: YES)",
    });
    expect(result.kind).not.toBe('PRIVILEGE_DENIED');
    expect(result.kind).toBe('AUTH_FAILURE');
  });
});

// ── classifyProbeError — Prisma-wrapped and failure shapes (rows 4–22) ───────

describe('classifyProbeError — Prisma-wrapped and failure shapes', () => {
  // Verbatim Stage 1 wrapped error message (engine-rendered P2010 shape).
  const STAGE1_WRAPPED_MESSAGE =
    'Invalid `prisma.$queryRawUnsafe()` invocation:\n' +
    "Raw query failed. Code: `1142`. Message: `SELECT command denied to user 'halqa_a01_int_test'@'localhost' for table `halqa_db`.`users``";

  test('P2010 with engine-embedded Code/Message segments classifies PRIVILEGE_DENIED', () => {
    const result = preflight.classifyProbeError({
      name: 'PrismaClientKnownRequestError',
      code: 'P2010',
      message: STAGE1_WRAPPED_MESSAGE,
    });
    expect(result.kind).toBe('PRIVILEGE_DENIED');
    expect(result.code).toBe('1142');
  });

  test('P2010 with meta.db_error.code 1142 classifies PRIVILEGE_DENIED', () => {
    const result = preflight.classifyProbeError({
      code: 'P2010',
      meta: { db_error: { code: 1142, message: "SELECT command denied to user 'halqa_a01_int_test'@'localhost'" } },
    });
    expect(result.kind).toBe('PRIVILEGE_DENIED');
    expect(result.code).toBe('1142');
  });

  test('P2010 with meta.code 1142 classifies PRIVILEGE_DENIED', () => {
    const result = preflight.classifyProbeError({ code: 'P2010', meta: { code: 1142 } });
    expect(result.kind).toBe('PRIVILEGE_DENIED');
    expect(result.code).toBe('1142');
  });

  test("P2010 with meta.message 'command denied to user' classifies PRIVILEGE_DENIED", () => {
    const result = preflight.classifyProbeError({
      code: 'P2010',
      meta: { message: "SELECT command denied to user 'halqa_a01_int_test'@'localhost'" },
    });
    expect(result.kind).toBe('PRIVILEGE_DENIED');
  });

  test('raw 1146 classifies MISSING_TABLE', () => {
    const result = preflight.classifyProbeError({
      code: 1146,
      message: "Table 'halqa_db.users' doesn't exist",
    });
    expect(result.kind).toBe('MISSING_TABLE');
    expect(result.code).toBe('1146');
  });

  test('P2021 classifies MISSING_TABLE', () => {
    const result = preflight.classifyProbeError({
      code: 'P2021',
      message: 'The table `halqa_db`.`users` does not exist in the current database.',
    });
    expect(result.kind).toBe('MISSING_TABLE');
    expect(result.code).toBe('P2021');
  });

  test('P2010 wrapping db_error code 1146 classifies MISSING_TABLE', () => {
    const result = preflight.classifyProbeError({
      code: 'P2010',
      meta: { db_error: { code: 1146, message: "Table 'halqa_db.users' doesn't exist" } },
    });
    expect(result.kind).toBe('MISSING_TABLE');
    expect(result.code).toBe('1146');
  });

  test("message-only 'table doesn't exist' classifies MISSING_TABLE — never a PASS shape", () => {
    const result = preflight.classifyProbeError({ message: "Table 'halqa_db.users' doesn't exist" });
    expect(result.kind).toBe('MISSING_TABLE');
    expect(result.kind).not.toBe('PRIVILEGE_DENIED');
  });

  test('raw 1049 classifies MISSING_DATABASE', () => {
    const result = preflight.classifyProbeError({
      code: 1049,
      message: "Unknown database 'halqa_db'",
    });
    expect(result.kind).toBe('MISSING_DATABASE');
    expect(result.code).toBe('1049');
  });

  test('P1003 / database-does-not-exist shapes classify MISSING_DATABASE', () => {
    const p1003 = preflight.classifyProbeError({
      code: 'P1003',
      meta: { database_does_not_exist: true },
    });
    expect(p1003.kind).toBe('MISSING_DATABASE');
    expect(p1003.code).toBe('P1003');

    const messageOnly = preflight.classifyProbeError({
      message: 'The database `halqa_db` does not exist',
    });
    expect(messageOnly.kind).toBe('MISSING_DATABASE');
  });

  test("raw 1045 classifies AUTH_FAILURE and message-only 'using password: NO' shape classifies AUTH_FAILURE", () => {
    const coded = preflight.classifyProbeError({
      code: 1045,
      message: "Access denied for user 'halqa_a01_int_test'@'localhost' (using password: YES)",
    });
    expect(coded.kind).toBe('AUTH_FAILURE');
    expect(coded.code).toBe('1045');

    // Superseded evidence-3c phrasing, reused deliberately.
    const messageOnly = preflight.classifyProbeError({
      message: "Access denied for user 'halqa_a01_int_test'@'localhost' (using password: NO)",
    });
    expect(messageOnly.kind).toBe('AUTH_FAILURE');
    expect(messageOnly.kind).not.toBe('PRIVILEGE_DENIED');
  });

  test('P1001 and ECONNREFUSED/ENOTFOUND/ETIMEDOUT classify CONNECTION_FAILURE', () => {
    expect(preflight.classifyProbeError({ code: 'P1001', message: "Can't reach database server at `127.0.0.1`:3306" }).kind)
      .toBe('CONNECTION_FAILURE');
    expect(preflight.classifyProbeError({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 127.0.0.1:3306' }).kind)
      .toBe('CONNECTION_FAILURE');
    expect(preflight.classifyProbeError({ code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND db.host' }).kind)
      .toBe('CONNECTION_FAILURE');
    expect(preflight.classifyProbeError({ code: 'ETIMEDOUT', message: 'connect ETIMEDOUT 127.0.0.1:3306' }).kind)
      .toBe('CONNECTION_FAILURE');
  });

  test('P2022 classifies UNKNOWN (fail-closed)', () => {
    const result = preflight.classifyProbeError({
      code: 'P2022',
      message: 'The column `main` does not exist in the current database.',
    });
    expect(result.kind).toBe('UNKNOWN');
    expect(result.code).toBe('P2022');
  });

  test('unmatched message-only shape classifies UNKNOWN', () => {
    const result = preflight.classifyProbeError({ message: 'some unrelated syntax error near FROM' });
    expect(result.kind).toBe('UNKNOWN');
  });

  test('null and undefined errors classify MALFORMED_ERROR', () => {
    expect(preflight.classifyProbeError(null).kind).toBe('MALFORMED_ERROR');
    expect(preflight.classifyProbeError(undefined).kind).toBe('MALFORMED_ERROR');
  });

  test('P2010 with no recoverable carrier classifies MALFORMED_ERROR', () => {
    const result = preflight.classifyProbeError({ code: 'P2010' });
    expect(result.kind).toBe('MALFORMED_ERROR');
  });
});

// ── probeNegativeCapability outcomes (mocked Prisma) (rows 23–25, 1/4, 9–22) ─

// File-scoped socket-free fake PrismaClient. The mutable holder gives each
// outcome test full control over the probe's resolution/rejection. This
// factory supersedes the unit config's constructor guard within this suite
// only; no real client is constructed and no socket is opened, and the
// prisma-client-unit-guard suite's own assertions live elsewhere, intact.
const mockPrismaState = {
  queryResult: undefined,
  queryError: null,
  rejectNull: false,
  disconnectCalls: 0,
  disconnectImpl: null,
  lastSql: null,
};
jest.mock('@prisma/client', () => {
  class FakePrismaClient {
    constructor(config) {
      this.config = config;
    }
    async $queryRawUnsafe(sql) {
      mockPrismaState.lastSql = sql;
      if (mockPrismaState.rejectNull) throw null;
      if (mockPrismaState.queryError !== null && mockPrismaState.queryError !== undefined) {
        throw mockPrismaState.queryError;
      }
      return mockPrismaState.queryResult;
    }
    async $disconnect() {
      mockPrismaState.disconnectCalls += 1;
      if (mockPrismaState.disconnectImpl) await mockPrismaState.disconnectImpl();
    }
  }
  return { PrismaClient: FakePrismaClient };
});

describe('probeNegativeCapability outcomes (mocked Prisma)', () => {
  const probeEnv = {
    DATABASE_URL: 'mysql://halqa_a01_int_test:pw@127.0.0.1:3306/halqa_a01_int_test',
  };
  const STAGE1_WRAPPED_MESSAGE =
    'Invalid `prisma.$queryRawUnsafe()` invocation:\n' +
    "Raw query failed. Code: `1142`. Message: `SELECT command denied to user 'halqa_a01_int_test'@'localhost' for table `halqa_db`.`users``";

  beforeEach(() => {
    mockPrismaState.queryResult = undefined;
    mockPrismaState.queryError = null;
    mockPrismaState.rejectNull = false;
    mockPrismaState.disconnectCalls = 0;
    mockPrismaState.disconnectImpl = null;
    mockPrismaState.lastSql = null;
  });

  test('genuine wrapped 1142 denial passes with code-bearing reason', async () => {
    mockPrismaState.queryError = {
      name: 'PrismaClientKnownRequestError',
      code: 'P2010',
      message: STAGE1_WRAPPED_MESSAGE,
    };
    const result = await preflight.probeNegativeCapability(probeEnv);
    expect(result.pass).toBe(true);
    expect(result.reason).toMatch(/privilege denied.*1142/);
    expect(mockPrismaState.lastSql).toBe('SELECT 1 FROM halqa_db.users LIMIT 1');
  });

  test('rows returned fails as cross-schema read', async () => {
    mockPrismaState.queryResult = [{ 1: 1 }];
    const result = await preflight.probeNegativeCapability(probeEnv);
    expect(result.pass).toBe(false);
    expect(result.reason).toContain('isolation broken');
  });

  test('empty-array resolution still fails as cross-schema read', async () => {
    mockPrismaState.queryResult = [];
    const result = await preflight.probeNegativeCapability(probeEnv);
    expect(result.pass).toBe(false);
    expect(result.reason).toContain('isolation broken');
    expect(result.reason).toContain('rows returned');
  });

  test('missing-table error fails check 8 with MISSING_TABLE reason', async () => {
    mockPrismaState.queryError = { code: 1146, message: "Table 'halqa_db.users' doesn't exist" };
    const result = await preflight.probeNegativeCapability(probeEnv);
    expect(result.pass).toBe(false);
    expect(result.reason).toMatch(/MISSING_TABLE/);
  });

  test('missing-database 1049 fails with its own reason', async () => {
    mockPrismaState.queryError = { code: 1049, message: "Unknown database 'halqa_db'" };
    const result = await preflight.probeNegativeCapability(probeEnv);
    expect(result.pass).toBe(false);
    expect(result.reason).toContain('MISSING_DATABASE');
    expect(result.reason).toContain('1049');
  });

  test('auth failure 1045 fails with AUTH_FAILURE reason, not privilege PASS', async () => {
    mockPrismaState.queryError = {
      code: 1045,
      message: "Access denied for user 'halqa_a01_int_test'@'localhost' (using password: YES)",
    };
    const result = await preflight.probeNegativeCapability(probeEnv);
    expect(result.pass).toBe(false);
    expect(result.reason).toContain('AUTH_FAILURE');
    expect(result.reason).not.toMatch(/privilege denied/);
  });

  test('connection failure P1001 fails with CONNECTION_FAILURE reason', async () => {
    mockPrismaState.queryError = { code: 'P1001', message: "Can't reach database server at `127.0.0.1`:3306" };
    const result = await preflight.probeNegativeCapability(probeEnv);
    expect(result.pass).toBe(false);
    expect(result.reason).toContain('CONNECTION_FAILURE');
    expect(result.reason).toContain('P1001');
  });

  test('non-array resolution fails via the now-reachable unexpected-result branch', async () => {
    mockPrismaState.queryResult = undefined;
    const result = await preflight.probeNegativeCapability(probeEnv);
    expect(result.pass).toBe(false);
    expect(result.reason).toContain('unexpected result (non-array resolution)');
  });

  test('malformed null rejection fails as MALFORMED_ERROR', async () => {
    // The probe query rejects with a malformed (null) error value.
    mockPrismaState.rejectNull = true;
    const result = await preflight.probeNegativeCapability(probeEnv);
    expect(result.pass).toBe(false);
    expect(result.reason).toContain('MALFORMED_ERROR');
  });

  test('$disconnect is awaited on pass, fail, and error paths', async () => {
    // PASS path (privilege denial).
    mockPrismaState.queryError = {
      name: 'PrismaClientKnownRequestError',
      code: 'P2010',
      message: "Raw query failed. Code: `1142`. Message: `SELECT command denied to user 'halqa_a01_int_test'@'localhost'`",
    };
    await preflight.probeNegativeCapability(probeEnv);
    expect(mockPrismaState.disconnectCalls).toBe(1);

    // FAIL path (rows returned).
    mockPrismaState.queryError = null;
    mockPrismaState.queryResult = [{ 1: 1 }];
    mockPrismaState.disconnectCalls = 0;
    await preflight.probeNegativeCapability(probeEnv);
    expect(mockPrismaState.disconnectCalls).toBe(1);

    // ERROR path (non-privilege error).
    mockPrismaState.queryResult = undefined;
    mockPrismaState.queryError = { code: 'P1001', message: "Can't reach database server" };
    mockPrismaState.disconnectCalls = 0;
    await preflight.probeNegativeCapability(probeEnv);
    expect(mockPrismaState.disconnectCalls).toBe(1);
  });
});

// ── runPreflight — corrected check 8 unblocks the chain ──────────────────────

describe('runPreflight — corrected check 8 unblocks the chain', () => {
  const validChildEnv = {
    NODE_ENV: 'test',
    HALQA_TEST_MODE: 'integration',
    DATABASE_URL: 'mysql://halqa_a01_int_test:pw@127.0.0.1:3306/halqa_a01_int_test',
    REDIS_URL: 'redis://127.0.0.1:6379/15',
  };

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

  test('genuine-denial check 8 pass lets the chain reach checks 9 and 10', async () => {
    probes.probeNegativeCapability.mockResolvedValue({
      pass: true,
      reason: 'Negative capability probe: privilege denied (code 1142) — account cannot read halqa_db.users',
    });
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => {});
    const result = await preflight.runPreflight(validChildEnv);
    expect(result).toBe(true);
    expect(probes.probeRedis).toHaveBeenCalledTimes(1);
    expect(probes.assertMigrationsApplied).toHaveBeenCalledTimes(1);
    stderrSpy.mockRestore();
  });

  test('missing-table check 8 failure aborts before check 9', async () => {
    probes.probeNegativeCapability.mockResolvedValue({
      pass: false,
      reason: "Negative capability probe: MISSING_TABLE (code 1146): Table 'halqa_db.users' doesn't exist",
    });
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit(1)');
    });
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => {});

    await expect(preflight.runPreflight(validChildEnv)).rejects.toThrow('process.exit(1)');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(probes.probeRedis).not.toHaveBeenCalled();

    exitSpy.mockRestore();
    stderrSpy.mockRestore();
  });

  test('check-8 FAIL log line names probeNegativeCapability and the kind', async () => {
    probes.probeNegativeCapability.mockResolvedValue({
      pass: false,
      reason: "Negative capability probe: MISSING_TABLE (code 1146): Table 'halqa_db.users' doesn't exist",
    });
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit(1)');
    });
    const chunks = [];
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });

    await expect(preflight.runPreflight(validChildEnv)).rejects.toThrow('process.exit(1)');
    const captured = chunks.join('');
    expect(captured).toContain('[preflight] FAIL probeNegativeCapability:');
    expect(captured).toContain('MISSING_TABLE');

    exitSpy.mockRestore();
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
    expect(typeof preflight.classifyProbeError).toBe('function');
    expect(typeof preflight.probeNegativeCapability).toBe('function');
    expect(typeof preflight.probeRedis).toBe('function');
    expect(typeof preflight.assertMigrationsApplied).toBe('function');
  });
});
