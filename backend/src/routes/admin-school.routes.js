'use strict';
/**
 * admin-school.routes.js — HALQA Platform Admin: School Administration Provisioning
 * Mounted at: /api/v1/admin/schools
 *
 * SECURITY: SUPER_ADMIN only + IP allowlist (same three-layer guard as admin-actions).
 *
 * SCHOOL-CREATION-REMEDIATION Task 3 — first administrator assignment for
 * platform-provisioned schools.
 *
 * Gap being closed: POST /api/v1/schools (SUPER_ADMIN provisioning) creates a
 * school with ZERO members. The existing /school-memberships/invite endpoint
 * requires the caller to already hold an active SCHOOL_ADMIN membership in the
 * target school — which the platform SUPER_ADMIN never has (platform role ≠
 * school membership). Without this endpoint the first SCHOOL_ADMIN could only
 * be seeded via direct database access.
 *
 * POST /api/v1/admin/schools/:schoolId/assign-admin
 *   - Assigns a SCHOOL_ADMIN membership to an EXISTING HALQA User.
 *   - NEVER modifies the target's User.role (global platform role untouched).
 *   - NEVER creates a SUPER_ADMIN membership (role is always SCHOOL_ADMIN;
 *     assertSafeMembershipRole + explicit guard reject anything else).
 *   - NEVER assigns a membership to req.user (self-assignment → 400).
 *   - Transactional: membership + audit log in one $transaction.
 *   - Audit: AuditLog { action: 'CREATE', entity: 'school_membership' } with
 *     the assigned admin recorded in newValues.
 *   - Duplicate protection: an ACTIVE membership for user+school → 409
 *     (mirrors /school-memberships/invite behavior).
 */

const router  = require('express').Router();
const { body, param } = require('express-validator');
const validate = require('../middleware/validate');
const { authenticate, authorize } = require('../middleware/auth.middleware');
const ipAllowlist = require('../middleware/ipAllowlist');
const prisma  = require('../utils/prisma');
const { successResponse, errorResponse } = require('../utils/response');
const logger  = require('../utils/logger');
const { assertSafeMembershipRole } = require('../utils/roleGuard');
const { invalidateMembershipCache } = require('../middleware/schoolAuth.middleware');
const { deleteGetMeCache } = require('../controllers/auth.controller');

// Three-layer guard: IP allowlist + JWT + SUPER_ADMIN platform role
router.use(ipAllowlist);
router.use(authenticate);
router.use(authorize('SUPER_ADMIN'));

// ─── POST /api/v1/admin/schools/:schoolId/assign-admin ───────────────────────
router.post('/:schoolId/assign-admin',
  [
    param('schoolId').isUUID().withMessage('schoolId must be a valid UUID'),
    // Exactly one target identifier: userId OR email
    body('userId').optional().isUUID().withMessage('userId must be a valid UUID'),
    body('email').optional({ checkFalsy: true }).isEmail().normalizeEmail().withMessage('email must be a valid email address'),
    body('role').optional().isIn(['SCHOOL_ADMIN']).withMessage('Only SCHOOL_ADMIN can be assigned through this endpoint'),
  ],
  validate,
  async (req, res, next) => {
    try {
      const { schoolId } = req.params;
      const { userId, email, role } = req.body;

      // Guard 1: the only membership role this endpoint can grant is SCHOOL_ADMIN.
      // DB CHECK constraint + assertSafeMembershipRole already block SUPER_ADMIN;
      // this explicit guard keeps the endpoint's contract obvious.
      if (role && role !== 'SCHOOL_ADMIN') {
        return errorResponse(res, 'Only the SCHOOL_ADMIN membership role can be assigned through this endpoint', 400);
      }
      try { assertSafeMembershipRole('SCHOOL_ADMIN', 'assign-admin'); }
      catch (e) { return errorResponse(res, e.message, 400); }

      if (!userId && !email) {
        return errorResponse(res, 'Provide a userId or email to assign the administrator', 400);
      }

      // Guard 2: target school must exist
      const school = await prisma.school.findUnique({
        where: { id: schoolId },
        select: { id: true, name: true, isActive: true }
      });
      if (!school) return errorResponse(res, 'School not found', 404);

      // Resolve the target HALQA User (by userId, or by email)
      let targetUser;
      if (userId) {
        targetUser = await prisma.user.findUnique({
          where: { id: userId },
          select: { id: true, email: true, firstName: true, lastName: true, role: true, deletedAt: true }
        });
      } else {
        targetUser = await prisma.user.findUnique({
          where: { email },
          select: { id: true, email: true, firstName: true, lastName: true, role: true, deletedAt: true }
        });
      }
      if (!targetUser || targetUser.deletedAt) {
        return errorResponse(res, 'Target user not found', 404);
      }

      // Guard 3: SUPER_ADMIN cannot self-assign — the platform administrator must
      // never bootstrap themselves into a school membership through this path.
      if (targetUser.id === req.user.id) {
        return errorResponse(res, 'Platform administrators cannot assign a school membership to themselves', 400);
      }

      // Duplicate protection (mirrors /school-memberships/invite)
      const existing = await prisma.schoolMembership.findUnique({
        where: { userId_schoolId: { userId: targetUser.id, schoolId } }
      });
      if (existing && existing.status === 'ACTIVE') {
        return errorResponse(res, 'User is already a member of this school', 409);
      }

      // Transactional persistence: membership + audit log commit or roll back together.
      const membership = await prisma.$transaction(async (tx) => {
        const created = await tx.schoolMembership.upsert({
          where: { userId_schoolId: { userId: targetUser.id, schoolId } },
          create: {
            userId: targetUser.id,
            schoolId,
            role: 'SCHOOL_ADMIN',        // always — never SUPER_ADMIN
            status: 'ACTIVE',
            invitedBy: req.user.id,
            joinedAt: new Date()
          },
          update: {
            role: 'SCHOOL_ADMIN',
            status: 'ACTIVE',
            invitedBy: req.user.id,
            deletedAt: null
          }
        });

        // Audit: platform admin assigned the school's administrator
        await tx.auditLog.create({
          data: {
            userId:    req.user.id,
            schoolId,
            action:    'CREATE',
            entity:    'school_membership',
            entityId:  created.id,
            newValues: { assignedAdmin: targetUser.id, assignedBy: req.user.id, role: 'SCHOOL_ADMIN', status: 'ACTIVE' },
            ipAddress: req.ip || null
          }
        });

        return created;
      });

      // Cache invalidation so the new admin's next request sees the membership
      await invalidateMembershipCache(targetUser.id, schoolId);
      await deleteGetMeCache(targetUser.id);

      logger.info(`[admin-school] Admin ${req.user.id} assigned SCHOOL_ADMIN for school ${schoolId} to user ${targetUser.id}`);

      return successResponse(res, {
        membership,
        assignedUser: { id: targetUser.id, email: targetUser.email, firstName: targetUser.firstName, lastName: targetUser.lastName },
        school: { id: school.id, name: school.name }
      }, `${targetUser.firstName} ${targetUser.lastName} is now the School Admin for ${school.name}`, 201);
    } catch (error) { next(error); }
  }
);

module.exports = router;
