'use strict';
const prisma = require('../utils/prisma');
const { successResponse, errorResponse, paginatedResponse, getPagination, buildPaginationMeta } = require('../utils/response');
const { sendAttendanceAlert } = require('../utils/email');
const { getIo } = require('../sockets');
const logger = require('../utils/logger');

// ─── Internal helpers ─────────────────────────────────────────────────────────

/**
 * Verify that a teacher (by userId) has a TeacherClass assignment for classId.
 * Returns the Teacher record on success, or null if not found/not assigned.
 * POLICY 02: Teachers may manage only assigned classes.
 */
async function resolveTeacherClass(userId, classId) {
  const teacher = await prisma.teacher.findFirst({ where: { userId, deletedAt: null }, select: { id: true } });
  if (!teacher) return null;
  const assignment = await prisma.teacherClass.findFirst({ where: { teacherId: teacher.id, classId } });
  if (!assignment) return null;
  return teacher;
}

/**
 * Send parent notifications for an attendance record in an isolated try/catch.
 * Never throws. Logs failures with logger.warn.
 * Does NOT set notifiedParent: true on failure (so retry is possible).
 * Returns true if notification was sent, false if skipped or failed.
 * POLICY: isolation of notification side-effects (ATT-P1-001 fix).
 */
async function notifyParentsIsolated(attendance, status, date, classId) {
  if (!['ABSENT', 'LATE'].includes(status)) return false;
  if (attendance.notifiedParent) return false; // already notified — idempotent

  // Need guardianLinks — load them if not already included
  let studentData = attendance.student;
  if (!studentData?.guardianLinks) {
    studentData = await prisma.student.findUnique({
      where: { id: attendance.studentId },
      include: {
        user: { select: { firstName: true, lastName: true } },
        guardianLinks: {
          include: {
            guardian: {
              include: { user: { select: { email: true, firstName: true } } }
            }
          }
        }
      }
    });
    if (!studentData) return false;
  }

  const studentName = `${studentData.user.firstName} ${studentData.user.lastName}`;

  const guardianUserIds = (studentData.guardianLinks || [])
    .map(link => link.guardian.userId)
    .filter(Boolean);

  try {
    // ── In-app notification (channel 1) ──────────────────────────────────────
    // Set notifiedParent=true as soon as in-app delivery succeeds, regardless
    // of email outcome. This prevents duplicate in-app alerts if one email
    // fails and the record is re-marked (reviewer finding: notifiedParent
    // as a dual-channel gate).
    let inAppDelivered = false;
    try {
      if (guardianUserIds.length > 0) {
        await prisma.notification.createMany({
          data: guardianUserIds.map(userId => ({
            userId,
            schoolId: attendance.schoolId,
            type: 'SYSTEM',
            title: status === 'ABSENT' ? '⚠️ Absence Alert' : '🕐 Late Arrival',
            body: `${studentName} was marked ${status.toLowerCase()} on ${date}`,
            data: { type: 'attendance_alert', studentId: attendance.studentId, attendanceId: attendance.id, status, date },
            isRead: false
          }))
        });
        inAppDelivered = true;
      }
    } catch (notifErr) {
      logger.warn(`[attendance] in-app notification failed for record ${attendance.id}: ${notifErr.message}`);
    }

    // Mark notifiedParent after in-app succeeds so re-mark does not duplicate alerts.
    // Email failures below do not reset this flag.
    if (inAppDelivered) {
      await prisma.attendance.update({
        where: { id: attendance.id },
        data: { notifiedParent: true }
      }).catch(e => logger.warn(`[attendance] notifiedParent update failed: ${e.message}`));
    }

    // ── Email notification (channel 2) ───────────────────────────────────────
    // Each send is isolated — one failure does not abort the rest.
    for (const link of (studentData.guardianLinks || [])) {
      const guardianEmail = link.guardian.user.email;
      if (guardianEmail) {
        try {
          await sendAttendanceAlert(guardianEmail, studentName, status, date);
        } catch (emailErr) {
          logger.warn(`[attendance] email alert failed for record ${attendance.id}: ${emailErr.message}`);
        }
      }
    }

    // Real-time socket notification
    try {
      const io = getIo();
      if (io) {
        for (const link of (studentData.guardianLinks || [])) {
          io.to(`user:${link.guardian.userId}`).emit('attendance:alert', {
            studentName,
            status,
            date,
            classId
          });
        }
      }
    } catch (socketErr) {
      logger.warn(`[attendance] socket emit failed for record ${attendance.id}: ${socketErr.message}`);
    }

    return true;
  } catch (err) {
    // ATT-P1-001: Notification failure must NEVER propagate to the HTTP response.
    // notifiedParent remains false so the notification can be retried.
    logger.warn(`[attendance] notification failed for record ${attendance.id}: ${err.message}`);
    return false;
  }
}

