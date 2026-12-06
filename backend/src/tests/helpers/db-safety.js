'use strict';
/**
 * Database safety guard (AUTH-020).
 *
 * Throws unless DATABASE_URL points at an isolated test database.
 * Intended to be called from beforeAll() in any test that touches real
 * Prisma, and from the integration Jest setup file.
 *
 * Guard conditions:
 *   - Throws when DATABASE_URL is empty/missing.
 *   - Throws when the URL names the application database (halqa_db).
 *   - Throws when the URL points at a production hostname.
 *   - Accepts URLs whose database name includes "test"
 *     (e.g. halqa_test on localhost or 127.0.0.1).
 */

// Hostnames that must never be used for tests: production markers and
// common managed-database endpoints (AWS RDS, Aiven, PlanetScale).
const PRODUCTION_HOST_PATTERN =
  /prod|production|\.rds\.amazonaws\.com$|\.aivencloud\.com$|\.psdb\.cloud$|planetscale/i;

function safetyError(message) {
  const error = new Error(`[TEST SAFETY] ${message}`);
  error.code = 'UNSAFE_TEST_DATABASE';
  return error;
}

function assertTestDatabase(url = process.env.DATABASE_URL || '') {
  if (!url) {
    throw safetyError(
      'DATABASE_URL is not set. Set it to a test database before running integration tests.'
    );
  }

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw safetyError('DATABASE_URL is not a valid URL.');
  }

  const host = (parsed.hostname || '').toLowerCase();
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\//, '')).toLowerCase();

  if (PRODUCTION_HOST_PATTERN.test(host)) {
    throw safetyError(
      `DATABASE_URL points at a production host (${host}). Never run tests against production.`
    );
  }

  if (url.includes('halqa_db') && !url.includes('halqa_test')) {
    throw safetyError(
      'DATABASE_URL points to the application database (halqa_db). Use halqa_test for integration tests.'
    );
  }

  if (!databaseName.includes('test')) {
    throw safetyError(
      `DATABASE_URL database "${databaseName}" is not a recognized test database. ` +
      'Test databases must have "test" in their name (e.g. halqa_test).'
    );
  }
}

module.exports = { assertTestDatabase };
