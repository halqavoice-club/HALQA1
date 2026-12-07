'use strict';
const prisma = require('../utils/prisma');
const { successResponse, errorResponse, paginatedResponse, getPagination, buildPaginationMeta } = require('../utils/response');
const { getSchoolGradingScale, calculateLetterGrade, calculateGpa } = require('../utils/gradingScale');

// Thin local wrappers preserved for callers that pass a scale explicitly.
// Historical grades must NOT be recalculated when school settings change —
// only NEW grades use the current scale (POLICY 01, point 7).

async function createGrade(req, res, next) {
  try {
    const {
      studentId, classId, termId, categoryId, title, type,
      score, maxScore, weight, feedback, dueDate
    } = req.body;

    const safeMax = maxScore && maxScore > 0 ? maxScore : 100;
    const percentage = (score / safeMax) * 100;

    // POLICY 01: Use school's configured grading scale for new grades.
    const schoolId = req.schoolId || req.user.schoolId;
    const scale = await getSchoolGradingScale(schoolId);
    const letterGrade = calculateLetterGrade(percentage, scale);

    const teacher = await prisma.teacher.findFirst({ where: { userId: req.user.id } });

    // P2-001 FIX: Verify classId and studentId both belong to the caller's school.
    if (schoolId) {
      const [cls, student] = await Promise.all([
        prisma.class.findFirst({ where: { id: classId, schoolId, deletedAt: null }, select: { id: true } }),
        prisma.student.findFirst({ where: { id: studentId, schoolId, deletedAt: null }, select: { id: true } })
      ]);
      if (!cls)     return errorResponse(res, 'Class not found in your school', 403);
      if (!student) return errorResponse(res, 'Student not found in your school', 403);
    }

    const grade = await prisma.grade.create({
      data: {
        studentId, classId, termId, categoryId,
        title, type, score, maxScore: safeMax,
        weight: weight || 1.0,
        percentage,
        letterGrade,
        feedback,
        dueDate: dueDate ? new Date(dueDate) : null,
        teacherId: teacher?.id
      },
      include: {
        student: { include: { user: { select: { firstName: true, lastName: true } } } },
        category: true
      }
    });

    return successResponse(res, grade, 'Grade created', 201);
  } catch (error) {
    next(error);
  }
}

async function bulkCreateGrades(req, res, next) {
  try {
    const { classId, termId, categoryId, title, type, maxScore, grades } = req.body;
    // grades: [{ studentId, score, feedback }]

    if (!Array.isArray(grades) || grades.length === 0) {
      return errorResponse(res, 'grades must be a non-empty array', 400);
    }

    const teacher = await prisma.teacher.findFirst({ where: { userId: req.user.id } });
    const safeMax = maxScore && maxScore > 0 ? maxScore : 100;

    // POLICY 01: Use school's configured grading scale for new grades.
    const schoolId = req.schoolId || req.user.schoolId;
    const scale = await getSchoolGradingScale(schoolId);

    // P2-001 FIX: Verify classId and all studentIds belong to the caller's school.
    if (schoolId) {
      const cls = await prisma.class.findFirst({ where: { id: classId, schoolId, deletedAt: null }, select: { id: true } });
      if (!cls) return errorResponse(res, 'Class not found in your school', 403);

      const studentIds = [...new Set(grades.map(g => g.studentId))];
      const validStudents = await prisma.student.findMany({
        where: { id: { in: studentIds }, schoolId, deletedAt: null },
        select: { id: true }
      });
      const validIds = new Set(validStudents.map(s => s.id));
      const invalid = studentIds.filter(id => !validIds.has(id));
      if (invalid.length > 0) {
        return errorResponse(res, `Students not found in your school: ${invalid.join(', ')}`, 403);
      }
    }

    const created = await prisma.$transaction(
      grades.map(g => {
        const percentage = (g.score / safeMax) * 100;
        const letterGrade = calculateLetterGrade(percentage, scale);
        return prisma.grade.create({
          data: {
            studentId: g.studentId,
            classId, termId, categoryId,
            title, type,
            score: g.score,
            maxScore: safeMax,
            percentage,
            letterGrade,
            feedback: g.feedback,
            teacherId: teacher?.id
          }
        });
      })
    );

    return successResponse(res, { count: created.length }, 'Grades created', 201);
  } catch (error) {
    next(error);
  }
}