// ─── Controllers ─────────────────────────────────────────────────────────────

async function markAttendance(req, res, next) {
  try {
    const {
      classId, studentId, date, status, checkInTime, checkOutTime,
      checkInMethod, checkInLat, checkInLng, notes
    } = req.body;

    const attendanceDate = new Date(date);
    attendanceDate.setUTCHours(0, 0, 0, 0);

    const effectiveRole = req.schoolMembership?.role || req.user.role;
    const schoolId = req.schoolId || req.user.schoolId;

    // P2-002 FIX: Verify classId and studentId both belong to the caller's school.
    if (schoolId) {
      const [cls, student] = await Promise.all([
        prisma.class.findFirst({ where: { id: classId, schoolId, deletedAt: null }, select: { id: true } }),
        prisma.student.findFirst({ where: { id: studentId, schoolId, deletedAt: null }, select: { id: true } })
      ]);
      if (!cls)     return errorResponse(res, 'Class not found in your school', 403);
      if (!student) return errorResponse(res, 'Student not found in your school', 403);
    }

    // POLICY 02: TEACHER must have TeacherClass assignment for this classId.
    // SCHOOL_ADMIN has school-wide write access — no TeacherClass restriction.
    let teacherId = null;
    if (effectiveRole === 'TEACHER') {
      const teacher = await resolveTeacherClass(req.user.id, classId);
      if (!teacher) return errorResponse(res, 'You are not assigned to this class', 403);
      teacherId = teacher.id;
    } else if (effectiveRole === 'SCHOOL_ADMIN') {
      const teacher = await prisma.teacher.findFirst({ where: { userId: req.user.id, deletedAt: null }, select: { id: true } });
      teacherId = teacher?.id ?? null;
    }

    // POLICY 06: GPS enforcement for self-service check-in.
    // For teacher-initiated markAttendance: GPS is optional regardless of setting.
    // (GPS enforcement applies to qrCheckIn / student self-service paths.)

    // Upsert attendance record — handle concurrent requests gracefully
    let attendance;
    const upsertPayload = {
      update: {
        status,
        checkInTime: checkInTime ? new Date(checkInTime) : undefined,
        checkOutTime: checkOutTime ? new Date(checkOutTime) : undefined,
        checkInMethod,
        checkInLat,
        checkInLng,
        notes,
        teacherId: teacherId ?? undefined
      },
      create: {
        classId,
        studentId,
        date: attendanceDate,
        status,
        checkInTime: checkInTime ? new Date(checkInTime) : null,
        checkOutTime: checkOutTime ? new Date(checkOutTime) : null,
        checkInMethod: checkInMethod || 'manual',
        checkInLat,
        checkInLng,
        notes,
        teacherId,
        schoolId: (req.schoolId || req.user.schoolId)
      },
      include: {
        student: {
          include: {
            user: { select: { firstName: true, lastName: true } },
            guardianLinks: {
              include: {
                guardian: {
                  include: { user: { select: { email: true, firstName: true } } }
                }
              }
            }
          }
        }
      }
    };

    try {
      attendance = await prisma.attendance.upsert({
        where: { classId_studentId_date: { classId, studentId, date: attendanceDate } },
        ...upsertPayload
      });
    } catch (upsertError) {
      if (upsertError.code === 'P2002' || upsertError.code === 'P2025') {
        try {
          attendance = await prisma.attendance.upsert({
            where: { classId_studentId_date: { classId, studentId, date: attendanceDate } },
            ...upsertPayload
          });
        } catch (retryError) {
          if (retryError.code === 'P2002') {
            attendance = await prisma.attendance.update({
              where: { classId_studentId_date: { classId, studentId, date: attendanceDate } },
              data: {
                status,
                checkInTime: checkInTime ? new Date(checkInTime) : undefined,
                checkOutTime: checkOutTime ? new Date(checkOutTime) : undefined,
                checkInMethod,
                notes
              },
              include: {
                student: {
                  include: {
                    user: { select: { firstName: true, lastName: true } },
                    guardianLinks: {
                      include: {
                        guardian: {
                          include: { user: { select: { email: true, firstName: true } } }
                        }
                      }
                    }
                  }
                }
              }
            });
          } else {
            throw retryError;
          }
        }
      } else {
        throw upsertError;
      }
    }

    // Log the action
    await prisma.attendanceLog.create({
      data: {
        attendanceId: attendance.id,
        action: 'status_change',
        newStatus: status,
        performedBy: req.user.id,
        notes
      }
    });

    // ATT-P1-001 FIX: Notification failure must never propagate to the HTTP response.
    // Runs after the response-critical upsert+log succeed.
    // notifyParentsIsolated is fire-and-forget with internal error isolation.
    notifyParentsIsolated(attendance, status, date, classId).catch(() => {});

    return successResponse(res, attendance, 'Attendance marked successfully');
  } catch (error) {
    next(error);
  }
}

