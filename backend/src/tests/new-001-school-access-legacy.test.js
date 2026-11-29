'use strict';
/**
 * NEW-001: Legacy user.schoolId fallback removal regression tests
 * ─────────────────────────────────────────────────────────────────────────────
 * Verifies that requireSchoolAccess in schoolAuth.middleware.js no longer
 * grants access via the legacy user.schoolId fallback path.
 *
 * Before NEW-001: a user with no SchoolMembership record but whose User.schoolId
 * matched the requested schoolId was allowed through (M-8 FIX / pre-migration
 * compatibility path).
 *
 * After NEW-001: SchoolMembership is the sole authoritative source. No record
 * → 403, regardless of User.schoolId value.
 *
 * See: .agents/tasks/new-remediations/NEW-001-analysis.md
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
const { requireSchoolAccess } = require('../middleware/schoolAuth.middleware');

const SCHOOL_ID = 'school-new001';

function makeReq(userId, userSchoolId) {
  return {
    params:  { schoolId: SCHOOL_ID },
    headers: {},
    body:    {},
    query:   {},
    user:    { id: userId, role: 'MEMBER', schoolId: userSchoolId },
  };
}

function makeRes() {
  return {
    status: jest.fn().mockReturnThis(),
    json:   jest.fn().mockReturnThis(),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  require('../utils/redis').isRedisReady.mockReturnValue(false);
  require('../utils/redis').getCache.mockReturnValue(null);
  if (!prisma.schoolMembership) prisma.schoolMembership = {};
  prisma.schoolMembership.findFirst  = jest.fn();
  prisma.schoolMembership.findUnique = jest.fn();
});

describe('NEW-001: legacy user.schoolId fallback removed from requireSchoolAccess', () => {
  test('(1) no membership + user.schoolId === schoolId → 403 (legacy path denied)', async () => {
    // Before NEW-001 this returned next(). After NEW-001 it must return 403.
    prisma.schoolMembership.findFirst.mockResolvedValue(null);
    const req  = makeReq('user-1', SCHOOL_ID);
    const res  = makeRes();
    const next = jest.fn();

    await requireSchoolAccess(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('(2) ACTIVE SchoolMembership → next() called, no error', async () => {
    prisma.schoolMembership.findFirst.mockResolvedValue({
      id: 'mem-1', userId: 'user-2', schoolId: SCHOOL_ID,
      role: 'TEACHER', status: 'ACTIVE', deletedAt: null,
    });
    const req  = makeReq('user-2', null);
    const res  = makeRes();
    const next = jest.fn();

    await requireSchoolAccess(req, res, next);

    expect(next).toHaveBeenCalledWith();
    expect(res.status).not.toHaveBeenCalled();
  });

  test('(3) SUSPENDED SchoolMembership → 403', async () => {
    prisma.schoolMembership.findFirst.mockResolvedValue({
      id: 'mem-2', userId: 'user-3', schoolId: SCHOOL_ID,
      role: 'STUDENT', status: 'SUSPENDED', deletedAt: null,
    });
    const req  = makeReq('user-3', null);
    const res  = makeRes();
    const next = jest.fn();

    await requireSchoolAccess(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('(4) INACTIVE SchoolMembership → 403', async () => {
    prisma.schoolMembership.findFirst.mockResolvedValue({
      id: 'mem-3', userId: 'user-4', schoolId: SCHOOL_ID,
      role: 'STUDENT', status: 'INACTIVE', deletedAt: null,
    });
    const req  = makeReq('user-4', null);
    const res  = makeRes();
    const next = jest.fn();

    await requireSchoolAccess(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('(5) no membership + user.schoolId = null → 403', async () => {
    prisma.schoolMembership.findFirst.mockResolvedValue(null);
    const req  = makeReq('user-5', null);
    const res  = makeRes();
    const next = jest.fn();

    await requireSchoolAccess(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('(6) no membership + user.schoolId = different school → 403', async () => {
    prisma.schoolMembership.findFirst.mockResolvedValue(null);
    // user.schoolId points to a different school than the requested schoolId
    const req  = makeReq('user-6', 'school-b');
    const res  = makeRes();
    const next = jest.fn();

    await requireSchoolAccess(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });
});
