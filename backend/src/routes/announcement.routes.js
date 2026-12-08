'use strict';
const router = require('express').Router();
const { body } = require('express-validator');
const validate = require('../middleware/validate');
const { authenticate } = require('../middleware/auth.middleware');
const { eduMember, eduStaff } = require('../middleware/educationAuth');
const prisma = require('../utils/prisma');
const { successResponse, errorResponse } = require('../utils/response');
const { notifySchool } = require('../services/notification.service');

router.use(authenticate);

// List announcements — any active school member sees their school's announcements
// P1-005: STUDENT and GUARDIAN only see announcements targeted at their classes
// (classIds is null/[] = school-wide). Staff see everything.
router.get('/', ...eduMember, async (req, res, next) => {
  try {
    const now = new Date();
    // Use req.schoolId (set by requireSchoolMember) — school-scoped, not user.schoolId
    const schoolId = req.schoolId || req.user.schoolId;
    const role = req.schoolMembership?.role || req.user.role;
    const where = {
      deletedAt: null,
      publishAt: { lte: now },
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      ...(schoolId && { schoolId })
    };

    const announcements = await prisma.announcement.findMany({
      where,
      orderBy: [{ isPinned: 'desc' }, { publishAt: 'desc' }]
    });

    // P1-005: classIds is a JSON column — filter in application code, not SQL.
    if (role === 'STUDENT' || role === 'GUARDIAN') {
      let enrolledClassIds = [];
      if (role === 'STUDENT') {
        const student = await prisma.student.findFirst({
          where: { userId: req.user.id, deletedAt: null },
          select: { id: true }
        });
        if (student) {
          const enrollments = await prisma.enrollment.findMany({
            where: { studentId: student.id, isActive: true },
            select: { classId: true }
          });
          enrolledClassIds = enrollments.map(e => e.classId);
        }
      } else {
        const guardian = await prisma.guardian.findFirst({
          where: { userId: req.user.id, deletedAt: null },
          select: { id: true }
        });
        if (guardian) {
          const links = await prisma.guardianStudent.findMany({
            where: { guardianId: guardian.id },
            select: { studentId: true }
          });
          const linkedStudentIds = links.map(l => l.studentId);
          if (linkedStudentIds.length > 0) {
            const enrollments = await prisma.enrollment.findMany({
              where: { studentId: { in: linkedStudentIds }, isActive: true, student: { deletedAt: null } },
              select: { classId: true }
            });
            enrolledClassIds = enrollments.map(e => e.classId);
          }
        }
      }
      const enrolledSet = new Set(enrolledClassIds);
      const visible = announcements.filter(a => {
        // classIds may be null, '[]', an empty array, or a JSON array of class IDs
        let ids = a.classIds;
        if (typeof ids === 'string') {
          try { ids = JSON.parse(ids); } catch { return true; }
        }
        if (!Array.isArray(ids) || ids.length === 0) return true; // school-wide
        return ids.some(id => enrolledSet.has(id));
      });
      return successResponse(res, visible);
    }

    return successResponse(res, announcements);
  } catch (error) { next(error); }
});