async function bulkMarkAttendance(req, res, next) {
  try {
    const { classId, date, records } = req.body;

    if (!classId || !date) return errorResponse(res, 'classId and date are required', 400);
    if (!Array.isArray(records) || records.length === 0) {
      return errorResponse(res, 'records must be a non-empty array', 400);
    }

    const attendanceDate = new Date(date);
    attendanceDate.setUTCHours(0, 0, 0, 0);

    const schoolId = req.schoolId || req.user.schoolId;
    const effectiveRole = req.schoolMembership?.role || req.user.role;

    // P2-002/P2-003 FIX: Validate classId and all studentIds belong to the caller's school.
    if (schoolId) {
      const cls = await prisma.class.findFirst({ where: { id: classId, schoolId, deletedAt: null }, select: { id: true } });
      if (!cls) return errorResponse(res, 'Class not found in your school', 403);

      const studentIds = [...new Set(records.map(r => r.studentId))];
      const validStudents = await prisma.student.findMany({
        where: { id: { in: studentIds }, schoolId, deletedAt: null },
        select: { id: true }
      });
      const validIds = new Set(validStudents.map(s => s.id));
      const invalid = studentIds.filter(id => !validIds.has(id));
      if (invalid.length > 0) {
        return errorResponse(res, `Students not found in your school: ${invalid.join(', ')}`, 400);
      }
    }

    // POLICY 02: TEACHER must have TeacherClass assignment.
    let teacherId = null;
    if (effectiveRole === 'TEACHER') {
      const teacher = await resolveTeacherClass(req.user.id, classId);
      if (!teacher) return errorResponse(res, 'You are not assigned to this class', 403);
      teacherId = teacher.id;
    } else if (effectiveRole === 'SCHOOL_ADMIN') {
      const teacher = await prisma.teacher.findFirst({ where: { userId: req.user.id, deletedAt: null }, select: { id: true } });
      teacherId = teacher?.id ?? null;
    }

    const results = await Promise.allSettled(
      records.map(record =>
        prisma.attendance.upsert({
          where: {
            classId_studentId_date: {
              classId,
              studentId: record.studentId,
              date: attendanceDate
            }
          },
          update: {
            status: record.status,
            notes: record.notes,
            teacherId: teacherId ?? undefined
          },
          create: {
            classId,
            studentId: record.studentId,
            date: attendanceDate,
            status: record.status,
            notes: record.notes,
            checkInMethod: 'manual',
            teacherId,
            schoolId: (req.schoolId || req.user.schoolId)
          }
        })
      )
    );

    const succeeded = results.filter(r => r.status === 'fulfilled').map(r => r.value);
    const failed = results.filter(r => r.status === 'rejected').length;

    // ATT-P2-001 FIX: Send notifications for ABSENT/LATE records after bulk upserts complete.
    // Fire-and-forget: HTTP response returns before notification processing.
    // Checks notifiedParent flag for idempotency.
    const toNotify = succeeded.filter(a => ['ABSENT', 'LATE'].includes(a.status) && !a.notifiedParent);
    if (toNotify.length > 0) {
      Promise.allSettled(
        toNotify.map(att => notifyParentsIsolated(att, att.status, date, classId))
      ).catch(() => {});
    }

    return successResponse(res, { succeeded: succeeded.length, failed, total: records.length }, 'Bulk attendance marked');
  } catch (error) {
    next(error);
  }
}

