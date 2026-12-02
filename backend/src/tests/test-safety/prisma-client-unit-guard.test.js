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
    expect(SAFE_UNIT_TESTS).toHaveLength(201); // +1: csrf.security.test.js (RB-014), +1: infisical-integration.test.js (RB-003), +1: audio-progress-bookmark-download.test.js, +1: group-chat-p1-security.test.js (Group Chat P1 fixes), +1: group-chat-c1-c2.test.js (C1+C2), +1: dm-production-readiness.test.js (DM remediation), +1: realtime-sync.test.js (F-1 to F-4), +1: dm-block-fail-closed.test.js (DM-BLK-001/002/003), +1: dm-p2-privacy.test.js (DM-BLK-004/005), +1: rateLimiter.user.test.js (VULN-001), +1: vuln-002-school-access-tombstone.test.js, +1: vuln-004-otp-lockout.test.js, +1: vuln-006-group-media-ttl.test.js, +1: new-002-storage-default-ttl.test.js (NEW-002), +1: new-003-stripe-env-bypass.test.js (NEW-003), +1: new-001-school-access-legacy.test.js (NEW-001), +1: socket-revocation-e2e.test.js (Phase 2 E2E socket revocation), +1: socket-rate-limiter.test.js (SOCKET-RL-001), +1: social-realtime-phase2e.test.js (Phase 2E), +1: unit/bullmq-dead-letter.test.js (REM-H12), +1: unit/dm-transaction.test.js (REM-H10), +1: unit/stripe-webhook-security.test.js (REM-C03/SEC-T01), +1: unit/route-security-guards.test.js (Phase 10 SEC-007/008)
    expect(DESTRUCTIVE_TESTS).toHaveLength(24); // +1: social-block-http.integration.test.js (SOC-024, premerge-blockers), +1: integration/school-isolation.integration.test.js (REM-C05)
    expect(discovered).toHaveLength(225); // 201 safe + 24 destructive
    expect(SAFE_UNIT_TESTS).toContain(
      'src/tests/test-safety/prisma-client-unit-guard.test.js'
    );
    expect(SAFE_UNIT_TESTS).not.toEqual(expect.arrayContaining(DESTRUCTIVE_TESTS));
  });
});
