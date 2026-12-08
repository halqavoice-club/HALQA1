const prisma = require('../utils/prisma');
const { successResponse, errorResponse, paginatedResponse, getPagination, buildPaginationMeta } = require('../utils/response');
const { getIo } = require('../sockets');

async function createBehaviorLog(req, res, next) {
  try {
    const { studentId, type, category, points, description, date } = req.body;

    // Validate points range
    if (points < -99 || points > 99) {
      return errorResponse(res, 'Points must be between -99 and +99', 400);
    }

    // SEC-002: verify student belongs to caller's school
    const schoolId = req.schoolId;
    const student = await prisma.student.findFirst({
      where: { id: studentId, schoolId, deletedAt: null },
      select: { id: true }
    });
    if (!student) return errorResponse(res, 'Student not found', 404);

    // Get teacher record
    const teacher = await prisma.teacher.findFirst({
      where: { userId: req.user.id }
    });

    // GAP FIX: Use effectiveRole so MEMBER+TEACHER membership users are checked
    // the same as legacy TEACHER global role users.
    const effectiveRoleBehavior = req.schoolMembership?.role || req.user.role;
    if (!teacher && effectiveRoleBehavior === 'TEACHER') {
      return errorResponse(res, 'Teacher profile not found', 404);
    }

    const log = await prisma.behaviorLog.create({
      data: {
        student: { connect: { id: studentId } },
        // H-1 FIX: Remove req.body.teacherId fallback — never accept teacherId from client.
        // The teacher is always resolved from the authenticated user's own teacher record.
        // If the user is SCHOOL_ADMIN/SUPER_ADMIN with no teacher record, the log is
        // created without a teacher link (adminNote can carry context).
        ...(teacher?.id
          ? { teacher: { connect: { id: teacher.id } } }
          : {}
        ),
        type,
        category,
        points: type === 'NEGATIVE' ? -Math.abs(points) : Math.abs(points),
        description,
        date: date ? new Date(date) : new Date()
      },
      include: {
        student: {
          include: {
            user: { select: { firstName: true, lastName: true } },
            guardianLinks: {
              include: {
                guardian: {
                  include: { user: { select: { id: true, email: true } } }
                }
              }
            }
          }
        },
        teacher: {
          include: { user: { select: { firstName: true, lastName: true } } }
        }
      }
    });

    // Notify guardians for negative behavior
    if (type === 'NEGATIVE') {
      const io = getIo();
      const studentName = `${log.student.user.firstName} ${log.student.user.lastName}`;
      const guardianLinks = log.student.guardianLinks;

      // P2-006: batch create notifications instead of per-guardian loop
      if (guardianLinks.length > 0) {
        await prisma.notification.createMany({
          data: guardianLinks.map(gl => ({
            userId: gl.guardian.user.id,
            schoolId: (req.schoolId || req.user.schoolId),
            type: 'BEHAVIOR',
            title: 'Behavior Alert',
            body: `${studentName} received a behavior note: ${category} (${points} points)`,
            data: { behaviorLogId: log.id, studentId }
          }))
        });
      }

      if (io) {
        for (const link of guardianLinks) {
          io.to(`user:${link.guardian.user.id}`).emit('behavior:alert', {
            studentName,
            category,
            points,
            type,
            description
          });
        }
      }
    }

    return successResponse(res, log, 'Behavior log created', 201);
  } catch (error) {
    next(error);
  }
}

async function getStudentBehavior(req, res, next) {
  try {
    const { studentId } = req.params;
    const { startDate, endDate, type, category, page = 1, limit = 20 } = req.query;
    const { skip, ...pagination } = getPagination(page, limit);

    // Role-based scope: guardians can only view their linked students' behavior
    // Same pattern as getStudentAttendance (H-4 fix)
    const effectiveRole = req.schoolMembership?.role || req.user.role;
    if (effectiveRole === 'STUDENT') {
      const myStudent = await prisma.student.findFirst({ where: { userId: req.user.id, deletedAt: null }, select: { id: true } });
      if (!myStudent || myStudent.id !== studentId) return errorResponse(res, 'Access denied — you can only view your own behavior', 403);
    }
    if (effectiveRole === 'GUARDIAN') {
      const guardian = await prisma.guardian.findFirst({
        where: { userId: req.user.id, deletedAt: null },
        include: { students: { where: { studentId } } }
      });
      if (!guardian || guardian.students.length === 0) return errorResponse(res, 'Access denied — not your linked student', 403);
    }

    const where = { studentId, deletedAt: null };
    if (type) where.type = type;
    if (category) where.category = category;
    if (startDate && endDate) {
      where.date = { gte: new Date(startDate), lte: new Date(endDate) };
    }

    const [logs, total] = await Promise.all([
      prisma.behaviorLog.findMany({
        where,
        include: {
          teacher: {
            include: { user: { select: { firstName: true, lastName: true } } }
          }
        },
        orderBy: { date: 'desc' },
        skip,
        take: pagination.limit
      }),
      prisma.behaviorLog.count({ where })
    ]);

    // Calculate total points
    const pointsSum = await prisma.behaviorLog.aggregate({
      where: { studentId, deletedAt: null },
      _sum: { points: true }
    });

    const stats = {
      totalPoints: pointsSum._sum.points || 0,
      positive: logs.filter(l => l.type === 'POSITIVE').length,
      negative: logs.filter(l => l.type === 'NEGATIVE').length
    };

    return paginatedResponse(res, { logs, stats }, buildPaginationMeta(total, pagination.page, pagination.limit));
  } catch (error) {
    next(error);
  }
}