async function qrCheckIn(req, res, next) {
  try {
    const { qrCode, classId, checkInLat, checkInLng } = req.body;

    const student = await prisma.student.findUnique({
      where: { qrCode },
      include: { user: { select: { firstName: true, lastName: true } } }
    });
    if (!student) return errorResponse(res, 'Invalid QR code', 404);

    // H-7 FIX: Verify the student belongs to the same school as the caller.
    const schoolId = req.schoolId || req.user.schoolId;
    const effectiveRole = req.schoolMembership?.role || req.user.role;
    if (effectiveRole !== 'SUPER_ADMIN' && schoolId) {
      if (student.schoolId !== schoolId) {
        return errorResponse(res, 'QR code does not belong to a student in your school', 403);
      }
      const cls = await prisma.class.findFirst({
        where: { id: classId, schoolId, deletedAt: null },
        select: { id: true }
      });
      if (!cls) return errorResponse(res, 'Class not found in your school', 404);
    }

    // POLICY 06: GPS enforcement for self-service (QR) check-in.
    if (schoolId) {
      const settings = await prisma.schoolSettings.findUnique({
        where: { schoolId },
        select: { requireGpsCheckIn: true }
      });
      if (settings?.requireGpsCheckIn) {
        if (!checkInLat || !checkInLng) {
          return errorResponse(res, 'GPS coordinates required by school policy', 400);
        }
        const lat = Number(checkInLat);
        const lng = Number(checkInLng);
        if (isNaN(lat) || lat < -90 || lat > 90) {
          return errorResponse(res, 'Invalid latitude: must be between -90 and 90', 400);
        }
        if (isNaN(lng) || lng < -180 || lng > 180) {
          return errorResponse(res, 'Invalid longitude: must be between -180 and 180', 400);
        }
      }
    }

    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);

    const attendance = await prisma.attendance.upsert({
      where: {
        classId_studentId_date: {
          classId,
          studentId: student.id,
          date: today
        }
      },
      update: {
        checkInTime: new Date(),
        checkInMethod: 'qr',
        status: 'PRESENT',
        checkInLat: checkInLat ? Number(checkInLat) : undefined,
        checkInLng: checkInLng ? Number(checkInLng) : undefined
      },
      create: {
        classId,
        studentId: student.id,
        date: today,
        status: 'PRESENT',
        checkInTime: new Date(),
        checkInMethod: 'qr',
        checkInLat: checkInLat ? Number(checkInLat) : null,
        checkInLng: checkInLng ? Number(checkInLng) : null,
        schoolId: student.schoolId
      }
    });

    // ATT-P2-002 related: log QR check-in creation
    await prisma.attendanceLog.create({
      data: {
        attendanceId: attendance.id,
        action: 'created',
        newStatus: 'PRESENT',
        performedBy: req.user.id,
        notes: 'QR check-in'
      }
    }).catch(err => logger.warn(`[attendance] qrCheckIn log failed: ${err.message}`));

    return successResponse(res, {
      attendance,
      student: {
        id: student.id,
        name: `${student.user.firstName} ${student.user.lastName}`
      }
    }, 'Check-in successful');
  } catch (error) {
    next(error);
  }
}

async function getClassAttendance(req, res, next) {
  try {
    const { classId } = req.params;
    const { date, startDate, endDate, month, status } = req.query;

    // M-2 FIX: Verify classId belongs to the caller's school.
    // Read access is available to any school member (not restricted by TeacherClass).
    // Teachers may read attendance for any class in the school to support reporting.
    const schoolId = req.schoolId || req.user.schoolId;
    const effectiveRole = req.schoolMembership?.role || req.user.role;
    if (effectiveRole !== 'SUPER_ADMIN' && schoolId) {
      const cls = await prisma.class.findFirst({
        where: { id: classId, schoolId, deletedAt: null },
        select: { id: true }
      });
      if (!cls) return errorResponse(res, 'Class not found in your school', 404);
    }

    // ATT-P2-002: Exclude soft-deleted records from reads.
    const where = { classId, deletedAt: null };

    if (date) {
      const d = new Date(date);
      d.setUTCHours(0, 0, 0, 0);
      where.date = d;
    } else if (month) {
      const [y, m] = month.split('-').map(Number);
      where.date = { gte: new Date(y, m - 1, 1), lt: new Date(y, m, 1) };
    } else if (startDate && endDate) {
      where.date = {
        gte: new Date(startDate),
        lte: new Date(endDate)
      };
    }

    if (status) where.status = status;

    const records = await prisma.attendance.findMany({
      where,
      include: {
        student: {
          include: {
            user: { select: { firstName: true, lastName: true, avatarUrl: true } }
          }
        }
      },
      orderBy: [{ date: 'desc' }, { student: { user: { firstName: 'asc' } } }]
    });

    return successResponse(res, records, 'Attendance fetched');
  } catch (error) {
    next(error);
  }
}

