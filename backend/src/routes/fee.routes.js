'use strict';
const router = require('express').Router();
const { body } = require('express-validator');
const validate = require('../middleware/validate');
const { authenticate } = require('../middleware/auth.middleware');
const { eduMember, eduAdmin } = require('../middleware/educationAuth');
const prisma = require('../utils/prisma');
const { buildWorkbook } = require('../utils/excel');
const { successResponse, errorResponse, paginatedResponse, getPagination, buildPaginationMeta } = require('../utils/response');

router.use(authenticate);

// List fees — school members can view (students/guardians see own; admins see all)
router.get('/', ...eduMember, async (req, res, next) => {
  try {
    const { search, status, studentId, page = 1, limit = 50 } = req.query;
    const schoolId = req.schoolId || req.user.schoolId;
    const { skip, ...pagination } = getPagination(page, limit);

    const where = { schoolId: schoolId || undefined, deletedAt: null };
    if (status) where.status = status;

    // FEE-P0-001: Role-based fee visibility.
    // STUDENT sees only their own fees; GUARDIAN sees only fees of students
    // linked to them via GuardianStudent; TEACHER/SCHOOL_ADMIN see all
    // school fees. The client-supplied studentId query param can never
    // override these constraints.
    const { role } = req.schoolMembership || {}; // role is from SchoolMembership, not User.role

    let studentFilter = {};

    if (role === 'STUDENT') {
      // Resolve this user's student record for this school
      const myStudent = await prisma.student.findFirst({
        where: { userId: req.user.id, schoolId, deletedAt: null },
        select: { id: true }
      });
      if (!myStudent) return errorResponse(res, 'Student profile not found', 404);
      studentFilter = { studentId: myStudent.id };

    } else if (role === 'GUARDIAN') {
      // Find all students linked to this guardian in this school
      const guardian = await prisma.guardian.findFirst({
        where: { userId: req.user.id, schoolId, deletedAt: null },
        select: { id: true, students: { select: { studentId: true } } }
      });
      if (!guardian) return errorResponse(res, 'Guardian profile not found', 404);
      const linkedStudentIds = guardian.students.map(l => l.studentId);
      if (linkedStudentIds.length === 0) {
        return res.json({
          success: true,
          data: [],
          summary: { total: 0, paid: 0, pending: 0, overdue: 0 },
          pagination: buildPaginationMeta(0, pagination.page, pagination.limit)
        });
      }
      studentFilter = { studentId: { in: linkedStudentIds } };

      // GUARDIAN + ?studentId= — must be one of the linked students.
      // If valid, narrow the filter to exactly that student.
      if (studentId) {
        if (!linkedStudentIds.includes(studentId)) {
          return errorResponse(res, 'You are not linked to this student', 403);
        }
        studentFilter = { studentId };
      }

    } else {
      // TEACHER or SCHOOL_ADMIN: school-wide access (already school-scoped)
    }

    // Merge role-derived student filter into the where clause
    if (role === 'STUDENT') {
      where.studentId = studentFilter.studentId;
    } else if (role === 'GUARDIAN') {
      where.studentId = studentFilter.studentId;
    } else if (studentId) {
      // TEACHER/SCHOOL_ADMIN may filter by studentId within the school
      where.studentId = studentId;
    }

    if (search) {
      where.student = {
        user: {
          OR: [
            { firstName: { contains: String(search) } },
            { lastName: { contains: String(search) } }
          ]
        }
      };
    }

    const [fees, total] = await Promise.all([
      prisma.feeRecord.findMany({
        where,
        include: {
          student: { include: { user: { select: { firstName: true, lastName: true } } } }
        },
        orderBy: [{ status: 'asc' }, { dueDate: 'asc' }],
        skip,
        take: pagination.limit
      }),
      prisma.feeRecord.count({ where })
    ]);

    // Summary — uses the same role-scoped studentFilter (FEE-P0-001),
    // and excludes soft-deleted fees (FEE-P1-002).
    const summaryWhere = { schoolId: schoolId || undefined, deletedAt: null };
    if (role === 'STUDENT' || role === 'GUARDIAN') {
      summaryWhere.studentId = studentFilter.studentId;
    }
    const allFees = await prisma.feeRecord.findMany({ where: summaryWhere });
    const summary = {
      total: allFees.reduce((s, f) => s + Number(f.amount), 0),
      paid: allFees.filter(f => f.status === 'PAID').reduce((s, f) => s + Number(f.amount), 0),
      pending: allFees.filter(f => f.status === 'PENDING').reduce((s, f) => s + Number(f.amount), 0),
      overdue: allFees.filter(f => f.status === 'OVERDUE').reduce((s, f) => s + Number(f.amount), 0),
    };

    return res.json({
      success: true,
      data: fees,
      summary,
      pagination: buildPaginationMeta(total, pagination.page, pagination.limit)
    });
  } catch (error) { next(error); }
});