async function getBehaviorSummary(req, res, next) {
  try {
    const { classId, startDate, endDate } = req.query;
    const schoolId = (req.schoolId || req.user.schoolId);

    // Get all students in class
    const enrollments = classId
      ? await prisma.enrollment.findMany({
          where: { classId, isActive: true },
          select: { studentId: true }
        })
      : [];

    const studentIds = enrollments.map(e => e.studentId);

    const where = {
      deletedAt: null,
      ...(studentIds.length > 0 && { studentId: { in: studentIds } }),
      ...(startDate && endDate && {
        date: { gte: new Date(startDate), lte: new Date(endDate) }
      })
    };

    const summary = await prisma.behaviorLog.groupBy({
      by: ['studentId', 'type'],
      where,
      _sum: { points: true },
      _count: { id: true }
    });

    return successResponse(res, summary, 'Behavior summary fetched');
  } catch (error) {
    next(error);
  }
}

// ─── P1-003: School-wide behavior leaderboard ─────────────────────────────────

/**
 * GET /api/v1/behavior/leaderboard
 * Aggregates BehaviorLog points per student for the caller's school.
 * Any active school member (teacher, student, admin) can view.
 * Query params: classId (optional), period (week|month|term|all, default all),
 * limit (default 50, capped at 100).
 */
async function getBehaviorLeaderboard(req, res, next) {
  try {
    const schoolId = req.schoolId || req.user.schoolId;
    const { classId } = req.query;
    const period = (req.query.period || 'all').toLowerCase();
    if (!['week', 'month', 'term', 'all'].includes(period)) {
      return errorResponse(res, 'Invalid period — must be week, month, term or all', 400);
    }
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));

    // Optional class filter — the class must belong to the caller's school
    if (classId) {
      const cls = await prisma.class.findFirst({
        where: { id: classId, schoolId, deletedAt: null },
        select: { id: true }
      });
      if (!cls) return errorResponse(res, 'Class not found in your school', 404);
    }

    // Period window on log creation time
    let createdAt;
    if (period !== 'all') {
      const since = new Date();
      if (period === 'week')      since.setDate(since.getDate() - 7);
      else if (period === 'month') since.setMonth(since.getMonth() - 1);
      else if (period === 'term')  since.setMonth(since.getMonth() - 3);
      createdAt = { gte: since };
    }

    // Review finding 4: aggregate with a database groupBy (studentId, type) instead of
    // loading every log into Node. School / soft-delete / class scoping is pushed into
    // the where clause via the student relation; the optional classId filter narrows to
    // students actively enrolled in that class.
    const groups = await prisma.behaviorLog.groupBy({
      by: ['studentId', 'type'],
      where: {
        deletedAt: null,
        student: {
          schoolId,
          deletedAt: null,
          ...(classId && { enrollments: { some: { classId, isActive: true } } })
        },
        ...(createdAt && { createdAt })
      },
      _sum: { points: true },
      _count: { _all: true }
    });

    // Aggregate per student — POSITIVE points add, NEGATIVE points subtract
    const agg = new Map();
    for (const g of groups) {
      const a = agg.get(g.studentId) || {
        totalPoints: 0, positivePoints: 0, negativePoints: 0, logCount: 0
      };
      const pts = g._sum.points || 0;
      if (g.type === 'NEGATIVE') {
        const abs = Math.abs(pts);
        a.negativePoints += abs;
        a.totalPoints -= abs;
      } else {
        a.positivePoints += pts;
        a.totalPoints += pts;
      }
      a.logCount += g._count._all;
      agg.set(g.studentId, a);
    }

    // Rank in memory (one entry per student with logs), then hydrate only the top N
    const ranked = [...agg.entries()]
      .map(([studentId, a]) => ({ studentId, ...a }))
      .sort((x, y) => y.totalPoints - x.totalPoints)
      .slice(0, limit);

    const topStudents = ranked.length > 0
      ? await prisma.student.findMany({
          where: { id: { in: ranked.map(r => r.studentId) }, schoolId, deletedAt: null },
          select: {
            id: true,
            studentId: true,
            user: { select: { firstName: true, lastName: true, avatarUrl: true } },
            enrollments: {
              where: { isActive: true },
              orderBy: { enrolledAt: 'desc' },
              select: { class: { select: { name: true } } }
            }
          }
        })
      : [];
    const studentMap = new Map(topStudents.map(s => [s.id, s]));

    const leaderboard = ranked
      .map(entry => {
        const s = studentMap.get(entry.studentId);
        return {
          studentId: entry.studentId,
          studentNumber: s?.studentId || null,
          name: `${s?.user?.firstName || ''} ${s?.user?.lastName || ''}`.trim(),
          avatarUrl: s?.user?.avatarUrl || null,
          className: s?.enrollments[0]?.class?.name || null,
          totalPoints: entry.totalPoints,
          positivePoints: entry.positivePoints,
          negativePoints: entry.negativePoints,
          logCount: entry.logCount
        };
      })
      .map((entry, i) => ({ rank: i + 1, ...entry }));

    return successResponse(res, {
      leaderboard,
      period,
      schoolId,
      generatedAt: new Date().toISOString()
    }, 'Behavior leaderboard fetched');
  } catch (error) {
    next(error);
  }
}