async function getStudentAttendance(req, res, next) {
  try {
    const { studentId } = req.params;
    const { classId, startDate, endDate, month, page = 1, limit = 30 } = req.query;
    const { skip, ...pagination } = getPagination(page, limit);

    // H-4 FIX: Students can only view their own attendance records.
    const effectiveRole = req.schoolMembership?.role || req.user.role;
    if (effectiveRole === 'STUDENT') {
      const myStudent = await prisma.student.findFirst({
        where: { userId: req.user.id, deletedAt: null },
        select: { id: true }
      });
      if (!myStudent || myStudent.id !== studentId) {
        return errorResponse(res, 'Access denied — you can only view your own attendance', 403);
      }
    }
    if (effectiveRole === 'GUARDIAN') {
      const guardian = await prisma.guardian.findFirst({
        where: { userId: req.user.id, deletedAt: null },
        include: { students: { where: { studentId } } }
      });
      if (!guardian || guardian.students.length === 0) {
        return errorResponse(res, 'Access denied — not your linked student', 403);
      }
    }

    // ATT-P2-002: Exclude soft-deleted records.
    const baseWhere = { studentId, deletedAt: null };
    if (classId) baseWhere.classId = classId;
    if (month) {
      const [y, m] = month.split('-').map(Number);
      baseWhere.date = {
        gte: new Date(y, m - 1, 1),
        lt:  new Date(y, m, 1),
      };
    } else if (startDate && endDate) {
      baseWhere.date = { gte: new Date(startDate), lte: new Date(endDate) };
    }

    const [records, total] = await Promise.all([
      prisma.attendance.findMany({
        where: baseWhere,
        include: {
          class: { select: { id: true, name: true } }
        },
        orderBy: { date: 'desc' },
        skip,
        take: pagination.limit
      }),
      prisma.attendance.count({ where: baseWhere })
    ]);

    // ATT-P2-003 FIX: Compute stats from a groupBy over the full dataset, NOT
    // from the paginated page. This ensures statistics always reflect all records
    // regardless of which page is being viewed.
    const statusCounts = await prisma.attendance.groupBy({
      by: ['status'],
      where: { ...baseWhere, deletedAt: null },
      _count: { status: true }
    });

    // POLICY 03: EXCUSED excluded from denominator.
    // POLICY 04: LEFT_EARLY counted as attended.
    // Comment: EXCUSED excluded from denominator per POLICY 03; LEFT_EARLY counted as attended per POLICY 04.
    const countFor = (s) => statusCounts.find(r => r.status === s)?._count.status || 0;
    const present = countFor('PRESENT') + countFor('LEFT_EARLY');
    const absent  = countFor('ABSENT');
    const late    = countFor('LATE');
    const excused = countFor('EXCUSED');
    const eligibleTotal = total - excused;
    const percentage = eligibleTotal > 0 ? Math.round((present / eligibleTotal) * 100) : 0;

    const stats = {
      total,
      present,
      absent,
      late,
      excused,
      leftEarly: countFor('LEFT_EARLY'),
      percentage
    };

    return paginatedResponse(res, { records, stats }, buildPaginationMeta(total, pagination.page, pagination.limit));
  } catch (error) {
    next(error);
  }
}

