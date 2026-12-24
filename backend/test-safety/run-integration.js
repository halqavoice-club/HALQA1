'use strict';
/**
 * Integration test runner (hardened).
 *
 * Security rationale: The original launcher forwarded the full parent
 * process.env to Jest, which allowed development credentials (SMTP, Stripe,
 * LiveKit, production DATABASE_URL, etc.) to reach the integration test
 * process. This version constructs the child environment from two explicit
 * allowlists — system vars required for Windows child-process spawn and a
 * curated integration-specific set — and then forces NODE_ENV=test and
 * HALQA_TEST_MODE=integration unconditionally.
 *
 * Usage:
 *   node test-safety/run-integration.js [--ci] [<jest-args>...]
 *
 * Secret-bearing vars (DATABASE_URL, JWT_SECRET, etc.) may be supplied via
 * the gitignored file backend/.env.integration-local to avoid storing
 * credentials in the shell session (PSReadLine history, $env: persistence).
 * See backend/test-safety/integration-env.example for the template.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const BACKEND_ROOT = path.resolve(__dirname, '..');
const INTEGRATION_CONFIG = path.resolve(__dirname, '..', 'jest.integration.config.js');

// ── System vars required for Windows child-process spawn ─────────────────────
// Security rationale: These are non-secret OS-level values needed for the Node
// binary and npm to resolve executable paths, temp directories, and locale
// settings. Without them, child process spawn fails on Windows. Source:
// backend/test-safety/run-jest.js (SAFE_INHERITED_ENV precedent).
const SAFE_INHERITED_ENV = Object.freeze([
  'PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'ComSpec', 'TEMP', 'TMP',
  'LOCALAPPDATA', 'APPDATA', 'HOME', 'USERPROFILE', 'CI', 'TZ', 'LANG',
  'FORCE_COLOR', 'NO_COLOR',
  // Additional Windows vars needed for child spawn (not in unit-runner list):
  'SystemDrive', 'ProgramFiles', 'NUMBER_OF_PROCESSORS',
]);

// ── Integration-specific allowlist ──────────────────────────────────────────
// Security rationale: Every name on this list is REQUIRED or UNLOCK per the
// §3 table in integration-isolation-design.md. Names not on this list cannot
// enter the child environment regardless of what is in the parent env or in
// .env.integration-local. Stripe vars (STRIPE_WEBHOOK_SECRET, STRIPE_SECRET_KEY,
// STRIPE_SKIP_SIGNATURE) are EXCLUDED from the allowlist — the stripe-webhook
// integration suite generates its own per-run crypto-random test secrets and
// does not need inherited Stripe credentials.
const INTEGRATION_ALLOWLIST = Object.freeze([
  'DATABASE_URL',           // REQUIRED — real test DB connection
  'SOCIAL_TEST_DATABASE_URL', // UNLOCK — social-* suites
  'REDIS_URL',              // REQUIRED — Redis connection
  'JWT_SECRET',             // REQUIRED (validateEnv REQUIRED_ALWAYS)
  'JWT_REFRESH_SECRET',     // REQUIRED (validateEnv REQUIRED_ALWAYS)
  'PORT',                   // REQUIRED (validateEnv REQUIRED_ALWAYS)
  'SERVICE_NAME',           // PLACEHOLDER — observability metadata
  'HEALTH_TOKEN',           // PLACEHOLDER — health endpoint auth
  'METRICS_TOKEN',          // PLACEHOLDER — metrics endpoint auth
  'PAYOUT_ENCRYPTION_KEY',  // PLACEHOLDER — blocks dotenv dev backfill
  'TOTP_ENCRYPTION_KEY',    // PLACEHOLDER — blocks dotenv dev backfill
  'TEST_DATABASE_URL',      // UNLOCK — dm-transaction, stripe-webhook, school-isolation suites
  'AUTH021_TEST_DATABASE_URL', // UNLOCK — attendance-grades, twoFactor-backup-concurrency
  'ISOLATED_REDIS_URL',     // UNLOCK — redis/socketio/bullmq isolation suites
  'HALQA_AUDIT_FAULT_INJECTION', // UNLOCK — voice.integration fault-injection flag
  'DB_HOST',                // UNLOCK — autoPromote suite
]);

// Path to the gitignored override file (never committed; .gitignore:14 covers it).
const OVERRIDE_FILE_PATH = path.join(BACKEND_ROOT, '.env.integration-local');

/**
 * Parse a KEY=VALUE override file without requiring dotenv.
 * Security rationale: values are never logged. File absence is not an error.
 * Returns a plain object mapping key → value for valid KEY=VALUE lines.
 * Lines starting with # and blank lines are ignored.
 * @param {string} filePath - Absolute path to the override file.
 * @returns {Record<string, string>}
 */
function loadOverrideFile(filePath) {
  try {
    const contents = fs.readFileSync(filePath, 'utf8');
    const result = {};
    for (const rawLine of contents.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eqIdx = line.indexOf('=');
      if (eqIdx < 1) continue; // skip malformed lines
      const key = line.slice(0, eqIdx).trim();
      const value = line.slice(eqIdx + 1).trim();
      if (key) result[key] = value;
    }
    return result;
  } catch (err) {
    if (err.code === 'ENOENT') return {}; // file absence is not an error
    throw err;
  }
}