// Create fee — admin only
router.post('/',
  ...eduAdmin,
  [
    body('studentId').notEmpty(),
    body('amount').isFloat({ min: 0 }),
    body('feeType').isIn(['TUITION', 'REGISTRATION', 'EXAM', 'ACTIVITY', 'TRANSPORT', 'OTHER'])
  ],
  validate,
  async (req, res, next) => {
    try {
      const { studentId, amount, description, dueDate, feeType } = req.body;
      const schoolId = req.schoolId || req.user.schoolId;

      // Auto-mark overdue if due date is in the past
      let status = 'PENDING';
      if (dueDate && new Date(dueDate) < new Date()) status = 'OVERDUE';

      // Dedup guard: prevent duplicate active fees of same type for same student
      const existingFee = await prisma.feeRecord.findFirst({
        where: {
          studentId,
          feeType,
          status: { in: ['PENDING', 'OVERDUE'] }
        }
      });
      if (existingFee) {
        return errorResponse(res, `An active ${feeType} fee already exists for this student`, 409);
      }

      // FEE-P1-001: Verify student belongs to the authorized school.
      // 404 (not 403) avoids confirming whether a cross-school student exists.
      // schoolId comes from the authenticated request context, never the body.
      const student = await prisma.student.findFirst({
        where: { id: studentId, schoolId, deletedAt: null }
      });
      if (!student) {
        return errorResponse(res, 'Student not found in this school', 404);
      }

      const fee = await prisma.feeRecord.create({
        data: {
          studentId,
          schoolId: schoolId || null,
          amount: parseFloat(amount),
          description: description || null,
          dueDate: dueDate ? new Date(dueDate) : null,
          feeType,
          status,
          createdBy: req.user.id
        },
        include: {
          student: { include: { user: { select: { firstName: true, lastName: true } } } }
        }
      });

      return successResponse(res, fee, 'Fee record created', 201);
    } catch (error) { next(error); }
  }
);

// Mark as paid — admin
router.put('/:id/pay', ...eduAdmin, async (req, res, next) => {
    try {
      // FEE-P1-003: School-scoped load — a fee from another school is a 404.
      const fee = await prisma.feeRecord.findFirst({
        where: { id: req.params.id, schoolId: req.schoolId, deletedAt: null }
      });
      if (!fee) return errorResponse(res, 'Fee not found', 404);

      const paid = await prisma.feeRecord.update({
        where: { id: req.params.id },
        data:  { status: 'PAID', paidAt: new Date() }
      });
      return successResponse(res, paid, 'Marked as paid');
    } catch (error) { next(error); }
});