async function getAttendanceAnalytics(req, res, next) {
  try {
    const { classId, startDate, endDate } = req.query;
    const schoolId = (req.schoolId || req.user.schoolId);

    const where = {};
    const effectiveRoleAnalytics = req.schoolMembership?.role || req.user.role;
    if (schoolId && effectiveRoleAnalytics !== 'SUPER_ADMIN') where.schoolId = schoolId;
    if (classId) where.classId = classId;
    if (startDate && endDate) {
      where.date = { gte: new Date(startDate), lte: new Date(endDate) };
    }
    // ATT-P2-002: Exclude soft-deleted records.
    where.deletedAt = null;

    const records = await prisma.attendance.groupBy({
      by: ['status', 'date'],
      where,
      _count: { status: true },
      orderBy: { date: 'asc' }
    });

    // Build heatmap data
    const heatmap = {};
    records.forEach(r => {
      const dateKey = r.date.toISOString().split('T')[0];
      if (!heatmap[dateKey]) heatmap[dateKey] = {};
      heatmap[dateKey][r.status] = r._count.status;
    });

    // Overall stats grouped by status
    const totals = await prisma.attendance.groupBy({
      by: ['status'],
      where,
      _count: { status: true }
    });

    // POLICY 03 + POLICY 04 compliant summary
    // Comment: EXCUSED excluded from denominator per POLICY 03; LEFT_EARLY counted as attended per POLICY 04.
    const countFor = (s) => totals.find(r => r.status === s)?._count.status || 0;
    const totalAll = totals.reduce((sum, r) => sum + r._count.status, 0);
    const present  = countFor('PRESENT') + countFor('LEFT_EARLY');
    const excused  = countFor('EXCUSED');
    const eligibleTotal = totalAll - excused;
    const percentage = eligibleTotal > 0 ? Math.round((present / eligibleTotal) * 100) : 0;

    return successResponse(res, { heatmap, totals, summary: { total: totalAll, present, excused, percentage } }, 'Analytics fetched');
  } catch (error) {
    next(error);
  }
}

async function updateAttendance(req, res, next) {
  try {
    const { id } = req.params;
    const { status, notes, checkInTime, checkOutTime } = req.body;

    // ATT-P2-002: Exclude soft-deleted records.
    const existing = await prisma.attendance.findFirst({
      where: { id, deletedAt: null },
      include: { teacher: true }
    });
    if (!existing) return errorResponse(res, 'Attendance record not found', 404);

    // H-3 FIX: School isolation check.
    const schoolId = req.schoolId || req.user.schoolId;
    const effectiveRole = req.schoolMembership?.role || req.user.role;
    if (effectiveRole !== 'SUPER_ADMIN' && schoolId && existing.schoolId && existing.schoolId !== schoolId) {
      return errorResponse(res, 'Access denied to this school\'s attendance record', 403);
    }

    // POLICY 02: TEACHER must own the record AND be assigned to the class.
    if (effectiveRole === 'TEACHER') {
      const teacher = await resolveTeacherClass(req.user.id, existing.classId);
      if (!teacher || existing.teacherId !== teacher.id) {
        return errorResponse(res, 'You can only update your own attendance records for assigned classes', 403);
      }
    }

    const updated = await prisma.attendance.update({
      where: { id },
      data: {
        status,
        notes,
        checkInTime: checkInTime ? new Date(checkInTime) : undefined,
        checkOutTime: checkOutTime ? new Date(checkOutTime) : undefined
      }
    });

    // Log the update
    await prisma.attendanceLog.create({
      data: {
        attendanceId: id,
        action: 'status_change',
        previousStatus: existing.status,
        newStatus: status,
        performedBy: req.user.id,
        notes: `Updated by ${effectiveRole}`
      }
    });

    // C2: If status changes to ABSENT/LATE, trigger notification with isolation.
    if (['ABSENT', 'LATE'].includes(status) && !existing.notifiedParent) {
      notifyParentsIsolated(
        { id: updated.id, studentId: updated.studentId, notifiedParent: updated.notifiedParent },
        status,
        updated.date,
        updated.classId
      ).catch(() => {});
    }

    return successResponse(res, updated, 'Attendance updated');
  } catch (error) { next(error); }
}

