'use strict';

/**
 * Guarded application environment loader (S3-03).
 *
 * Security rationale: backend/src/app.js used to call dotenv.config()
 * unconditionally. In the hardened integration launcher the Jest child is
 * spawned with an allowlisted environment, so that call resolved backend/.env
 * (cwd = BACKEND_ROOT) and backfilled every allowlist-omitted development
 * credential (SMTP_*, LIVEKIT_*, STRIPE_*, GOOGLE_CLIENT_ID, MYSQL_PWD,
 * ADMIN_IP_ALLOWLIST, INFISICAL_CLIENT_ID) into process.env AFTER the
 * integration preflight's forbidden-var check had already passed.
 *
 * The guard declines the load in launcher-managed test modes. It performs no
 * substitution: it never writes process.env, never fabricates values, and never
 * overrides launcher-supplied childEnv entries (in the loading branch dotenv's
 * own non-override semantics apply, exactly as before).
 */

const dotenv = require('dotenv');

// Modes owned by the hardened launchers (run-jest.js, run-integration.js,
// jest-unit.setup.js, jest-integration.setup.js). The flag is forced into the
// child environment pre-spawn by both launchers and re-asserted by both Jest
// setupFiles, so any app.js module load inside a test child sees one of these
// values. Any other value — including unset (dev/prod startup) — loads .env
// exactly as dotenv.config() does today.
//
// Exported for testing purposes only; do not add new callers — the guard mode
// set is an internal invariant of this module.
const GUARDED_TEST_MODES = new Set(['integration', 'unit']);

function loadAppEnv(options) {
  // Evaluated per call, never memoized at module load: the guard must track the
  // current process.env.HALQA_TEST_MODE so a first require before the flag is
  // set cannot pin a stale decision, and double calls stay idempotent.
  if (GUARDED_TEST_MODES.has(process.env.HALQA_TEST_MODE)) {
    return Object.freeze({ skipped: true, mode: process.env.HALQA_TEST_MODE });
  }
  // dotenv.config(undefined) is equivalent to dotenv.config() in dotenv >=16.x.
  // When options is undefined, configDotenv(options) evaluates 'options && options.path'
  // as falsy, applying the default process.cwd()/.env resolution — identical to the
  // no-argument form. This assumption was verified against dotenv ^16.4.1 source.
  // RE-VERIFY on any dotenv major-version upgrade before deploying.
  return dotenv.config(options);
}

module.exports = { loadAppEnv, GUARDED_TEST_MODES };