// Create announcement — staff only
router.post('/',
  ...eduStaff,
  [
    body('title').trim().notEmpty(),
    body('content').trim().notEmpty(),
    body('classIds').optional().isArray(),
    body('targetRoles').optional().isArray()
  ],
  validate,
  async (req, res, next) => {
    try {
      const { title, content, targetRoles, isPinned, expiresAt } = req.body;
      const schoolId = req.schoolId || req.user.schoolId;
      if (!schoolId) return errorResponse(res, 'School context required', 400);

      // P1-005 follow-up: classIds must reference classes owned by the same school.
      // null / empty array means school-wide (visible to every member).
      let classIds = Array.isArray(req.body.classIds)
        ? [...new Set(req.body.classIds.filter(Boolean))]
        : [];
      if (classIds.length > 0) {
        const owned = await prisma.class.findMany({
          where: { id: { in: classIds }, schoolId, deletedAt: null },
          select: { id: true }
        });
        if (owned.length !== classIds.length) {
          return errorResponse(res, 'One or more classes not found in your school', 404);
        }
      }

      const announcement = await prisma.announcement.create({
        data: {
          schoolId,
          authorId: req.user.id,
          title,
          content,
          targetRoles: targetRoles || [],
          classIds: classIds.length > 0 ? classIds : null,
          isPinned: isPinned || false,
          expiresAt: expiresAt ? new Date(expiresAt) : null
        }
      });

      const roles = targetRoles?.length > 0 ? targetRoles : ['TEACHER', 'STUDENT', 'GUARDIAN'];
      await notifySchool(schoolId, roles, {
        type: 'ANNOUNCEMENT',
        title: `📢 ${title}`,
        body: content.substring(0, 120),
        data: { announcementId: announcement.id }
      });

      return successResponse(res, announcement, 'Announcement published', 201);
    } catch (error) { next(error); }
  }
);

// Update — staff; teacher can only update own announcements
router.put('/:id',
  ...eduStaff,
  [
    body('title').optional().trim().notEmpty(),
    body('content').optional().trim().notEmpty(),
    body('isPinned').optional().isBoolean(),
    body('expiresAt').optional().isISO8601(),
    body('targetRoles').optional().isArray(),
    body('classIds').optional().isArray()
  ],
  validate,
  async (req, res, next) => {
    try {
      const existing = await prisma.announcement.findUnique({ where: { id: req.params.id } });
      if (!existing) return errorResponse(res, 'Announcement not found', 404);
      // School isolation: ensure announcement belongs to same school.
      // SA-ANN-01: req.schoolMembership?.role === 'SUPER_ADMIN' refers to the school-scoped
      // SUPER_ADMIN role in SchoolMembership, NOT the platform User.role.
      // Platform SUPER_ADMIN (User.role) has no authority to edit school announcements.
      const schoolId = req.schoolId || req.user.schoolId;
      if (existing.schoolId !== schoolId && req.schoolMembership?.role !== 'SUPER_ADMIN') {
        return errorResponse(res, 'Access denied to this announcement', 403);
      }
      // Teachers can only edit their own announcements
      if (req.schoolMembership?.role === 'TEACHER' && existing.authorId !== req.user.id) {
        return errorResponse(res, 'You can only update your own announcements', 403);
      }

      const { title, content, isPinned, expiresAt, targetRoles } = req.body;
      const data = {};
      if (title       !== undefined) data.title       = title;
      if (content     !== undefined) data.content     = content;
      if (isPinned    !== undefined) data.isPinned    = Boolean(isPinned);
      if (expiresAt   !== undefined) data.expiresAt   = expiresAt ? new Date(expiresAt) : null;
      if (targetRoles !== undefined) data.targetRoles = targetRoles || [];

      // P1-005 follow-up: classIds is writable — validated against the same school.
      if (req.body.classIds !== undefined) {
        const classIds = [...new Set((req.body.classIds || []).filter(Boolean))];
        if (classIds.length > 0) {
          const owned = await prisma.class.findMany({
            where: { id: { in: classIds }, schoolId: existing.schoolId, deletedAt: null },
            select: { id: true }
          });
          if (owned.length !== classIds.length) {
            return errorResponse(res, 'One or more classes not found in this school', 404);
          }
        }
        data.classIds = classIds.length > 0 ? classIds : null;
      }

      const announcement = await prisma.announcement.update({ where: { id: req.params.id }, data });
      return successResponse(res, announcement, 'Announcement updated');
    } catch (error) { next(error); }
  }
);

// Delete — staff
router.delete('/:id', ...eduStaff, async (req, res, next) => {
  try {
    await prisma.announcement.update({ where: { id: req.params.id }, data: { deletedAt: new Date() } });
    return successResponse(res, null, 'Announcement deleted');
  } catch (error) { next(error); }
});

module.exports = router;