async function deleteAttendance(req, res, next) {
  try {
    const { id } = req.params;
    const { reason } = req.body || {};

    // ATT-P2-002: Exclude soft-deleted records.
    const existing = await prisma.attendance.findFirst({ where: { id, deletedAt: null } });
    if (!existing) return errorResponse(res, 'Attendance record not found', 404);

    // H-3 FIX: School isolation.
    const schoolId = req.schoolId || req.user.schoolId;
    const effectiveRole = req.schoolMembership?.role || req.user.role;
    if (effectiveRole !== 'SUPER_ADMIN' && schoolId && existing.schoolId && existing.schoolId !== schoolId) {
      return errorResponse(res, 'Access denied to this school\'s attendance record', 403);
    }

    // POLICY 02: TEACHER must own the record AND be assigned to the class.
    if (effectiveRole === 'TEACHER') {
      const teacher = await resolveTeacherClass(req.user.id, existing.classId);
      if (!teacher || existing.teacherId !== teacher.id) {
        return errorResponse(res, 'You can only delete your own attendance records for assigned classes', 403);
      }
    }

    // ATT-P2-002 FIX: Soft delete + AttendanceLog in a transaction.
    await prisma.$transaction([
      prisma.attendanceLog.create({
        data: {
          attendanceId: id,
          action: 'deleted',
          previousStatus: existing.status,
          newStatus: null,
          performedBy: req.user.id,
          notes: reason || null
        }
      }),
      prisma.attendance.update({
        where: { id },
        data: { deletedAt: new Date() }
      })
    ]);

    return successResponse(res, null, 'Attendance record deleted');
  } catch (error) { next(error); }
}

async function getAttendanceReport(req, res, next) {
  try {
    const { classId, studentId, startDate, endDate, status } = req.query;
    const schoolId = (req.schoolId || req.user.schoolId);

    const where = {};
    const effectiveRoleReport2 = req.schoolMembership?.role || req.user.role;
    if (schoolId && effectiveRoleReport2 !== 'SUPER_ADMIN') where.schoolId = schoolId;
    if (classId) where.classId = classId;
    if (studentId) where.studentId = studentId;
    if (status) where.status = status;
    if (startDate && endDate) {
      where.date = { gte: new Date(startDate), lte: new Date(endDate) };
    }
    // ATT-P2-002: Exclude soft-deleted records.
    where.deletedAt = null;

    const effectiveRoleReport = req.schoolMembership?.role || req.user.role;
    if (effectiveRoleReport === 'STUDENT') {
      const student = await prisma.student.findFirst({ where: { userId: req.user.id } });
      if (!student) return errorResponse(res, 'Student profile not found', 404);
      where.studentId = student.id;
    }

    if (effectiveRoleReport === 'GUARDIAN') {
      const guardian = await prisma.guardian.findFirst({
        where: { userId: req.user.id },
        include: { students: { select: { studentId: true } } }
      });
      if (!guardian) return errorResponse(res, 'Guardian profile not found', 404);
      const linkedIds = guardian.students.map(s => s.studentId);
      if (studentId && !linkedIds.includes(studentId)) {
        return errorResponse(res, 'Access denied to this student', 403);
      }
      if (!studentId) where.studentId = { in: linkedIds };
    }

    const records = await prisma.attendance.findMany({
      where,
      include: {
        student: { include: { user: { select: { firstName: true, lastName: true } } } },
        class: { select: { id: true, name: true } }
      },
      orderBy: [{ date: 'desc' }, { student: { user: { firstName: 'asc' } } }]
    });

    // POLICY 03 + POLICY 04 compliant summary
    // Comment: EXCUSED excluded from denominator per POLICY 03; LEFT_EARLY counted as attended per POLICY 04.
    const countBy = (s) => records.filter(r => r.status === s).length;
    const present   = countBy('PRESENT') + countBy('LEFT_EARLY');
    const absent    = countBy('ABSENT');
    const late      = countBy('LATE');
    const excused   = countBy('EXCUSED');
    const leftEarly = countBy('LEFT_EARLY');
    const total     = records.length;
    const eligibleTotal = total - excused;
    const percentage = eligibleTotal > 0 ? Math.round((present / eligibleTotal) * 100) : 0;

    const summary = { total, present, absent, late, excused, leftEarly, percentage };

    return successResponse(res, { records, summary }, 'Attendance report fetched');
  } catch (error) { next(error); }
}

module.exports = {
  markAttendance,
  bulkMarkAttendance,
  qrCheckIn,
  getClassAttendance,
  getStudentAttendance,
  getAttendanceAnalytics,
  updateAttendance,
  deleteAttendance,
  getAttendanceReport
};
