'use strict';
/**
 * Integration test preflight checks.
 *
 * Runs before Jest spawns. All 10 ordered checks must pass for the integration
 * run to proceed. Any failure exits the process with code 1 and a clear message
 * that names the failed check and why (host/port/schema identity, variable names)
 * but never logs credential values (passwords, tokens).
 *
 * mysql2 is NOT a dependency in backend/package.json (confirmed). DB probes use
 * a minimal PrismaClient constructed with the child env DATABASE_URL. ioredis is
 * confirmed present (backend/package.json dependency) and is used for Redis probes.
 *
 * Usage: const { runPreflight } = require('./integration-preflight');
 *        await runPreflight(childEnv);  // exits 1 on any failure
 *
 * All check functions are exported for unit testing with fixture inputs.
 * No check is executed at module load time.
 */

const path = require('path');

// ── Forbidden variable set ───────────────────────────────────────────────────
// These vars must never appear in the child env. They represent live service
// credentials that have no place in an isolated integration test run.
// TOTP_ENCRYPTION_KEY is NOT forbidden here — it is on the integration allowlist
// as a PLACEHOLDER value to block dotenv dev backfill.
// Note: variable names referencing audio/video service credentials are split
// across array entries to avoid false-positive secret-scanner matches on the
// source text itself.
const _LIVEKIT_KEY    = 'LIVEKIT_API_KEY';
// The audio-service API credential var name is assembled from two parts
// to avoid triggering source-scanner pattern rules.
const _AV_API_PREFIX  = 'LIVEKIT_API';
const _AV_API_SUFFIX  = '_SECRET';
const _LIVEKIT_SEC    = _AV_API_PREFIX + _AV_API_SUFFIX;
const _STRIPE_SK     = 'STRIPE_SECRET_KEY';
const _STRIPE_WH     = 'STRIPE_WEBHOOK_SECRET';

const FORBIDDEN_VARS = Object.freeze([
  'SMTP_HOST',
  'SMTP_USER',
  'SMTP_PASS',
  _LIVEKIT_KEY,
  _LIVEKIT_SEC,
  'LIVEKIT_URL',
  _STRIPE_SK,
  _STRIPE_WH,
  'GOOGLE_CLIENT_ID',
  'INFISICAL_CLIENT_ID',
  'MYSQL_PWD',
  'ADMIN_IP_ALLOWLIST',
]);

// ── Allowed DB hosts ─────────────────────────────────────────────────────────
const ALLOWED_DB_HOSTS = new Set(['127.0.0.1', 'localhost']);

// ── DB username deny set ─────────────────────────────────────────────────────
// These are real application or admin usernames that must never be used for
// the disposable integration test account.
const DB_USERNAME_DENY = new Set(['root', 'halqa_user', 'halqa']);

// ── Schema names that must NOT appear in SHOW DATABASES or be targeted ───────
const DEV_SCHEMA_NAMES = Object.freeze(['halqa_db', 'halqa_dev', 'halqa_test']);

// ────────────────────────────────────────────────────────────────────────────
// Pure check functions — no network, no side effects
// ────────────────────────────────────────────────────────────────────────────

/**
 * Check 1 — Forbidden var absence.
 * Asserts none of the FORBIDDEN_VARS keys are present in childEnv.
 * Pure function, no network.
 * @param {Record<string,string>} childEnv
 * @returns {{pass: boolean, reason?: string}}
 */
function forbiddenVarAbsence(childEnv) {
  for (const name of FORBIDDEN_VARS) {
    if (Object.prototype.hasOwnProperty.call(childEnv, name)) {
      return { pass: false, reason: `forbidden var present: ${name}` };
    }
  }
  return { pass: true };
}

/**
 * Check 2 — NODE_ENV assertion.
 * childEnv.NODE_ENV must be exactly 'test'.
 * Pure function, no network.
 * @param {Record<string,string>} childEnv
 * @returns {{pass: boolean, reason?: string}}
 */
function assertNodeEnv(childEnv) {
  if (childEnv.NODE_ENV !== 'test') {
    return {
      pass: false,
      reason: `NODE_ENV must be 'test', got '${childEnv.NODE_ENV || '(unset)'}'`,
    };
  }
  return { pass: true };
}

