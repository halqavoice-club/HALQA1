'use strict';

/**
 * Post-audit fix tests — SEC-001 / SEC-002 / SEC-006 (audit blocker 3)
 * ─────────────────────────────────────────────────────────────────────────────
 * Exercises the REAL middleware instances mounted on the routes:
 *
 *   - requireSchoolMember('id')  — imported from schoolAuth.middleware, the same
 *     module school.routes.js now guards GET /:id/stats with (SEC-002).
 *   - resolveSchoolRecordAccess  — exported from school.routes.js, the actual
 *     projection gate on GET /:id (SEC-001).
 *   - listLiveClasses           — the real controller; proves the list SQL is
 *     membership-scoped so a non-member cannot enumerate another school's
 *     streams (SEC-006).
 *
 * No middleware is re-implemented inside this file.
 */

// ─── Shared mocks ─────────────────────────────────────────────────────────────
jest.mock('../../utils/prisma', () => ({
  schoolMembership: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn() },
  schoolSettings:   { findUnique: jest.fn() },
  school:           { findMany: jest.fn(), count: jest.fn() },
  student:          { count: jest.fn() },
  teacher:          { count: jest.fn() },
  class:            { count: jest.fn() },
  guardian:         { count: jest.fn() },
  $queryRawUnsafe:  jest.fn(),
}));

jest.mock('../../utils/redis', () => ({
  isRedisReady: () => false,
  getCache: jest.fn().mockResolvedValue(null),
  setCache: jest.fn().mockResolvedValue(null),
  deleteCache: jest.fn().mockResolvedValue(null),
}));

jest.mock('../../utils/jwt', () => ({
  verifyAccessToken: jest.fn(() => ({ userId: 'u1' })),
}));