/**
 * Build the sanitized child environment.
 *
 * Construction order:
 *   (a) System vars from SAFE_INHERITED_ENV (from inheritedEnv when present).
 *   (b) For each integration-allowlist var: use override-file value if present,
 *       else inherited env value if present, else omit entirely.
 *   (c) Force NODE_ENV='test' and HALQA_TEST_MODE='integration' unconditionally.
 *
 * Security rationale: a name not on either allowlist cannot enter childEnv.
 * SMTP_HOST, LIVEKIT credentials, Stripe credentials, MYSQL_PWD, etc. are
 * structurally absent — there is no code path that copies them.
 *
 * @param {Record<string, string>} inheritedEnv - Parent environment (default: process.env).
 * @param {Record<string, string>} overrides - Values from .env.integration-local.
 * @returns {Record<string, string>}
 */
function buildChildEnv(inheritedEnv, overrides) {
  if (inheritedEnv === undefined) inheritedEnv = process.env;
  if (overrides === undefined) overrides = {};

  const childEnv = {};

  // (a) Windows system vars — case-insensitive lookup to handle env var
  // name casing differences across shells and Node versions.
  for (const name of SAFE_INHERITED_ENV) {
    const actualKey = Object.keys(inheritedEnv).find(
      (k) => k.toLowerCase() === name.toLowerCase()
    );
    if (actualKey && inheritedEnv[actualKey] !== undefined) {
      childEnv[name] = inheritedEnv[actualKey];
    }
  }

  // (b) Integration allowlist: override file > inherited env > omit.
  for (const name of INTEGRATION_ALLOWLIST) {
    if (Object.prototype.hasOwnProperty.call(overrides, name)) {
      childEnv[name] = overrides[name];
    } else if (inheritedEnv[name] !== undefined) {
      childEnv[name] = inheritedEnv[name];
    }
    // If neither source has the var, it is simply absent from childEnv.
  }

  // (c) Force test mode unconditionally — these override any inherited or
  //     override-file values for NODE_ENV and HALQA_TEST_MODE.
  childEnv.NODE_ENV = 'test';
  childEnv.HALQA_TEST_MODE = 'integration';

  return childEnv;
}

/**
 * Main integration runner. Guarded with require.main so unit tests can import
 * this module without triggering a live integration run.
 */
function run() {
  const overrides = loadOverrideFile(OVERRIDE_FILE_PATH);
  const childEnv = buildChildEnv(process.env, overrides);

  // ── DATABASE_URL presence check (fail fast before preflight overhead) ────
  // Security rationale: preflight check 3 also validates the URL shape, but
  // aborting here gives a clearer message when the var is simply missing.
  if (!childEnv.DATABASE_URL) {
    process.stderr.write(
      'ERROR: DATABASE_URL is not set. Integration tests require a real database.\n' +
      'Set DATABASE_URL in backend/.env.integration-local (see integration-env.example).\n'
    );
    process.exit(1);
  }

  // ── Preflight: fail-closed safety checks before Jest spawns ─────────────
  // Security rationale: the preflight verifies database identity, credentials,
  // grant scoping, Redis DB index, and forbidden-var absence before any test
  // code can run. If the checks fail, the process exits with code 1 and a
  // clear summary message; Jest never starts.
  const preflight = require('./integration-preflight');
  preflight.runPreflight(childEnv).then((passed) => {
    if (!passed) {
      // runPreflight exits process on failure, but guard here too.
      process.stderr.write('[run-integration] Preflight failed. Integration run aborted.\n');
      process.exit(1);
    }
    spawnJest(childEnv);
  }).catch((err) => {
    process.stderr.write(`[run-integration] Preflight threw: ${err.message}\n`);
    process.exit(1);
  });
}

function spawnJest(childEnv) {
  const jestBin = require.resolve('jest/bin/jest');
  // CLI passthrough: any extra args (e.g. --ci, specific test file paths) are
  // forwarded to Jest so the caller can restrict which suites run.
  const extraArgs = process.argv.slice(2);

  const args = [
    '--max-old-space-size=1024',
    jestBin,
    '--config', INTEGRATION_CONFIG,
    '--runInBand',
    '--forceExit',
    ...extraArgs,
  ];

  // ── Spawn Jest with the sanitized child env ──────────────────────────────
  // Security rationale: childEnv replaces process.env entirely. No unreviewed
  // name from the parent session can reach the child process.
  const result = spawnSync(process.execPath, args, {
    cwd: BACKEND_ROOT,
    env: childEnv,
    stdio: 'inherit',
  });

  if (result.error) {
    process.stderr.write(`ERROR: Failed to spawn Jest: ${result.error.message}\n`);
    process.exit(1);
  }

  process.exit(typeof result.status === 'number' ? result.status : 1);
}

if (require.main === module) {
  run();
}

module.exports = { run, buildChildEnv, loadOverrideFile };