// ─── POST /fees/:id/checkout — Pay fee via Stripe Checkout ────────────────────
// Creates a Stripe Checkout session for a specific fee record.
// Reuses the existing Stripe infrastructure from stripe.controller.js.
// Accessible by: GUARDIAN (paying for their student) or SCHOOL_ADMIN
// FIX P1: ...eduMember ensures requireSchoolMember() runs so req.schoolMembership
// is populated before the isAdmin check inside the handler.
router.post('/:id/checkout', ...eduMember, async (req, res, next) => {
  try {
    // FEE-P1-003: School-scoped load — a fee from another school is a 404.
    const fee = await prisma.feeRecord.findFirst({
      where: { id: req.params.id, schoolId: req.schoolId, deletedAt: null },
      include: {
        student: {
          include: {
            user:     { select: { firstName: true, lastName: true } },
            guardianLinks: {
              include: { guardian: { select: { userId: true } } }
            }
          }
        }
      }
    });

    if (!fee) return errorResponse(res, 'Fee record not found', 404);
    if (fee.status === 'PAID') return errorResponse(res, 'This fee has already been paid', 400);
    if (fee.status === 'WAIVED') return errorResponse(res, 'This fee has been waived', 400);

    // Authorization: school admin (via SchoolMembership) or the student's guardian.
    // SA-FEE-01: SUPER_ADMIN platform role does NOT grant school-level fee administration.
    // Fee payment is a school-scoped action — use SchoolMembership role, not User.role.
    const isAdmin    = req.schoolMembership?.role === 'SCHOOL_ADMIN' || req.schoolMembership?.role === 'SUPER_ADMIN';
    const isGuardian = fee.student?.guardianLinks?.some(gl => gl.guardian?.userId === req.user.id);
    if (!isAdmin && !isGuardian) {
      return errorResponse(res, 'Not authorized to pay this fee', 403);
    }

    const Stripe = require('stripe');
    const stripeKey = process.env.STRIPE_SECRET_KEY;
    if (!stripeKey || stripeKey.startsWith('sk_test_REPLACE') || stripeKey.startsWith('sk_live_REPLACE')) {
      return errorResponse(res, 'Stripe is not configured. Contact your school administrator.', 503);
    }

    const stripe       = new Stripe(stripeKey, { apiVersion: '2024-11-20.acacia' });
    const amountCents  = Math.round(Number(fee.amount) * 100);
    if (amountCents < 50) return errorResponse(res, 'Fee amount too small for Stripe (min $0.50)', 400);

    const studentName = `${fee.student?.user?.firstName || ''} ${fee.student?.user?.lastName || ''}`.trim();

    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      mode:                 'payment',
      line_items: [{
        price_data: {
          currency:     'usd',
          unit_amount:  amountCents,
          product_data: {
            name:        `${fee.feeType} Fee — ${studentName}`,
            description: fee.description || `School fee payment for ${studentName}`,
          }
        },
        quantity: 1
      }],
      metadata: {
        type:      'fee_payment',
        feeId:     fee.id,
        studentId: fee.studentId,
        paidBy:    req.user.id
      },
      success_url: `${process.env.STRIPE_SUCCESS_URL || 'http://localhost:3000/fees'}?payment=success&feeId=${fee.id}`,
      cancel_url:  `${process.env.STRIPE_CANCEL_URL  || 'http://localhost:3000/fees'}?payment=cancelled`,
      customer_email: req.user.email,
      expires_at: Math.floor(Date.now() / 1000) + 1800
    });

    return successResponse(res, {
      sessionId:   session.id,
      checkoutUrl: session.url,
      feeId:       fee.id,
      amount:      Number(fee.amount)
    }, 'Checkout session created');
  } catch (error) { next(error); }
});

// Waive fee — admin
router.put('/:id/waive', ...eduAdmin, async (req, res, next) => {
    try {
      // FEE-P1-003: School-scoped load — a fee from another school is a 404.
      const fee = await prisma.feeRecord.findFirst({
        where: { id: req.params.id, schoolId: req.schoolId, deletedAt: null }
      });
      if (!fee) return errorResponse(res, 'Fee not found', 404);

      const waived = await prisma.feeRecord.update({
        where: { id: req.params.id },
        data: { status: 'WAIVED', notes: req.body.reason || 'Waived by admin' }
      });
      return successResponse(res, waived, 'Fee waived');
    } catch (error) { next(error); }
});

// Delete fee — admin
// FEE-P1-002: PAID fees are never deleted (financial history preserved) and
// deletion is a soft delete (deletedAt tombstone) so records stay auditable.
// FEE-P1-003: school-scoped load — a fee from another school is a 404.
router.delete('/:id', ...eduAdmin, async (req, res, next) => {
    try {
      const fee = await prisma.feeRecord.findFirst({
        where: { id: req.params.id, schoolId: req.schoolId, deletedAt: null }
      });
      if (!fee) return errorResponse(res, 'Fee not found', 404);

      if (fee.status === 'PAID') {
        return errorResponse(res, 'Paid fees cannot be deleted. Waive the fee instead.', 400);
      }

      await prisma.feeRecord.update({
        where: { id: req.params.id },
        data: { deletedAt: new Date() }
      });
      return successResponse(res, null, 'Fee deleted');
    } catch (error) { next(error); }
});

// Export fees — admin
router.get('/export', ...eduAdmin, async (req, res, next) => {
    try {
      const schoolId = req.schoolId || req.user.schoolId;
      const fees = await prisma.feeRecord.findMany({
        where: { schoolId: schoolId || undefined, deletedAt: null },
        include: {
          student: { include: { user: { select: { firstName: true, lastName: true } } } }
        },
        orderBy: { createdAt: 'desc' }
      });

      const ws_data = fees.map(f => ({
        'Student': `${f.student?.user?.firstName} ${f.student?.user?.lastName}`,
        'Fee Type': f.feeType,
        'Description': f.description || '',
        'Amount': Number(f.amount).toFixed(2),
        'Status': f.status,
        'Due Date': f.dueDate ? new Date(f.dueDate).toISOString().split('T')[0] : '',
        'Paid Date': f.paidAt ? new Date(f.paidAt).toISOString().split('T')[0] : '',
        'Created': new Date(f.createdAt).toISOString().split('T')[0]
      }));

      const buffer = await buildWorkbook(ws_data, 'Fees');
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename=fees-${Date.now()}.xlsx`);
      return res.send(buffer);
    } catch (error) { next(error); }
});

module.exports = router;