jest.mock('../../utils/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));

// Live-class controller dependency chain (same set as live-class-p0-security.test.js)
jest.mock('../../sockets', () => ({ getIo: jest.fn(() => null) }));
jest.mock('../../utils/feedLive', () => ({
  broadcastLiveStart: jest.fn(),
  broadcastLiveEnd:   jest.fn(),
}));
jest.mock('../../services/queue.service', () => ({
  queueBulkNotifications: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('livekit-server-sdk', () => ({
  AccessToken: jest.fn().mockImplementation(() => ({
    addGrant: jest.fn(),
    toJwt:    jest.fn().mockResolvedValue('mock.jwt.token'),
  })),
  RoomServiceClient: jest.fn().mockImplementation(() => ({
    removeParticipant: jest.fn().mockResolvedValue({}),
  })),
}));

// Keep the real schoolAuth middleware (requireSchoolMember, loadMembership) but
// stub getSchoolMemberships, which listLiveClasses uses to resolve the caller's
// active memberships.
jest.mock('../../middleware/schoolAuth.middleware', () => {
  const actual = jest.requireActual('../../middleware/schoolAuth.middleware');
  return { ...actual, getSchoolMemberships: jest.fn() };
});

const prisma = require('../../utils/prisma');
const schoolAuth = require('../../middleware/schoolAuth.middleware');
const schoolRoutes = require('../../routes/school.routes');
const schoolCtrl = require('../../controllers/school.controller');
const liveCtrl = require('../../controllers/live-class.controller');

const { requireSchoolMember } = schoolAuth;
const { resolveSchoolRecordAccess } = schoolRoutes;

// ─── Helpers ─────────────────────────────────────────────────────────────────
function mockReq(overrides = {}) {
  return {
    headers: {},
    user: { id: 'u-1', role: 'STUDENT', schoolId: null },
    params: { id: 'school-1' },
    body: {},
    query: {},
    ...overrides,
  };
}

function mockRes() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json   = jest.fn().mockReturnValue(res);
  return res;
}

beforeEach(() => jest.clearAllMocks());

// ─── SEC-002: GET /schools/:id/stats — requireSchoolMember('id') ─────────────
describe('SEC-002 — GET /:id/stats guard (requireSchoolMember)', () => {

  it('blocks a non-member (no membership record) with 403', async () => {
    prisma.schoolMembership.findFirst.mockResolvedValue(null); // loadMembership miss
    const req = mockReq(); // STUDENT, params.id = school-1
    const res = mockRes();
    const next = jest.fn();

    await requireSchoolMember('id')(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('blocks SUPER_ADMIN (platform role) with 403 even with a membership record', async () => {
    prisma.schoolMembership.findFirst.mockResolvedValue({ role: 'SCHOOL_ADMIN', status: 'ACTIVE' });
    const req = mockReq({ user: { id: 'u-1', role: 'SUPER_ADMIN', schoolId: null } });
    const res = mockRes();
    const next = jest.fn();

    await requireSchoolMember('id')(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('blocks a SUSPENDED membership with 403', async () => {
    prisma.schoolMembership.findFirst.mockResolvedValue({ role: 'TEACHER', status: 'SUSPENDED' });
    const req = mockReq();
    const res = mockRes();
    const next = jest.fn();

    await requireSchoolMember('id')(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('blocks a PENDING membership with 403', async () => {
    prisma.schoolMembership.findFirst.mockResolvedValue({ role: 'TEACHER', status: 'PENDING' });
    const req = mockReq();
    const res = mockRes();
    const next = jest.fn();

    await requireSchoolMember('id')(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('admits an ACTIVE member and attaches the school context', async () => {
    prisma.schoolMembership.findFirst.mockResolvedValue({ id: 'm-1', role: 'TEACHER', status: 'ACTIVE', schoolId: 'school-1' });
    const req = mockReq();
    const res = mockRes();
    const next = jest.fn();

    await requireSchoolMember('id')(req, res, next);

    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
    expect(req.schoolId).toBe('school-1');
    expect(req.schoolMembership.role).toBe('TEACHER');
  });

  it('controller getSchoolStats returns counts once the guard passes', async () => {
    prisma.student.count.mockResolvedValue(5);
    prisma.teacher.count.mockResolvedValue(3);
    prisma.class.count.mockResolvedValue(2);
    prisma.guardian.count.mockResolvedValue(1);

    const req = mockReq();
    const res = mockRes();
    await schoolCtrl.getSchoolStats(req, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(200);
    const payload = res.json.mock.calls[0][0];
    expect(payload.data).toEqual({ students: 5, teachers: 3, classes: 2, guardians: 1 });
  });
});

// ─── SEC-001: GET /schools/:id — projection for non-members ───────────────────
describe('SEC-001 — GET /:id projection (resolveSchoolRecordAccess + getSchool)', () => {

  const FULL_ROW = {
    id: 'school-1', name: 'Nurul Yaqin', slug: 'nurul-yaqin', type: 'school',
    description: 'desc', address: '123 St', city: 'City', state: 'ST', country: 'US',
    phone: '+15550001111', email: 'info@school.test', website: 'https://x.test',
    logoUrl: null, timezone: 'America/New_York', isActive: 1,
    deletedAt: null, createdAt: new Date(), updatedAt: new Date(),
  };

  it('non-member receives the public projection (no settings / phone / email / address)', async () => {
    prisma.schoolMembership.findUnique.mockResolvedValue(null);
    prisma.$queryRawUnsafe.mockResolvedValue([FULL_ROW]);

    const req = mockReq({ user: { id: 'u-1', role: 'STUDENT', schoolId: 'school-9' } });
    const res = mockRes();
    const next = jest.fn();

    await resolveSchoolRecordAccess(req, res, next);
    expect(req.schoolFullRecord).toBe(false);
    expect(next).toHaveBeenCalled();

    await schoolCtrl.getSchool(req, res, jest.fn());
    expect(prisma.schoolSettings.findUnique).not.toHaveBeenCalled();

    const data = res.json.mock.calls[0][0].data;
    expect(data.name).toBe('Nurul Yaqin');
    expect(data.settings).toBeUndefined();
    expect(data.phone).toBeUndefined();
    expect(data.email).toBeUndefined();
    expect(data.address).toBeUndefined();
    expect(data.timezone).toBeUndefined();
    expect(data.isActive).toBeUndefined();
  });

  it('ACTIVE member of this school receives the full record with settings', async () => {
    prisma.schoolMembership.findUnique.mockResolvedValue({ status: 'ACTIVE' });
    prisma.$queryRawUnsafe.mockResolvedValue([FULL_ROW]);
    prisma.schoolSettings.findUnique.mockResolvedValue({ schoolId: 'school-1', allowComments: true });

    const req = mockReq();
    const res = mockRes();
    const next = jest.fn();

    await resolveSchoolRecordAccess(req, res, next);
    expect(req.schoolFullRecord).toBe(true);

    await schoolCtrl.getSchool(req, res, jest.fn());
    const data = res.json.mock.calls[0][0].data;
    expect(data.settings).toEqual({ schoolId: 'school-1', allowComments: true });
    expect(data.phone).toBe('+15550001111');
  });

  it('legacy SCHOOL_ADMIN whose User.schoolId matches gets the full record', async () => {
    prisma.schoolMembership.findUnique.mockResolvedValue(null);

    const req = mockReq({ user: { id: 'u-1', role: 'SCHOOL_ADMIN', schoolId: 'school-1' } });
    const res = mockRes();
    const next = jest.fn();

    await resolveSchoolRecordAccess(req, res, next);
    expect(req.schoolFullRecord).toBe(true);
  });

  it('membership in a DIFFERENT school does not grant the full record', async () => {
    // findUnique is keyed by (userId, schoolId) = (u-1, school-1) — return an
    // INACTIVE membership to prove status is enforced, not just presence.
    prisma.schoolMembership.findUnique.mockResolvedValue({ status: 'INACTIVE' });

    const req = mockReq();
    const res = mockRes();
    const next = jest.fn();

    await resolveSchoolRecordAccess(req, res, next);
    expect(req.schoolFullRecord).toBe(false);
  });
});

// ─── SEC-006: GET /live-classes — membership scoping in listLiveClasses ──────
describe('SEC-006 — GET / (listLiveClasses) membership scoping', () => {

  function sqlCalls() {
    return prisma.$queryRawUnsafe.mock.calls.map(c => c[0]);
  }

  it('a non-member enumerates NO school streams — SQL restricts to PUBLIC only', async () => {
    schoolAuth.getSchoolMemberships.mockResolvedValue([]);
    prisma.$queryRawUnsafe.mockImplementation(async (sql) => {
      // The rows query also contains a COUNT(*) subquery — match only the
      // standalone count statement.
      if (/^\s*SELECT COUNT\(\*\) as total/.test(sql)) return [{ total: 0 }];
      return [];
    });

    const req = mockReq({ params: {}, user: { id: 'u-1', role: 'STUDENT', schoolId: null } });
    const res = mockRes();
    await liveCtrl.listLiveClasses(req, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(200);
    const allSql = sqlCalls().join('\n');
    expect(allSql).toContain("lc.stream_type = 'PUBLIC'");
    expect(allSql).not.toContain('lc.schoolId IN');
    expect(res.json.mock.calls[0][0].data.items).toEqual([]);
  });

  it('a non-member requesting streamType=SCHOOL gets 400 (no school context)', async () => {
    schoolAuth.getSchoolMemberships.mockResolvedValue([]);
    const req = mockReq({ params: {}, query: { streamType: 'SCHOOL' }, user: { id: 'u-1', role: 'STUDENT', schoolId: null } });
    const res = mockRes();
    await liveCtrl.listLiveClasses(req, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('a member sees school streams scoped to their own school id only', async () => {
    schoolAuth.getSchoolMemberships.mockResolvedValue([{ schoolId: 'school-a', role: 'STUDENT', status: 'ACTIVE' }]);
    prisma.$queryRawUnsafe.mockImplementation(async (sql, ...params) => {
      if (sql.includes('COUNT(*)')) return [{ total: 1 }];
      return [{ id: 'lc-1', streamType: 'SCHOOL', schoolId: 'school-a', participant_count: 0 }];
    });

    const req = mockReq({ params: {}, user: { id: 'u-1', role: 'STUDENT', schoolId: null } });
    const res = mockRes();
    await liveCtrl.listLiveClasses(req, res, jest.fn());

    const memberCall = prisma.$queryRawUnsafe.mock.calls.find(c => c[0].includes('lc.schoolId IN'));
    expect(memberCall).toBeDefined();
    expect(memberCall[1]).toBe('school-a');          // only the caller's school bound
    expect(memberCall[0]).not.toContain('school-1'); // no other school literal in SQL
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('a legacy user (User.schoolId set, no memberships) keeps their school scope', async () => {
    schoolAuth.getSchoolMemberships.mockResolvedValue([]);
    prisma.$queryRawUnsafe.mockImplementation(async (sql) => {
      // The rows query also contains a COUNT(*) subquery — match only the
      // standalone count statement.
      if (/^\s*SELECT COUNT\(\*\) as total/.test(sql)) return [{ total: 0 }];
      return [];
    });

    const req = mockReq({ params: {}, user: { id: 'u-1', role: 'TEACHER', schoolId: 'school-b' } });
    const res = mockRes();
    await liveCtrl.listLiveClasses(req, res, jest.fn());

    const memberCall = prisma.$queryRawUnsafe.mock.calls.find(c => c[0].includes('lc.schoolId IN'));
    expect(memberCall[1]).toBe('school-b');
  });

  it('SUPER_ADMIN (platform role) is NOT granted school visibility', async () => {
    schoolAuth.getSchoolMemberships.mockResolvedValue([{ schoolId: 'school-a', status: 'ACTIVE' }]);
    prisma.$queryRawUnsafe.mockImplementation(async (sql) => {
      // The rows query also contains a COUNT(*) subquery — match only the
      // standalone count statement.
      if (/^\s*SELECT COUNT\(\*\) as total/.test(sql)) return [{ total: 0 }];
      return [];
    });

    const req = mockReq({ params: {}, user: { id: 'u-1', role: 'SUPER_ADMIN', schoolId: 'school-a' } });
    const res = mockRes();
    await liveCtrl.listLiveClasses(req, res, jest.fn());

    expect(schoolAuth.getSchoolMemberships).not.toHaveBeenCalled();
    const allSql = sqlCalls().join('\n');
    expect(allSql).not.toContain('lc.schoolId IN');
    expect(allSql).toContain("lc.stream_type = 'PUBLIC'");
  });
});
