'use strict';
/**
 * ADMIN ASSIGN-ADMIN — POST /api/v1/admin/schools/:schoolId/assign-admin (unit)
 * ─────────────────────────────────────────────────────────────────────────────
 * Covers the first-administrator assignment endpoint for platform-provisioned
 * schools:
 *
 *   A-01  SUPER_ADMIN assigns admin → 201, SCHOOL_ADMIN membership created
 *   A-02  Target user does not exist → 404
 *   A-03  School does not exist → 404
 *   A-04  Non-SUPER_ADMIN (MEMBER) → 403
 *   A-05  Duplicate assignment (active membership exists) → 409
 *   A-06  Self-assignment → 400
 *   A-07  Audit log row created inside the transaction
 *   A-08  Membership cache invalidated for target+school
 *   A-09  Target's User.role unchanged (no prisma.user.update at all)
 *   A-10  Attempt to assign SUPER_ADMIN membership role → 400 (guard)
 */

jest.mock('../utils/prisma');
jest.mock('../utils/redis', () => ({
  isRedisReady:       jest.fn(() => true),   // cache paths active so A-08 is observable
  getCache:           jest.fn().mockResolvedValue(null), // auth cache always misses
  setCache:           jest.fn().mockResolvedValue(undefined),
  deleteCache:        jest.fn().mockResolvedValue(undefined),
  deleteCachePattern: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../utils/jwt', () => ({ verifyAccessToken: jest.fn() }));

const request = require('supertest');
const express = require('express');
const prisma = require('../utils/prisma');
const redis = require('../utils/redis');
const { verifyAccessToken } = require('../utils/jwt');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/admin/schools', require('../routes/admin-school.routes'));
  app.use((err, req, res, _next) => {
    res.status(err.status || err.statusCode || 500).json({ success: false, message: err.message });
  });
  return app;
}

const ADMIN_ID  = '11111111-1111-4111-8111-111111111111';
const TARGET_ID = '22222222-2222-4222-8222-222222222222';
const SCHOOL_ID = '33333333-3333-4333-8333-333333333333';

const SCHOOL = { id: SCHOOL_ID, name: 'Provisioned School', isActive: true };
const ADMIN  = { id: ADMIN_ID, role: 'SUPER_ADMIN', status: 'ACTIVE', email: 'admin@halqa.test', deletedAt: null };
const TARGET = { id: TARGET_ID, role: 'MEMBER', status: 'ACTIVE', email: 'target@halqa.test', firstName: 'Target', lastName: 'User', deletedAt: null };

let txSchoolMembershipUpsert;
let txAuditLogCreate;

function setupAdmin(callerRole = 'SUPER_ADMIN') {
  verifyAccessToken.mockReturnValue({ userId: ADMIN_ID });
  const caller = { ...ADMIN, role: callerRole };
  prisma.user.findUnique.mockImplementation(({ where }) => {
    if (where.id === ADMIN_ID || where.email === ADMIN.email) return Promise.resolve(caller);
    if (where.id === TARGET_ID || where.email === TARGET.email) return Promise.resolve(TARGET);
    return Promise.resolve(null);
  });
  return caller;
}

function setupSchool() {
  prisma.school.findUnique.mockImplementation(({ where }) => {
    if (where.id === SCHOOL_ID) return Promise.resolve(SCHOOL);
    return Promise.resolve(null);
  });
}

function setupNoExistingMembership() {
  prisma.schoolMembership.findUnique.mockResolvedValue(null);
}

function setupTx() {
  txSchoolMembershipUpsert = jest.fn(async (args) => ({
    id: 'membership-1', ...args.create, joinedAt: new Date()
  }));
  txAuditLogCreate = jest.fn(async (args) => ({ id: 'audit-1', ...args.data }));
  prisma.$transaction.mockImplementation(async (fn) => fn({
    schoolMembership: { upsert: txSchoolMembershipUpsert },
    auditLog:        { create: txAuditLogCreate },
  }));
}

function post(body = {}) {
  return request(buildApp())
    .post(`/api/v1/admin/schools/${SCHOOL_ID}/assign-admin`)
    .set('Authorization', `Bearer t-${ADMIN_ID}`)
    .send(body);
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('ADMIN ASSIGN-ADMIN — POST /api/v1/admin/schools/:schoolId/assign-admin', () => {
  test('A-01: SUPER_ADMIN assigns admin → 201, SCHOOL_ADMIN membership created', async () => {
    setupAdmin();
    setupSchool();
    setupNoExistingMembership();
    setupTx();

    const res = await post({ email: TARGET.email });

    expect(res.status).toBe(201);
    expect(res.body.data.membership.role).toBe('SCHOOL_ADMIN');
    expect(txSchoolMembershipUpsert).toHaveBeenCalledTimes(1);
    const args = txSchoolMembershipUpsert.mock.calls[0][0];
    expect(args.create).toEqual(expect.objectContaining({
      userId: TARGET_ID,
      schoolId: SCHOOL_ID,
      role: 'SCHOOL_ADMIN',       // never SUPER_ADMIN
      status: 'ACTIVE',
      invitedBy: ADMIN_ID,
    }));
  });

  test('A-02: target user does not exist → 404', async () => {
    setupAdmin();
    setupSchool();
    setupNoExistingMembership();
    prisma.user.findUnique.mockImplementation(({ where }) => {
      if (where.id === ADMIN_ID) return Promise.resolve(ADMIN);
      return Promise.resolve(null); // no target
    });

    const res = await post({ userId: '99999999-9999-4999-8999-999999999999' });
    expect(res.status).toBe(404);
  });

  test('A-03: school does not exist → 404', async () => {
    setupAdmin();
    prisma.school.findUnique.mockResolvedValue(null);

    const res = await post({ email: TARGET.email });
    expect(res.status).toBe(404);
  });

  test('A-04: non-SUPER_ADMIN (MEMBER) is denied (403)', async () => {
    setupAdmin('MEMBER');

    const res = await post({ email: TARGET.email });
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/insufficient permissions/i);
  });

  test('A-05: duplicate assignment (active membership exists) → 409', async () => {
    setupAdmin();
    setupSchool();
    prisma.schoolMembership.findUnique.mockResolvedValue({
      id: 'existing-1', userId: TARGET_ID, schoolId: SCHOOL_ID, role: 'SCHOOL_ADMIN', status: 'ACTIVE'
    });

    const res = await post({ email: TARGET.email });
    expect(res.status).toBe(409);
  });

  test('A-06: self-assignment is rejected (400)', async () => {
    setupAdmin();
    setupSchool();
    setupNoExistingMembership();
    setupTx();

    const res = await post({ email: ADMIN.email }); // target resolves to the admin themselves
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/cannot assign.*themselves|themselves/i);
    expect(txSchoolMembershipUpsert).not.toHaveBeenCalled();
  });

  test('A-07: audit log row created inside the transaction', async () => {
    setupAdmin();
    setupSchool();
    setupNoExistingMembership();
    setupTx();

    await post({ email: TARGET.email });

    expect(txAuditLogCreate).toHaveBeenCalledTimes(1);
    const data = txAuditLogCreate.mock.calls[0][0].data;
    expect(data.userId).toBe(ADMIN_ID);            // actor
    expect(data.schoolId).toBe(SCHOOL_ID);
    expect(data.action).toBe('CREATE');
    expect(data.entity).toBe('school_membership');
    expect(data.entityId).toBe('membership-1');
    expect(data.newValues).toEqual(expect.objectContaining({
      assignedAdmin: TARGET_ID,                    // recipient
      assignedBy: ADMIN_ID,
      role: 'SCHOOL_ADMIN',
    }));
  });

  test('A-08: membership cache invalidated for target+school', async () => {
    setupAdmin();
    setupSchool();
    setupNoExistingMembership();
    setupTx();

    await post({ email: TARGET.email });

    expect(redis.deleteCache).toHaveBeenCalledWith(
      `school:membership:${TARGET_ID}:${SCHOOL_ID}`
    );
  });

  test('A-09: target User.role unchanged — no prisma.user.update is ever called', async () => {
    setupAdmin();
    setupSchool();
    setupNoExistingMembership();
    setupTx();

    const res = await post({ email: TARGET.email });
    expect(res.status).toBe(201);
    expect(prisma.user.update).not.toHaveBeenCalled(); // role and profile untouched
  });

  test('A-10: attempting to assign SUPER_ADMIN as membership role is rejected (400)', async () => {
    setupAdmin();
    setupSchool();
    setupNoExistingMembership();
    setupTx();

    const res = await post({ email: TARGET.email, role: 'SUPER_ADMIN' });
    expect(res.status).toBe(400);
    expect(txSchoolMembershipUpsert).not.toHaveBeenCalled();
  });
});