async function updateBehaviorLog(req, res, next) {
  try {
    const { id } = req.params;
    const { points, description, category } = req.body;

    // H-6 FIX: Verify the log belongs to the caller's school and teacher owns it.
    const existing = await prisma.behaviorLog.findFirst({ where: { id, deletedAt: null } });
    if (!existing) return errorResponse(res, 'Behavior log not found', 404);

    const schoolId = req.schoolId || req.user.schoolId;
    const effectiveRole = req.schoolMembership?.role || req.user.role;
    // School isolation: verify the student belongs to the caller's school
    if (effectiveRole !== 'SUPER_ADMIN' && schoolId) {
      const student = await prisma.student.findFirst({
        where: { id: existing.studentId, schoolId },
        select: { id: true }
      });
      if (!student) return errorResponse(res, 'Access denied to this school\'s behavior log', 403);
    }
    // Teacher ownership: teachers can only update their own logs
    if (effectiveRole === 'TEACHER') {
      const teacher = await prisma.teacher.findFirst({ where: { userId: req.user.id, deletedAt: null }, select: { id: true } });
      if (!teacher || existing.teacherId !== teacher.id) {
        return errorResponse(res, 'You can only update behavior logs you created', 403);
      }
    }

    const safePoints = points !== undefined
      ? (req.body.type === 'NEGATIVE' ? -Math.abs(points) : Math.abs(points))
      : existing.points;

    const log = await prisma.behaviorLog.update({
      where: { id },
      data: {
        ...(points  !== undefined && { points: safePoints }),
        ...(description !== undefined && { description }),
        ...(category !== undefined && { category }),
      }
    });

    return successResponse(res, log, 'Behavior log updated');
  } catch (error) {
    next(error);
  }
}

async function deleteBehaviorLog(req, res, next) {
  try {
    const { id } = req.params;

    // H-6 FIX: Verify school isolation and teacher ownership before deleting.
    const existing = await prisma.behaviorLog.findFirst({ where: { id, deletedAt: null } });
    if (!existing) return errorResponse(res, 'Behavior log not found', 404);

    const schoolId = req.schoolId || req.user.schoolId;
    const effectiveRole = req.schoolMembership?.role || req.user.role;
    if (effectiveRole !== 'SUPER_ADMIN' && schoolId) {
      const student = await prisma.student.findFirst({
        where: { id: existing.studentId, schoolId },
        select: { id: true }
      });
      if (!student) return errorResponse(res, 'Access denied to this school\'s behavior log', 403);
    }
    if (effectiveRole === 'TEACHER') {
      const teacher = await prisma.teacher.findFirst({ where: { userId: req.user.id, deletedAt: null }, select: { id: true } });
      if (!teacher || existing.teacherId !== teacher.id) {
        return errorResponse(res, 'You can only delete behavior logs you created', 403);
      }
    }

    await prisma.behaviorLog.update({ where: { id }, data: { deletedAt: new Date() } });
    return successResponse(res, null, 'Behavior log deleted');
  } catch (error) {
    next(error);
  }
}

module.exports = {
  createBehaviorLog,
  getStudentBehavior,
  getBehaviorSummary,
  getBehaviorLeaderboard,
  updateBehaviorLog,
  deleteBehaviorLog
};