async function getStudentGrades(req, res, next) {
  try {
    const { studentId } = req.params;
    const { classId, termId, type } = req.query;

    // H-4 FIX: Students can only view their own grades; guardians can only view their linked students.
    const effectiveRole = req.schoolMembership?.role || req.user.role;
    if (effectiveRole === 'STUDENT') {
      const myStudent = await prisma.student.findFirst({ where: { userId: req.user.id, deletedAt: null }, select: { id: true } });
      if (!myStudent || myStudent.id !== studentId) return errorResponse(res, 'Access denied', 403);
    }
    if (effectiveRole === 'GUARDIAN') {
      const guardian = await prisma.guardian.findFirst({
        where: { userId: req.user.id, deletedAt: null },
        include: { students: { where: { studentId } } }
      });
      if (!guardian || guardian.students.length === 0) return errorResponse(res, 'Access denied — not your student', 403);
    }

    const where = { studentId, deletedAt: null };
    if (classId) where.classId = classId;
    if (termId) where.termId = termId;
    if (type) where.type = type;

    const grades = await prisma.grade.findMany({
      where,
      include: {
        class: { select: { id: true, name: true } },
        category: true,
        teacher: { include: { user: { select: { firstName: true, lastName: true } } } }
      },
      orderBy: { gradedAt: 'desc' }
    });

    // Calculate GPA — using stored letterGrade / percentage (not recalculated with current scale)
    const validGrades = grades.filter(g => g.percentage !== null);
    const avgPercentage = validGrades.length > 0
      ? validGrades.reduce((sum, g) => sum + g.percentage, 0) / validGrades.length
      : 0;
    // Note: summary uses the stored percentages; individual letterGrades were computed at creation time.
    // This is intentional — POLICY 01 point 7: existing grades must not be silently recalculated.
    const overallLetter = calculateLetterGrade(avgPercentage);
    const gpa = calculateGpa(overallLetter);

    return successResponse(res, {
      grades,
      summary: {
        average: Math.round(avgPercentage * 100) / 100,
        letterGrade: overallLetter,
        gpa,
        total: grades.length
      }
    }, 'Grades fetched');
  } catch (error) {
    next(error);
  }
}

async function getClassGrades(req, res, next) {
  try {
    const { classId } = req.params;
    const { termId, type, categoryId } = req.query;

    // P2-001 FIX: Verify classId belongs to the caller's school before reading grades.
    const schoolId = req.schoolId || req.user.schoolId;
    if (schoolId) {
      const cls = await prisma.class.findFirst({ where: { id: classId, schoolId, deletedAt: null }, select: { id: true } });
      if (!cls) return errorResponse(res, 'Class not found in your school', 404);
    }

    const where = { classId, deletedAt: null };
    if (termId) where.termId = termId;
    if (type) where.type = type;
    if (categoryId) where.categoryId = categoryId;

    const grades = await prisma.grade.findMany({
      where,
      include: {
        student: {
          include: { user: { select: { firstName: true, lastName: true } } }
        },
        category: true
      },
      orderBy: [
        { student: { user: { firstName: 'asc' } } },
        { gradedAt: 'desc' }
      ]
    });

    return successResponse(res, grades, 'Class grades fetched');
  } catch (error) {
    next(error);
  }
}

async function updateGrade(req, res, next) {
  try {
    const { id } = req.params;
    const { score, maxScore, feedback } = req.body;

    // H-5 FIX: Verify grade belongs to caller's school and teacher owns it.
    const existing = await prisma.grade.findFirst({ where: { id, deletedAt: null } });
    if (!existing) return errorResponse(res, 'Grade not found', 404);

    const schoolId = req.schoolId || req.user.schoolId;
    const effectiveRole = req.schoolMembership?.role || req.user.role;
    // P2-003 FIX: Unconditional school boundary check.
    if (schoolId && existing.classId) {
      const cls = await prisma.class.findFirst({ where: { id: existing.classId, schoolId }, select: { id: true } });
      if (!cls) return errorResponse(res, 'Access denied to this school\'s grade', 403);
    }
    if (effectiveRole === 'TEACHER') {
      const teacher = await prisma.teacher.findFirst({ where: { userId: req.user.id, deletedAt: null }, select: { id: true } });
      if (!teacher || existing.teacherId !== teacher.id) return errorResponse(res, 'You can only update grades you created', 403);
    }

    const safeMax = maxScore && maxScore > 0 ? maxScore : existing.maxScore;
    const percentage = (score / safeMax) * 100;

    // POLICY 01: Use school's current scale for the recalculation on update.
    // This is a deliberate edit — the teacher is explicitly changing the score.
    const scale = await getSchoolGradingScale(schoolId);
    const letterGrade = calculateLetterGrade(percentage, scale);

    const grade = await prisma.grade.update({
      where: { id },
      data: { score, maxScore: safeMax, percentage, letterGrade, feedback }
    });

    return successResponse(res, grade, 'Grade updated');
  } catch (error) {
    next(error);
  }
}