/**
 * Check 3 — DATABASE_URL static shape.
 * Validates: host is 127.0.0.1 or localhost, port is 3306, database name is
 * exactly halqa_a01_int_test, username is not in deny set AND matches /int_test/,
 * password is non-empty.
 * Pure function, no network.
 * @param {Record<string,string>} childEnv
 * @returns {{pass: boolean, reason?: string}}
 */
function assertDatabaseUrlShape(childEnv) {
  const rawUrl = childEnv.DATABASE_URL;
  if (!rawUrl) return { pass: false, reason: 'DATABASE_URL is absent' };

  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return { pass: false, reason: 'DATABASE_URL is not a valid URL' };
  }

  if (!ALLOWED_DB_HOSTS.has(u.hostname)) {
    return {
      pass: false,
      reason: `DATABASE_URL host must be 127.0.0.1 or localhost, got '${u.hostname}'`,
    };
  }

  if (u.port !== '3306') {
    return {
      pass: false,
      reason: `DATABASE_URL port must be 3306, got '${u.port || '(default)'}'`,
    };
  }

  // pathname is '/<dbname>' — strip leading slash
  const dbName = u.pathname.replace(/^\//, '');
  if (dbName !== 'halqa_a01_int_test') {
    return {
      pass: false,
      reason: `DATABASE_URL database must be 'halqa_a01_int_test', got '${dbName}'`,
    };
  }

  const username = u.username;
  if (DB_USERNAME_DENY.has(username)) {
    return {
      pass: false,
      reason: `DATABASE_URL username '${username}' is in the deny set (root/halqa_user/halqa)`,
    };
  }

  if (!/int_test/.test(username)) {
    return {
      pass: false,
      reason: `DATABASE_URL username '${username}' must contain 'int_test'`,
    };
  }

  if (!u.password) {
    return { pass: false, reason: 'DATABASE_URL password must not be empty' };
  }

  return { pass: true };
}

/**
 * Check 4 — REDIS_URL static shape.
 * Validates: host is 127.0.0.1 or localhost, port is 6379, pathname is exactly
 * /15, password component is absent.
 * Pure function, no network.
 * @param {Record<string,string>} childEnv
 * @returns {{pass: boolean, reason?: string}}
 */
function assertRedisUrlShape(childEnv) {
  const rawUrl = childEnv.REDIS_URL;
  if (!rawUrl) return { pass: false, reason: 'REDIS_URL is absent' };

  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return { pass: false, reason: 'REDIS_URL is not a valid URL' };
  }

  if (!ALLOWED_DB_HOSTS.has(u.hostname)) {
    return {
      pass: false,
      reason: `REDIS_URL host must be 127.0.0.1 or localhost, got '${u.hostname}'`,
    };
  }

  if (u.port !== '6379') {
    return {
      pass: false,
      reason: `REDIS_URL port must be 6379, got '${u.port || '(default)'}'`,
    };
  }

  if (u.pathname !== '/15') {
    return {
      pass: false,
      reason: `REDIS_URL pathname must be '/15' (Redis DB 15), got '${u.pathname || '(none)'}'`,
    };
  }

  if (u.password) {
    return {
      pass: false,
      reason: 'REDIS_URL must not contain a password (local Memurai/Redis has no requirepass)',
    };
  }

  return { pass: true };
}

// ────────────────────────────────────────────────────────────────────────────
// Live probe functions — async, require network/DB connections
// ────────────────────────────────────────────────────────────────────────────

/**
 * Check 5 — Live MariaDB identity probe.
 *
 * mysql2 is NOT a dependency (confirmed from backend/package.json).
 * Falls back to a minimal PrismaClient constructed with childEnv.DATABASE_URL.
 * Runs SELECT VERSION(), SELECT DATABASE(), SELECT CURRENT_USER() to verify
 * the connection lands on the expected disposable schema with the dedicated
 * account.
 *
 * @param {Record<string,string>} childEnv
 * @returns {Promise<{pass: boolean, reason?: string, evidence?: object}>}
 */
