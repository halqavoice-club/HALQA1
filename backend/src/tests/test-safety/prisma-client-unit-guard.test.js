'use strict';

const net = require('net');
const {
  SAFE_UNIT_TESTS,
  DESTRUCTIVE_TESTS,
} = require('../../../test-safety/safe-test-manifest');
const {
  auditClassification,
  discoverTestFiles,
} = require('../../../test-safety/run-jest');

const BLOCKED_ERROR_CODE = 'UNIT_MODE_PRISMA_CONSTRUCTION_BLOCKED';

function expectConstructionBlocked(PrismaClient) {
  let thrown;

  try {
    new PrismaClient();
  } catch (error) {
    thrown = error;
  }

  expect(thrown).toEqual(expect.objectContaining({ code: BLOCKED_ERROR_CODE }));
  expect(thrown.message).not.toMatch(/mysql:\/\//i);
}

describe('approved unit-mode PrismaClient construction guard', () => {
  test('blocks direct PrismaClient construction before any socket connection', () => {
    const connectSpy = jest.spyOn(net.Socket.prototype, 'connect');
    const { PrismaClient } = require('@prisma/client');

    expectConstructionBlocked(PrismaClient);
    expect(connectSpy).not.toHaveBeenCalled();
  });

  test('preserves Prisma namespace enums required by application modules', () => {
    const { Prisma } = require('@prisma/client');

    expect(Prisma.TransactionIsolationLevel.ReadCommitted).toBe('ReadCommitted');
  });

  test('preserves Decimal, Prisma errors, and SQL helpers', () => {
    const prismaPackage = require('@prisma/client');

    expect(prismaPackage.Prisma.Decimal).toBeDefined();
    expect(prismaPackage.Prisma.PrismaClientKnownRequestError).toBeDefined();
    expect(prismaPackage.Prisma.sql).toEqual(expect.any(Function));
  });

  test('preserves the shared Prisma manual mock', () => {
    jest.mock('../../utils/prisma');
    const prisma = require('../../utils/prisma');

    expect(prisma.user.findUnique).toEqual(expect.any(Function));
    expect(jest.isMockFunction(prisma.user.findUnique)).toBe(true);
  });

  test('jest.resetModules does not bypass the construction guard', () => {
    jest.resetModules();
    const { PrismaClient } = require('@prisma/client');

    expectConstructionBlocked(PrismaClient);
  });

  test('jest.isolateModules does not bypass the construction guard', () => {
    jest.isolateModules(() => {
      const { PrismaClient } = require('@prisma/client');
      expectConstructionBlocked(PrismaClient);
    });
  });

  test('discovery remains complete and all destructive suites remain excluded', () => {
    const discovered = discoverTestFiles(process.cwd());

    expect(() => auditClassification(discovered)).not.toThrow();
    expect(SAFE_UNIT_TESTS).toHaveLength(248); // 244 (main: email-redos+notification-xss+sanitize-redos) + 2 (HARDENING-PHASE6: run-integration+integration-preflight) - 1 (removed undeclared) + 1 (A-01) + 1 (load-env-guard) + 1 (voice-a01-member-router)
    expect(DESTRUCTIVE_TESTS).toHaveLength(33); // unchanged
    expect(discovered).toHaveLength(281); // 248 safe + 33 destructive
    expect(SAFE_UNIT_TESTS).toContain(
      'src/tests/test-safety/prisma-client-unit-guard.test.js'
    );
    expect(SAFE_UNIT_TESTS).not.toEqual(expect.arrayContaining(DESTRUCTIVE_TESTS));
  });

  test('A-01 suite is classified as SAFE and hardening registrations persist', () => {
    const A01_SUITE = 'src/tests/voice-a01-member-router-security.test.js';
    const allClassified = [...SAFE_UNIT_TESTS, ...DESTRUCTIVE_TESTS];

    // A-01 suite is now classified as SAFE.
    expect(SAFE_UNIT_TESTS).toContain(A01_SUITE);
    expect(allClassified.filter(f => f.includes('voice-a01-member-router-security'))).toHaveLength(1);

    // Both integration-hardening suites stay registered.
    expect(SAFE_UNIT_TESTS).toContain('src/tests/test-safety/run-integration.test.js');
    expect(SAFE_UNIT_TESTS).toContain('src/tests/test-safety/integration-preflight.test.js');

    // Count consistency for the corrected lineage.
    expect(SAFE_UNIT_TESTS).toHaveLength(248);
    expect(DESTRUCTIVE_TESTS).toHaveLength(33);
    expect(new Set(allClassified).size).toBe(allClassified.length); // exactly-once listing
  });

  test('auditClassification throws when a filesystem file is not in either manifest list', () => {
    const { SAFE_UNIT_TESTS, DESTRUCTIVE_TESTS } = require('../../../test-safety/safe-test-manifest');
    const { auditClassification } = require('../../../test-safety/run-jest');
    // Build a manifest tree that is missing one discovered file so the unclassified path fires.
    // Use a file that actually exists on disk: take the real discovered set, pick a file from
    // SAFE_UNIT_TESTS, and pass a manifest tree that omits it from safe while leaving it discovered.
    const safe = [...SAFE_UNIT_TESTS];
    const removed = safe.splice(0, 1); // remove the first entry from safe copy
    // auditClassification receives (existingTestFiles) and checks all classified files exist
    // and all discovered files are classified. We need the inverse: an extra discovered file
    // that is not in safe or destructive. Use a synthetic path guaranteed not to be classified:
    const unclassifiedFile = 'src/tests/definitely-not-classified.test.js';
    const existingWithExtra = [...SAFE_UNIT_TESTS, ...DESTRUCTIVE_TESTS, unclassifiedFile];
    expect(() => auditClassification(existingWithExtra)).toThrow(/unclassified test file/);
  });

  test('auditClassification throws when a classified file is missing from the filesystem', () => {
    const { SAFE_UNIT_TESTS, DESTRUCTIVE_TESTS } = require('../../../test-safety/safe-test-manifest');
    const { auditClassification } = require('../../../test-safety/run-jest');
    // Pass a filesystem list that omits a file that IS in SAFE_UNIT_TESTS.
    // wallet.test.js is a stable entry — update this comment if it is ever removed from the manifest.
    const fileSetWithoutWallet = [...SAFE_UNIT_TESTS, ...DESTRUCTIVE_TESTS]
      .filter((f) => f !== 'src/tests/wallet.test.js');
    expect(() => auditClassification(fileSetWithoutWallet)).toThrow(
      /classified test file is missing: src\/tests\/wallet\.test\.js/
    );
  });
});