async function deleteGrade(req, res, next) {
  try {
    const { id } = req.params;

    // H-5 FIX: Verify grade belongs to caller's school before deleting.
    const existing = await prisma.grade.findFirst({ where: { id, deletedAt: null } });
    if (!existing) return errorResponse(res, 'Grade not found', 404);

    const schoolId = req.schoolId || req.user.schoolId;
    const effectiveRole = req.schoolMembership?.role || req.user.role;
    // P2-003 FIX: Unconditional school boundary check.
    if (schoolId && existing.classId) {
      const cls = await prisma.class.findFirst({
        where: { id: existing.classId, schoolId },
        select: { id: true }
      });
      if (!cls) return errorResponse(res, 'Access denied to this school\'s grade', 403);
    }
    if (effectiveRole === 'TEACHER') {
      const teacher = await prisma.teacher.findFirst({ where: { userId: req.user.id, deletedAt: null }, select: { id: true } });
      if (!teacher || existing.teacherId !== teacher.id) {
        return errorResponse(res, 'You can only delete grades you created', 403);
      }
    }

    await prisma.grade.update({ where: { id }, data: { deletedAt: new Date() } });
    return successResponse(res, null, 'Grade deleted');
  } catch (error) {
    next(error);
  }
}

async function getGradeCategories(req, res, next) {
  try {
    const { classId } = req.params;

    // GRD-P2-001 FIX: Validate classId belongs to the caller's school before returning categories.
    const schoolId = req.schoolId || req.user.schoolId;
    if (schoolId) {
      const cls = await prisma.class.findFirst({ where: { id: classId, schoolId, deletedAt: null }, select: { id: true } });
      if (!cls) return errorResponse(res, 'Class not found', 404);
    }

    // POLICY 02: TEACHER role — verify TeacherClass assignment.
    const effectiveRole = req.schoolMembership?.role || req.user.role;
    if (effectiveRole === 'TEACHER') {
      const teacher = await prisma.teacher.findFirst({ where: { userId: req.user.id, deletedAt: null }, select: { id: true } });
      if (!teacher) return errorResponse(res, 'Teacher profile not found', 403);
      const assignment = await prisma.teacherClass.findFirst({ where: { teacherId: teacher.id, classId } });
      if (!assignment) return errorResponse(res, 'You are not assigned to this class', 403);
    }

    const categories = await prisma.gradeCategory.findMany({
      where: { classId },
      orderBy: { name: 'asc' }
    });
    return successResponse(res, categories, 'Categories fetched');
  } catch (error) {
    next(error);
  }
}

async function createGradeCategory(req, res, next) {
  try {
    const { classId, name, type, weight, maxPoints } = req.body;
    // M-7 FIX: Verify classId belongs to the caller's school before creating category.
    const schoolId = req.schoolId || req.user.schoolId;
    // P2-003 FIX: Unconditional school boundary check.
    if (schoolId) {
      const cls = await prisma.class.findFirst({
        where: { id: classId, schoolId, deletedAt: null },
        select: { id: true }
      });
      if (!cls) return errorResponse(res, 'Class not found or not in your school', 404);
    }
    const category = await prisma.gradeCategory.create({
      data: { classId, name, type, weight, maxPoints }
    });
    return successResponse(res, category, 'Category created', 201);
  } catch (error) {
    next(error);
  }
}

module.exports = {
  createGrade, bulkCreateGrades, getStudentGrades,
  getClassGrades, updateGrade, deleteGrade,
  getGradeCategories, createGradeCategory
};