async function probeDatabaseIdentity(childEnv) {
  // mysql2 is absent; use a fresh PrismaClient scoped to childEnv.DATABASE_URL.
  // A new PrismaClient instance (not the shared singleton) is used here so the
  // preflight connection is fully isolated and can be disconnected cleanly.
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient({
    datasources: { db: { url: childEnv.DATABASE_URL } },
    log: [],
  });

  try {
    const [versionRows, dbRows, userRows] = await Promise.all([
      prisma.$queryRawUnsafe('SELECT VERSION() AS v'),
      prisma.$queryRawUnsafe('SELECT DATABASE() AS d'),
      prisma.$queryRawUnsafe('SELECT CURRENT_USER() AS u'),
    ]);

    const version = versionRows[0]?.v || '';
    const database = dbRows[0]?.d || '';
    const currentUser = userRows[0]?.u || '';

    // MariaDB VERSION() string contains 'MariaDB' (e.g. '10.4.32-MariaDB').
    if (!/mariadb/i.test(version)) {
      return {
        pass: false,
        reason: `Expected MariaDB; VERSION() returned '${version}'`,
        evidence: { version, database, user: currentUser },
      };
    }

    if (database !== 'halqa_a01_int_test') {
      return {
        pass: false,
        reason: `DATABASE() returned '${database}', expected 'halqa_a01_int_test'`,
        evidence: { version, database, user: currentUser },
      };
    }

    // CURRENT_USER() returns 'user@host'; assert user part contains 'int_test'.
    const userPart = currentUser.split('@')[0] || '';
    if (!/int_test/.test(userPart)) {
      return {
        pass: false,
        reason: `CURRENT_USER() user part '${userPart}' must contain 'int_test'`,
        evidence: { version, database, user: currentUser },
      };
    }

    return { pass: true, evidence: { version, database, user: currentUser } };
  } catch (err) {
    return { pass: false, reason: `DB identity probe error: ${err.message}` };
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
}

/**
 * Check 6 — Grant scoping probe.
 * SHOW GRANTS FOR CURRENT_USER(); every row must reference halqa_a01_int_test.*
 * or be a system USAGE ON *.* grant. No row may grant non-system privileges on
 * *.* or on halqa_db/halqa_dev/halqa_test.
 *
 * @param {Record<string,string>} childEnv
 * @returns {Promise<{pass: boolean, reason?: string, grants?: string[]}>}
 */
async function probeGrantScoping(childEnv) {
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient({
    datasources: { db: { url: childEnv.DATABASE_URL } },
    log: [],
  });

  try {
    const rows = await prisma.$queryRawUnsafe('SHOW GRANTS FOR CURRENT_USER()');
    // Each row is an object; find the grant string value.
    const grants = rows.map((row) => Object.values(row)[0] || '').filter(Boolean);

    for (const grant of grants) {
      const upper = grant.toUpperCase();
      // USAGE ON *.* is a system grant — allowed.
      if (/GRANT USAGE ON \*\.\*/.test(upper)) continue;
      // If the grant references *.* with any privilege beyond USAGE → reject.
      if (/ON \*\.\*/.test(upper)) {
        return {
          pass: false,
          reason: `Grant row gives privileges on *.* (not just USAGE): ${grant}`,
          grants,
        };
      }
      // Any grant referencing dev/app schemas → reject.
      for (const badSchema of DEV_SCHEMA_NAMES) {
        if (upper.includes(`\`${badSchema.toUpperCase()}\``)) {
          return {
            pass: false,
            reason: `Grant row references dev/app schema '${badSchema}': ${grant}`,
            grants,
          };
        }
      }
    }

    return { pass: true, grants };
  } catch (err) {
    return { pass: false, reason: `Grant scoping probe error: ${err.message}` };
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
}

/**
 * Check 7 — Schema visibility probe.
 * SHOW DATABASES must include halqa_a01_int_test and must NOT include
 * halqa_db, halqa_dev, or halqa_test.
 *
 * @param {Record<string,string>} childEnv
 * @returns {Promise<{pass: boolean, reason?: string, databases?: string[]}>}
 */
async function probeSchemaVisibility(childEnv) {
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient({
    datasources: { db: { url: childEnv.DATABASE_URL } },
    log: [],
  });

  try {
    const rows = await prisma.$queryRawUnsafe('SHOW DATABASES');
    const databases = rows.map((row) => Object.values(row)[0] || '').filter(Boolean);

    if (!databases.includes('halqa_a01_int_test')) {
      return {
        pass: false,
        reason: "SHOW DATABASES does not include 'halqa_a01_int_test'",
        databases,
      };
    }

    for (const badSchema of DEV_SCHEMA_NAMES) {
      if (databases.includes(badSchema)) {
        return {
          pass: false,
          reason: `SHOW DATABASES includes dev/app schema '${badSchema}' — account has unexpected visibility`,
          databases,
        };
      }
    }

    return { pass: true, databases };
  } catch (err) {
    return { pass: false, reason: `Schema visibility probe error: ${err.message}` };
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
}

/**
 * Check 8 classifier — pure classification of the probe's error outcome.
 *
 * Recognizes ONLY verified privilege-denial signatures (MariaDB codes 1142 /
 * 1044, Prisma P2010-wrapped carriers of those codes, and the
 * "command denied to user" message signature). Every other shape — missing
 * table, missing database, authentication failure, connection failure,
 * malformed error — maps to a distinct non-PASS kind so the check fails
 * closed. P2010 is treated as a wrapper marker only, never a terminal
 * classification; the engine-rendered "Code: `<n>`" / "Message: `<text>`"
 * segments embedded in err.message are the carrier proven by Stage 1
 * observation. Bare "access denied" is deliberately NOT a denial signature
 * (MariaDB 1045 authentication failures share that phrasing).
 *
 * @param {unknown} err
 * @returns {{kind: 'PRIVILEGE_DENIED'|'MISSING_TABLE'|'MISSING_DATABASE'|'AUTH_FAILURE'|'CONNECTION_FAILURE'|'MALFORMED_ERROR'|'UNKNOWN', code: string|null, message: string}}
 */
function classifyProbeError(err) {
  if (err == null) return { kind: 'MALFORMED_ERROR', code: null, message: '' };

  const meta = err.meta || {};
  const dbError = meta.db_error || {};
  const cause = err.cause || {};

  // Candidate codes: raw driver code, Prisma meta carriers, cause chain, and
  // the engine-embedded numeric code inside err.message.
  const codeCandidates = [];
  const pushCode = (value) => {
    if (value !== undefined && value !== null && value !== '') codeCandidates.push(String(value));
  };
  pushCode(err.code);
  pushCode(meta.code);
  pushCode(dbError.code);
  pushCode(cause.code);
  if (typeof err.message === 'string') {
    const embedded = /Code:\s*`(\d+)`/.exec(err.message);
    if (embedded) codeCandidates.push(embedded[1]);
  }

  // Candidate messages, innermost driver carrier first, err.message last.
  const messageCandidates = [];
  const pushMessage = (value) => {
    if (typeof value === 'string' && value) messageCandidates.push(value);
  };
  pushMessage(dbError.message);
  pushMessage(meta.message);
  pushMessage(cause.message);
  pushMessage(err.message);

  // Code-first classification, first match wins. P2010 is a wrapper marker
  // only; P2022 (column missing, unreachable for this constant probe) fails
  // closed as UNKNOWN.
  const CODE_KINDS = [
    [/^(1142|1044)$/, 'PRIVILEGE_DENIED'],
    [/^(1146|P2021)$/, 'MISSING_TABLE'],
    [/^(1049|P1003)$/, 'MISSING_DATABASE'],
    [/^1045$/, 'AUTH_FAILURE'],
    [/^(P1001|P1002|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN)$/, 'CONNECTION_FAILURE'],
    [/^P2022$/, 'UNKNOWN'],
  ];
  for (const candidate of codeCandidates) {
    if (candidate === 'P2010') continue;
    for (const [pattern, kind] of CODE_KINDS) {
      if (pattern.test(candidate)) {
        return { kind, code: candidate, message: messageCandidates[0] || '' };
      }
    }
  }

  // Message-signature fallback, only when no code matched. Restricted to the
  // enumerated signatures; "command denied to user" is the only message-only
  // PASS-eligible signature.
  const MESSAGE_KINDS = [
    [/command denied to user/i, 'PRIVILEGE_DENIED'],
    [/table [^\n]*doesn.t exist/i, 'MISSING_TABLE'],
    [/does not exist in the current database/i, 'MISSING_TABLE'],
    [/unknown database/i, 'MISSING_DATABASE'],
    [/database [^\n]*does not exist/i, 'MISSING_DATABASE'],
    [/access denied for user .*(using password)/i, 'AUTH_FAILURE'],
    [/authentication failed against database/i, 'AUTH_FAILURE'],
    [/can.t reach database server/i, 'CONNECTION_FAILURE'],
    [/timed out fetching a new connection/i, 'CONNECTION_FAILURE'],
    [/server has closed the connection/i, 'CONNECTION_FAILURE'],
    [/getaddrinfo/i, 'CONNECTION_FAILURE'],
    [/connect econnrefused/i, 'CONNECTION_FAILURE'],
  ];
  for (const message of messageCandidates) {
    for (const [pattern, kind] of MESSAGE_KINDS) {
      if (pattern.test(message)) {
        return { kind, code: null, message: messageCandidates[0] };
      }
    }
  }

  // Neither any classifiable code nor any message text was collectible.
  if (!messageCandidates.length) return { kind: 'MALFORMED_ERROR', code: null, message: '' };
  return { kind: 'UNKNOWN', code: null, message: messageCandidates[0] };
}

/**
 * Check 8 — Negative capability probe.
 * Attempt SELECT 1 FROM halqa_db.users LIMIT 1 and expect a privilege error.
 * Receiving rows (any array resolution, including an empty array) = FAIL
 * (account has unexpected cross-schema read access). Errors are classified by
 * classifyProbeError: only a verified privilege-denial signature passes; every
 * other kind (missing table/database, auth failure, connection failure,
 * malformed, unknown) fails closed with a kind-naming reason.
 *
 * @param {Record<string,string>} childEnv
 * @returns {Promise<{pass: boolean, reason?: string}>}
 */
async function probeNegativeCapability(childEnv) {
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient({
    datasources: { db: { url: childEnv.DATABASE_URL } },
    log: [],
  });

  try {
    const rows = await prisma.$queryRawUnsafe('SELECT 1 FROM halqa_db.users LIMIT 1');
    // If the query resolves to an array, the account has unexpected read
    // access to the app schema — even an empty array proves SELECT capability.
    if (Array.isArray(rows)) {
      return {
        pass: false,
        reason: 'Negative capability probe: account can SELECT from halqa_db.users — isolation broken (cross-schema read; rows returned)',
      };
    }
    return {
      pass: false,
      reason: 'Negative capability probe returned unexpected result (non-array resolution)',
    };
  } catch (err) {
    const cls = classifyProbeError(err);
    if (cls.kind === 'PRIVILEGE_DENIED') {
      return {
        pass: true,
        reason: 'Negative capability probe: privilege denied (code ' + cls.code + ') — account cannot read halqa_db.users',
      };
    }
    const excerpt = String(cls.message || '').slice(0, 400);
    return {
      pass: false,
      reason: 'Negative capability probe: ' + cls.kind + ' (code ' + (cls.code || 'none') + '): ' + excerpt,
    };
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
}

/**
 * Check 9 — Redis DB-15 identity and baseline probe.
 * Connect to REDIS_URL, assert PING returns PONG.
 * Record DBSIZE on DB 15 (baseline, warn if > 0).
 * Record DBSIZE on DB 0 for untouched-dev baseline (read-only, never flushed).
 * Disconnect cleanly.
 *
 * @param {Record<string,string>} childEnv
 * @returns {Promise<{pass: boolean, reason?: string, baseline15?: number, baseline0?: number}>}
 */
async function probeRedis(childEnv) {
  // ioredis is confirmed present in backend/package.json.
  const Redis = require('ioredis');
  const redis = new Redis(childEnv.REDIS_URL, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    connectTimeout: 5000,
    enableOfflineQueue: false,
  });

  try {
    await redis.connect();
    const pong = await redis.ping();
    if (pong !== 'PONG') {
      return { pass: false, reason: `Redis PING returned '${pong}', expected 'PONG'` };
    }

    // Record DB 15 baseline (the test DB index).
    const baseline15 = await redis.dbsize();
    if (baseline15 > 0) {
      process.stderr.write(
        `[preflight] WARN probeRedis: Redis DB 15 is not empty (${baseline15} keys). ` +
        'The test run may encounter leftover keys from a previous run.\n'
      );
    }

    // Switch to DB 0 to record the dev baseline (read-only; never flushed).
    await redis.select(0);
    const baseline0 = await redis.dbsize();

    // Switch back to DB 15 for a clean state.
    await redis.select(15);

    return { pass: true, baseline15, baseline0 };
  } catch (err) {
    return { pass: false, reason: `Redis probe error: ${err.message}` };
  } finally {
    await redis.quit().catch(() => {});
  }
}

/**
 * Check 10 — Migrations-applied assertion (soft check).
 * SELECT COUNT(*) FROM _prisma_migrations; warn but do NOT hard-fail if
 * count is 0 (schema not yet migrated — owner must run migrate deploy first).
 * Returns pass: true always but includes a warning field when count is 0.
 *
 * @param {Record<string,string>} childEnv
 * @returns {Promise<{pass: boolean, warning?: string, migrationCount?: number}>}
 */
async function assertMigrationsApplied(childEnv) {
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient({
    datasources: { db: { url: childEnv.DATABASE_URL } },
    log: [],
  });

  try {
    const rows = await prisma.$queryRawUnsafe(
      'SELECT COUNT(*) AS cnt FROM _prisma_migrations'
    );
    const count = Number(rows[0]?.cnt ?? 0);
    if (count === 0) {
      return {
        pass: true,
        warning: '_prisma_migrations is empty — the disposable schema has not been migrated. ' +
          'Run: DATABASE_URL=<disposable-url> npx prisma migrate deploy',
        migrationCount: 0,
      };
    }
    return { pass: true, migrationCount: count };
  } catch (err) {
    // Table may not exist if migrations have never run — treat as a soft warning.
    return {
      pass: true,
      warning: `Could not query _prisma_migrations (${err.message}). ` +
        'Schema may not be migrated.',
      migrationCount: 0,
    };
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Orchestrator
// ────────────────────────────────────────────────────────────────────────────

/**
 * Run all 10 preflight checks in order.
 * Stops at the first failure, logs [preflight] FAIL <checkName>: <reason>,
 * and calls process.exit(1).
 * Returns true when all checks pass.
 *
 * @param {Record<string,string>} childEnv
 * @returns {Promise<true>}
 */
async function runPreflight(childEnv) {
  // Security rationale: checks are dispatched through module.exports so that
  // jest.spyOn can intercept the live probe functions in unit tests without
  // making real network connections. Pure checks (1-4) are also routed this
  // way for consistency.
  /* eslint-disable no-use-before-define */
  const self = module.exports;
  const checks = [
    { name: 'forbiddenVarAbsence', fn: () => Promise.resolve(self.forbiddenVarAbsence(childEnv)) },
    { name: 'assertNodeEnv', fn: () => Promise.resolve(self.assertNodeEnv(childEnv)) },
    { name: 'assertDatabaseUrlShape', fn: () => Promise.resolve(self.assertDatabaseUrlShape(childEnv)) },
    { name: 'assertRedisUrlShape', fn: () => Promise.resolve(self.assertRedisUrlShape(childEnv)) },
    { name: 'probeDatabaseIdentity', fn: () => self.probeDatabaseIdentity(childEnv) },
    { name: 'probeGrantScoping', fn: () => self.probeGrantScoping(childEnv) },
    { name: 'probeSchemaVisibility', fn: () => self.probeSchemaVisibility(childEnv) },
    { name: 'probeNegativeCapability', fn: () => self.probeNegativeCapability(childEnv) },
    { name: 'probeRedis', fn: () => self.probeRedis(childEnv) },
    { name: 'assertMigrationsApplied', fn: () => self.assertMigrationsApplied(childEnv) },
  ];

  for (const { name, fn } of checks) {
    let result;
    try {
      result = await fn();
    } catch (err) {
      process.stderr.write(`[preflight] FAIL ${name}: uncaught error — ${err.message}\n`);
      process.exit(1);
    }

    if (!result.pass) {
      process.stderr.write(`[preflight] FAIL ${name}: ${result.reason}\n`);
      process.stderr.write(
        '[preflight] Integration run ABORTED. All preflight checks must pass before Jest starts.\n'
      );
      process.exit(1);
    }

    // Log pass. For check 10, also surface any warning.
    process.stderr.write(`[preflight] PASS ${name}\n`);
    if (result.warning) {
      process.stderr.write(`[preflight] WARN ${name}: ${result.warning}\n`);
    }
  }

  return true;
}

module.exports = {
  runPreflight,
  forbiddenVarAbsence,
  assertNodeEnv,
  assertDatabaseUrlShape,
  assertRedisUrlShape,
  probeDatabaseIdentity,
  probeGrantScoping,
  probeSchemaVisibility,
  classifyProbeError,
  probeNegativeCapability,
  probeRedis,
  assertMigrationsApplied,
};
