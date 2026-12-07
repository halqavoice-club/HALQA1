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

    // FEE-P2-003 / Finding 7: summary totals use the SAME effective where as the list.
    // Previously summaryWhere did not include staff-supplied ?studentId, ?status,
    // or ?search filters, causing the summary totals to diverge from the list.
    // Now summaryWhere is built from the same `where` object already assembled above
    // (which includes role scoping + all query filters), then aggregated via
    // prisma.feeRecord.aggregate instead of a full-scan JS sum.
    const [paidAgg, pendingAgg, overdueAgg, totalAgg] = await Promise.all([
      prisma.feeRecord.aggregate({ where: { ...where, status: 'PAID'    }, _sum: { amount: true } }),
      prisma.feeRecord.aggregate({ where: { ...where, status: 'PENDING' }, _sum: { amount: true } }),
      prisma.feeRecord.aggregate({ where: { ...where, status: 'OVERDUE' }, _sum: { amount: true } }),
      prisma.feeRecord.aggregate({ where,                                   _sum: { amount: true } }),
    ]);
    const summary = {
      total:   Number(totalAgg._sum.amount   || 0),
      paid:    Number(paidAgg._sum.amount    || 0),
      pending: Number(pendingAgg._sum.amount || 0),
      overdue: Number(overdueAgg._sum.amount || 0),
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

      // FEE-P1-001 / Finding 3: student school-ownership check FIRST (404 safe),
      // then duplicate check. Previous order ran dedup before the ownership
      // guard, leaking cross-school fee existence via 409 responses.
      const student = await prisma.student.findFirst({
        where: { id: studentId, schoolId, deletedAt: null }
      });
      if (!student) {
        return errorResponse(res, 'Student not found in this school', 404);
      }

      // Auto-mark overdue if due date is in the past
      let status = 'PENDING';
      if (dueDate && new Date(dueDate) < new Date()) status = 'OVERDUE';

      // Finding 3 + 4: dedup guard now scoped to schoolId AND excludes soft-deleted fees.
      // Adding schoolId: schoolId prevents cross-school leakage (Finding 3).
      // Adding deletedAt: null means tombstoned pending fees no longer block recreation (Finding 4).
      // Tradeoff: a tombstoned fee of the same type/student is treated as deleted and
      // a new active fee can be created. This is the correct behaviour — the admin
      // explicitly deleted the old fee and wants a fresh one.
      const existingFee = await prisma.feeRecord.findFirst({
        where: {
          studentId,
          schoolId,
          feeType,
          deletedAt: null,
          status: { in: ['PENDING', 'OVERDUE'] }
        }
      });
      if (existingFee) {
        return errorResponse(res, `An active ${feeType} fee already exists for this student`, 409);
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
// Finding 12: carry schoolId + deletedAt scope into the WRITE (updateMany with count check)
// to close the TOCTOU window between the read-then-write.
router.put('/:id/pay', ...eduAdmin, async (req, res, next) => {
    try {
      // FEE-P1-003: School-scoped load — a fee from another school is a 404.
      const fee = await prisma.feeRecord.findFirst({
        where: { id: req.params.id, schoolId: req.schoolId, deletedAt: null }
      });
      if (!fee) return errorResponse(res, 'Fee not found', 404);
      if (fee.status === 'PAID')   return errorResponse(res, 'Fee is already paid', 400);
      if (fee.status === 'WAIVED') return errorResponse(res, 'Waived fees cannot be marked paid', 400);

      // Finding 12: use updateMany with the full scope so a concurrent delete
      // or state change between the read above and this write is detected.
      // If count === 0 the fee was mutated (soft-deleted / status changed) in the window.
      const result = await prisma.feeRecord.updateMany({
        where: {
          id:        req.params.id,
          schoolId:  req.schoolId,
          deletedAt: null,
          status:    { in: ['PENDING', 'OVERDUE'] }
        },
        data: { status: 'PAID', paidAt: new Date() }
      });
      if (result.count === 0) {
        return errorResponse(res, 'Fee state changed before update could be applied', 400);
      }
      const paid = await prisma.feeRecord.findUnique({ where: { id: req.params.id } });
      return successResponse(res, paid, 'Marked as paid');
    } catch (error) { next(error); }
});

// ─── POST /fees/:id/checkout — Pay fee via Stripe Checkout ────────────────────
// Creates a Stripe Checkout session for a specific fee record.
// Reuses the existing Stripe infrastructure from stripe.controller.js.
// Accessible by: GUARDIAN (paying for their student) or SCHOOL_ADMIN.
//
// Finding 8 (student self-payment): Student self-payment is NOT enabled.
// Product owner has not approved it. Current restriction (admin + linked guardians only)
// is preserved and pinned by test. See: src/tests/fees-authorization.test.js
// "student checkout → 403" test case. Awaits explicit product-owner approval.
//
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
    // Finding 10: removed the dead SUPER_ADMIN arm. SchoolMembership rows with role
    // SUPER_ADMIN cannot exist (DB CHECK constraint + requireSchoolMember blocks it).
    const isAdmin    = req.schoolMembership?.role === 'SCHOOL_ADMIN';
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

    // FEE-P0-SEC-001 / Finding 2: persist the Stripe session ID to the fee record
    // immediately so the DELETE guard (if (fee.stripeSessionId)) is effective
    // during the 30-minute in-flight window. Without this the guard was a no-op
    // because stripeSessionId was only written at webhook time (after payment).
    // The @unique constraint on stripeSessionId prevents double-booking.
    await prisma.feeRecord.update({
      where: { id: fee.id },
      data:  { stripeSessionId: session.id }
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
// Finding 12: same TOCTOU fix as pay — carry scope into the write.
router.put('/:id/waive', ...eduAdmin, async (req, res, next) => {
    try {
      // FEE-P1-003: School-scoped load — a fee from another school is a 404.
      const fee = await prisma.feeRecord.findFirst({
        where: { id: req.params.id, schoolId: req.schoolId, deletedAt: null }
      });
      if (!fee) return errorResponse(res, 'Fee not found', 404);
      if (fee.status === 'WAIVED') return errorResponse(res, 'Fee is already waived', 400);
      if (fee.status === 'PAID')   return errorResponse(res, 'Paid fees cannot be waived', 400);

      // Finding 12: carry schoolId + deletedAt scope into the write.
      const result = await prisma.feeRecord.updateMany({
        where: {
          id:        req.params.id,
          schoolId:  req.schoolId,
          deletedAt: null,
          status:    { in: ['PENDING', 'OVERDUE'] }
        },
        data: {
          status: 'WAIVED',
          notes:  req.body.reason || 'Waived by admin'
        }
      });
      if (result.count === 0) {
        return errorResponse(res, 'Fee state changed before update could be applied', 400);
      }
      const waived = await prisma.feeRecord.findUnique({ where: { id: req.params.id } });
      return successResponse(res, waived, 'Fee waived');
    } catch (error) { next(error); }
});

// Delete fee — admin
// FEE-P1-002: PAID and WAIVED fees are never deleted (financial history preserved).
//   - PAID: fee has been paid; deleting it would leave captured money unreconciled.
//   - WAIVED: waiver is a financial decision with actor/reason/timestamp (in notes).
//     Deleting it removes the evidence of who waived, when, and why (Finding 5).
// Deletion guard for open Stripe sessions (Finding 2):
//   If stripeSessionId is set AND status is not PAID or WAIVED, the fee has an
//   active or recently-completed checkout session. Blocking deletion prevents the
//   webhook resurrection race where an admin deletes a fee while a webhook is in
//   flight, causing a captured payment to be associated with a tombstoned record.
//   Tradeoff: sessions expire after 30 minutes (see checkout expires_at above).
//   An admin who created a checkout and wishes to delete before it expires must
//   wait for session expiry. This is intentional — money may already be in flight.
// FEE-P1-003: school-scoped load — a fee from another school is a 404.
router.delete('/:id', ...eduAdmin, async (req, res, next) => {
    try {
      const fee = await prisma.feeRecord.findFirst({
        where: { id: req.params.id, schoolId: req.schoolId, deletedAt: null }
      });
      if (!fee) return errorResponse(res, 'Fee not found', 404);

      // Finding 5: extend guard to WAIVED (not just PAID).
      if (fee.status === 'PAID' || fee.status === 'WAIVED') {
        return errorResponse(res, 'Paid or waived fees cannot be deleted', 400);
      }

      // Finding 2: block deletion when an open Stripe session exists.
      // If stripeSessionId is set AND status is PENDING or OVERDUE, an active
      // checkout session was created for this fee. The webhook may deliver at
      // any moment and would mark this fee PAID, leaving captured money on a
      // tombstoned (invisible) record — the worst possible outcome.
      // Block deletion; the admin can wait for session expiry (30 min) or the
      // payment to complete/fail naturally.
      if (fee.stripeSessionId) {
        return errorResponse(res, 'Cannot delete a fee with an active Stripe checkout session. Wait for the session to expire or complete.', 409);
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
