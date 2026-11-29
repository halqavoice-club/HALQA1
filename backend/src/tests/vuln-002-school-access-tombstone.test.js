'use strict';
/**
 * VULN-002: requireSchoolAccess tombstone test
 * ─────────────────────────────────────────────────────────────────────────────
 * Verifies that:
 *   1. The deprecated requireSchoolAccess in auth.middleware.js now errors loudly
 *      instead of silently bypassing SchoolMembership checks.
 *   2. The correct requireSchoolAccess in schoolAuth.middleware.js rejects users
 *      whose SchoolMembership status is SUSPENDED.
 *
 * NOTE: The SUSPENDED membership rejection path is already covered by the
 * comprehensive test suite in school-auth.test.js (see "Suspended membership
 * is rejected" describe block). This file documents the VULN-002 tombstone and
 * verifies the deprecated function is disabled.
 */

jest.mock('../utils/prisma', () => ({
  schoolMembership: {
    findFirst:  jest.fn(),
    findUnique: jest.fn(),
  },
  $disconnect: jest.fn(),
}));

jest.mock('../utils/redis', () => ({
  isRedisReady: jest.fn(() => false),
  getCache:     jest.fn(() => null),
  setCache:     jest.fn(),
  deleteCache:  jest.fn(),
}));

const prisma = require('../utils/prisma');

describe('VULN-002: requireSchoolAccess tombstone in auth.middleware.js', () => {
  test('calling requireSchoolAccess from auth.middleware.js calls next(error) — it is tombstoned', (done) => {
    const { requireSchoolAccess } = require('../middleware/auth.middleware');

    const req  = { params: { schoolId: 'school-a' }, headers: {}, body: {}, user: { id: 'u1', schoolId: 'school-a' } };
    const res  = {};
    const next = (err) => {
      // Must be called with an Error, not undefined
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toMatch(/VULN-002/);
      done();
    };

    requireSchoolAccess(req, res, next);
  });
});

describe('VULN-002: requireSchoolAccess in schoolAuth.middleware.js rejects SUSPENDED membership', () => {
  /**
   * This path is also covered by school-auth.test.js "Suspended membership is rejected".
   * The test below is a direct unit test of the middleware function itself without an
   * HTTP layer, confirming that the SchoolMembership-aware implementation in
   * schoolAuth.middleware.js rejects SUSPENDED status correctly.
   */
  test('SUSPENDED membership → 403, next() not called', async () => {
    const { requireSchoolAccess } = require('../middleware/schoolAuth.middleware');

    prisma.schoolMembership.findFirst.mockResolvedValue({
      id: 'mem-1',
      userId:   'u-teacher',
      schoolId: 'school-a',
      role:     'TEACHER',
      status:   'SUSPENDED',
    });
    prisma.schoolMembership.findUnique.mockResolvedValue(null);

    const req = {
      params:  { schoolId: 'school-a' },
      headers: {},
      body:    {},
      query:   {},
      user:    { id: 'u-teacher', role: 'TEACHER', schoolId: 'school-a' },
    };

    let statusCode;
    let jsonBody;
    const res = {
      status: (code) => { statusCode = code; return res; },
      json:   (body) => { jsonBody  = body;  return res; },
    };
    const next = jest.fn();

    await requireSchoolAccess(req, res, next);

    expect(statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });

  test('ACTIVE membership → next() called with no error', async () => {
    const { requireSchoolAccess } = require('../middleware/schoolAuth.middleware');

    prisma.schoolMembership.findFirst.mockResolvedValue({
      id:       'mem-2',
      userId:   'u-teacher',
      schoolId: 'school-a',
      role:     'TEACHER',
      status:   'ACTIVE',
    });
    prisma.schoolMembership.findUnique.mockResolvedValue(null);

    const req = {
      params:  { schoolId: 'school-a' },
      headers: {},
      body:    {},
      query:   {},
      user:    { id: 'u-teacher', role: 'TEACHER', schoolId: 'school-a' },
    };

    const res  = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    await requireSchoolAccess(req, res, next);

    expect(next).toHaveBeenCalledWith(); // called with no arguments → success
    expect(res.status).not.toHaveBeenCalled();
  });
});
