'use strict';
/**
 * db-safety.test.js — AUTH-020
 *
 * Pure unit tests for the assertTestDatabase() guard. No database
 * connection is made; only process.env.DATABASE_URL is manipulated.
 */
const { assertTestDatabase } = require('./helpers/db-safety');

const ORIGINAL_DB_URL = process.env.DATABASE_URL;

afterAll(() => {
  if (ORIGINAL_DB_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DB_URL;
});

describe('AUTH-020 database safety guard', () => {
  test('throws for the application database (halqa_db)', () => {
    process.env.DATABASE_URL = 'mysql://user:pass@localhost:3306/halqa_db';
    expect(() => assertTestDatabase()).toThrow(/application database \(halqa_db\)/);
  });

  test('throws for an empty DATABASE_URL', () => {
    delete process.env.DATABASE_URL;
    expect(() => assertTestDatabase()).toThrow(/DATABASE_URL is not set/);
    process.env.DATABASE_URL = '';
    expect(() => assertTestDatabase()).toThrow(/DATABASE_URL is not set/);
  });

  test('accepts 127.0.0.1 with the halqa_test database', () => {
    process.env.DATABASE_URL = 'mysql://user:pass@127.0.0.1:3307/halqa_test';
    expect(() => assertTestDatabase()).not.toThrow();
  });

  test('accepts a localhost URL with a _test database suffix', () => {
    process.env.DATABASE_URL = 'mysql://user:pass@localhost:3306/halqa_test';
    expect(() => assertTestDatabase()).not.toThrow();
  });

  test('throws for a production hostname', () => {
    process.env.DATABASE_URL = 'mysql://user:pass@halqa-prod.rds.amazonaws.com:3306/halqa_test';
    expect(() => assertTestDatabase()).toThrow(/production host/);
  });

  test('throws for a database name without "test"', () => {
    process.env.DATABASE_URL = 'mysql://user:pass@localhost:3306/halqa_staging';
    expect(() => assertTestDatabase()).toThrow(/not a recognized test database/);
  });
});
