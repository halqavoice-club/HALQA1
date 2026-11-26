const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const prisma = require('../utils/prisma');
const { saveFile, deleteFile, STORAGE_TYPE } = require('../utils/storage');
const { successResponse, errorResponse, paginatedResponse, getPagination, buildPaginationMeta } = require('../utils/response');
const logger = require('../utils/logger');

// ─── DEFAULT CATEGORIES ───────────────────────────────────────────────────────
const DEFAULT_CATEGORIES = [
  { name: 'Tafsiira',  slug: 'tafsiira',  description: 'Quranic exegesis and interpretation' },
  { name: 'Riyaada',   slug: 'riyaada',   description: 'Spiritual exercises and devotional practices' },
  { name: 'Tawhiid',   slug: 'tawhiid',   description: 'Islamic monotheism and creed' },
  { name: 'Usool',     slug: 'usool',     description: 'Principles of Islamic jurisprudence' },
  { name: 'Buluga',    slug: 'buluga',    description: 'Hadith studies and Bulugh al-Maram' },
  { name: 'Tajwiid',   slug: 'tajwiid',   description: 'Rules of Quranic recitation' },
  { name: 'Arbina',    slug: 'arbina',    description: 'The Forty Hadith (Arba\'een al-Nawawi)' },
];

// ─── SEED DEFAULT CATEGORIES ──────────────────────────────────────────────────
async function seedDefaultCategories(schoolId) {
  for (const cat of DEFAULT_CATEGORIES) {
    await prisma.audioCategory.upsert({
      where: { schoolId_slug: { schoolId: schoolId || '', slug: cat.slug } },
      update: {},
      create: {
        schoolId: schoolId || null,
        name: cat.name,
        slug: cat.slug,
        description: cat.description,
        isDefault: true,
        isCustom: false
      }
    });
  }
}

// ─── CATEGORIES ───────────────────────────────────────────────────────────────

async function listCategories(req, res, next) {
  try {
    const schoolId = (req.schoolId || req.user.schoolId);

    // Auto-seed defaults if none exist
    const count = await prisma.audioCategory.count({
      where: { schoolId: schoolId || null, deletedAt: null }
    });
    if (count === 0) await seedDefaultCategories(schoolId);

    const categories = await prisma.audioCategory.findMany({
      where: { schoolId: schoolId || null, deletedAt: null },
      include: {
        _count: { select: { courses: true, lessons: true } }
      },
      orderBy: [{ isDefault: 'desc' }, { name: 'asc' }]
    });

    return successResponse(res, categories, 'Categories fetched');
  } catch (error) { next(error); }
}

async function createCategory(req, res, next) {
  try {
    const { name, description } = req.body;
    const schoolId = (req.schoolId || req.user.schoolId);
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

    const existing = await prisma.audioCategory.findFirst({
      where: { schoolId: schoolId || null, slug, deletedAt: null }
    });
    if (existing) return errorResponse(res, 'Category with this name already exists', 409);

    const category = await prisma.audioCategory.create({
      data: {
        schoolId: schoolId || null,
        name,
        slug,
        description: description || null,
        isDefault: false,
        isCustom: true,
        createdBy: req.user.id
      }
    });

    return successResponse(res, category, 'Category created', 201);
  } catch (error) { next(error); }
}

async function deleteCategory(req, res, next) {
  try {
    const cat = await prisma.audioCategory.findUnique({ where: { id: req.params.id } });
    if (!cat) return errorResponse(res, 'Category not found', 404);
    if (cat.isDefault) return errorResponse(res, 'Cannot delete default categories', 403);

    await prisma.audioCategory.update({
      where: { id: req.params.id },
      data: { deletedAt: new Date() }
    });
    return successResponse(res, null, 'Category deleted');
  } catch (error) { next(error); }
}

// ─── COURSES ──────────────────────────────────────────────────────────────────

async function listCourses(req, res, next) {
  try {
    const { categoryId, teacherId, search, page = 1, limit = 20 } = req.query;
    const schoolId = (req.schoolId || req.user.schoolId);
    const { skip, ...pagination } = getPagination(page, limit);

    // Step 2: filter by isPublished for students/guardians
    const effectiveRole = req.schoolMembership?.role || req.user.role;
    const isLimitedRole = effectiveRole === 'STUDENT' || effectiveRole === 'GUARDIAN';

    const where = {
      deletedAt: null,
      ...(schoolId && { schoolId }),
      ...(isLimitedRole && { isPublished: true }),
    };
    if (categoryId) where.categoryId = categoryId;
    if (teacherId) where.teacherId = teacherId;
    if (search) where.title = { contains: String(search) };

    const [courses, total] = await Promise.all([
      prisma.audioCourse.findMany({
        where,
        include: {
          category: { select: { id: true, name: true, slug: true } },
          teacher: { include: { user: { select: { firstName: true, lastName: true, avatarUrl: true } } } },
          _count: { select: { lessons: { where: { deletedAt: null } } } }
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: pagination.limit
      }),
      prisma.audioCourse.count({ where })
    ]);

    return paginatedResponse(res, courses, buildPaginationMeta(total, pagination.page, pagination.limit));
  } catch (error) { next(error); }
}

async function getCourse(req, res, next) {
  try {
    // Step 1: add deletedAt: null to enforce soft-delete
    const course = await prisma.audioCourse.findUnique({
      where: { id: req.params.id, deletedAt: null },
      include: {
        category: true,
        teacher: { include: { user: { select: { firstName: true, lastName: true, avatarUrl: true } } } },
        lessons: {
          where: { deletedAt: null },
          orderBy: { orderIndex: 'asc' },
          include: {
            teacher: { include: { user: { select: { firstName: true, lastName: true } } } }
          }
        }
      }
    });
    if (!course) return errorResponse(res, 'Course not found', 404);

    // Step 2: filter lessons by isPublished for students/guardians
    const effectiveRole = req.schoolMembership?.role || req.user.role;
    const isLimitedRole = effectiveRole === 'STUDENT' || effectiveRole === 'GUARDIAN';

    // Review fix 1: block access to unpublished course for limited roles
    if (isLimitedRole && !course.isPublished) {
      return errorResponse(res, 'Course not found', 404);
    }

    if (isLimitedRole) {
      course.lessons = course.lessons.filter(l => l.isPublished);
    }

    return successResponse(res, course);
  } catch (error) { next(error); }
}

async function createCourse(req, res, next) {
  try {
    const { title, description, categoryId } = req.body;
    const schoolId = (req.schoolId || req.user.schoolId);

    const teacher = await prisma.teacher.findFirst({ where: { userId: req.user.id } });
    // F-6 FIX: Use effectiveRole — recognizes MEMBER users with school-scoped TEACHER membership.
    const effectiveRole = req.schoolMembership?.role || req.user.role;
    if (!teacher && effectiveRole === 'TEACHER') {
      return errorResponse(res, 'Teacher profile not found', 404);
    }

    // Teachers use their own profile; admins can pass teacherId or leave null
    const teacherId = teacher?.id || req.body.teacherId || null;
    if (effectiveRole === 'TEACHER' && !teacherId) {
      return errorResponse(res, 'Teacher ID required', 400);
    }

    const course = await prisma.audioCourse.create({
      data: {
        schoolId: schoolId || null,
        categoryId,
        teacherId,
        title,
        description: description || null
      },
      include: {
        category: { select: { id: true, name: true } },
        teacher: { include: { user: { select: { firstName: true, lastName: true } } } }
      }
    });

    return successResponse(res, course, 'Course created', 201);
  } catch (error) { next(error); }
}

async function updateCourse(req, res, next) {
  try {
    const { title, description, categoryId, isPublished } = req.body;
    // Step 1: add deletedAt: null to enforce soft-delete
    const course = await prisma.audioCourse.findUnique({ where: { id: req.params.id, deletedAt: null } });
    if (!course) return errorResponse(res, 'Course not found', 404);

    // Teachers can only edit their own
    // F-6 FIX: Use effectiveRole to recognize MEMBER users with TEACHER school membership.
    const effectiveRole = req.schoolMembership?.role || req.user.role;
    if (effectiveRole === 'TEACHER') {
      const teacher = await prisma.teacher.findFirst({ where: { userId: req.user.id } });
      if (course.teacherId !== teacher?.id) return errorResponse(res, 'Not authorized', 403);
    }

    const updated = await prisma.audioCourse.update({
      where: { id: req.params.id },
      data: { title, description, categoryId, isPublished }
    });
    return successResponse(res, updated, 'Course updated');
  } catch (error) { next(error); }
}

async function deleteCourse(req, res, next) {
  try {
    // Step 1: add deletedAt: null to enforce soft-delete
    const course = await prisma.audioCourse.findUnique({ where: { id: req.params.id, deletedAt: null } });
    if (!course) return errorResponse(res, 'Course not found', 404);

    // F-6 FIX: Use effectiveRole for delete course auth.
    const effectiveRoleDelete = req.schoolMembership?.role || req.user.role;
    if (effectiveRoleDelete === 'TEACHER') {
      const teacher = await prisma.teacher.findFirst({ where: { userId: req.user.id } });
      if (course.teacherId !== teacher?.id) return errorResponse(res, 'Not authorized', 403);
    }

    await prisma.audioCourse.update({ where: { id: req.params.id }, data: { deletedAt: new Date() } });
    return successResponse(res, null, 'Course deleted');
  } catch (error) { next(error); }
}

// ─── AUDIO LESSONS ────────────────────────────────────────────────────────────

async function listLessons(req, res, next) {
  try {
    const { courseId, categoryId, teacherId, search, page = 1, limit = 20 } = req.query;
    const schoolId = (req.schoolId || req.user.schoolId);
    const { skip, ...pagination } = getPagination(page, limit);

    // Step 2: filter by isPublished for students/guardians
    const effectiveRole = req.schoolMembership?.role || req.user.role;
    const isLimitedRole = effectiveRole === 'STUDENT' || effectiveRole === 'GUARDIAN';

    const where = {
      deletedAt: null,
      ...(schoolId && { schoolId }),
      ...(isLimitedRole && { isPublished: true }),
    };
    if (courseId) where.courseId = courseId;
    if (categoryId) where.categoryId = categoryId;
    if (teacherId) where.teacherId = teacherId;
    if (search) where.title = { contains: String(search) };

    const [lessons, total] = await Promise.all([
      prisma.audioLesson.findMany({
        where,
        include: {
          course: { select: { id: true, title: true } },
          category: { select: { id: true, name: true, slug: true } },
          teacher: { include: { user: { select: { firstName: true, lastName: true, avatarUrl: true } } } }
        },
        orderBy: [{ courseId: 'asc' }, { orderIndex: 'asc' }, { createdAt: 'desc' }],
        skip,
        take: pagination.limit
      }),
      prisma.audioLesson.count({ where })
    ]);

    return paginatedResponse(res, lessons, buildPaginationMeta(total, pagination.page, pagination.limit));
  } catch (error) { next(error); }
}

async function getLesson(req, res, next) {
  try {
    // Step 1: add deletedAt: null to enforce soft-delete
    const lesson = await prisma.audioLesson.findUnique({
      where: { id: req.params.id, deletedAt: null },
      include: {
        course: { select: { id: true, title: true } },
        category: { select: { id: true, name: true } },
        teacher: { include: { user: { select: { firstName: true, lastName: true, avatarUrl: true } } } }
      }
    });
    if (!lesson) return errorResponse(res, 'Lesson not found', 404);

    // Review fix 2: block access to unpublished lesson for STUDENT/GUARDIAN
    const effectiveRoleGet = req.schoolMembership?.role || req.user.role;
    if ((effectiveRoleGet === 'STUDENT' || effectiveRoleGet === 'GUARDIAN') && !lesson.isPublished) {
      return errorResponse(res, 'Lesson not found', 404);
    }

    return successResponse(res, lesson);
  } catch (error) { next(error); }
}

// Step 3: dedicated play count endpoint
async function playLesson(req, res, next) {
  try {
    // Check lesson exists and is not soft-deleted
    const lesson = await prisma.audioLesson.findUnique({
      where: { id: req.params.id, deletedAt: null },
    });
    if (!lesson) return errorResponse(res, 'Lesson not found', 404);

    // Review fix 2: block play count increment for STUDENT/GUARDIAN on unpublished lessons
    const effectiveRolePlay = req.schoolMembership?.role || req.user.role;
    if ((effectiveRolePlay === 'STUDENT' || effectiveRolePlay === 'GUARDIAN') && !lesson.isPublished) {
      return errorResponse(res, 'Lesson not found', 404);
    }

    await prisma.audioLesson.update({
      where: { id: req.params.id },
      data: { playCount: { increment: 1 } },
    });

    return successResponse(res, { success: true });
  } catch (error) { next(error); }
}

async function uploadLesson(req, res, next) {
  try {
    if (!req.file) return errorResponse(res, 'Audio file required', 400);

    const { title, description, courseId, categoryId, orderIndex } = req.body;
    // Step 4: read duration from body
    const duration = req.body.duration ? parseInt(req.body.duration, 10) : null;
    const schoolId = (req.schoolId || req.user.schoolId);

    const teacher = await prisma.teacher.findFirst({ where: { userId: req.user.id } });
    // F-6 FIX: Use effectiveRole for upload lesson auth.
    const effectiveRoleUpload = req.schoolMembership?.role || req.user.role;
    if (!teacher && effectiveRoleUpload === 'TEACHER') {
      return errorResponse(res, 'Teacher profile not found', 404);
    }
    // Teachers use their own profile; admins can pass teacherId or leave null
    const teacherId = teacher?.id || req.body.teacherId || null;
    if (effectiveRoleUpload === 'TEACHER' && !teacherId) {
      return errorResponse(res, 'Teacher profile not found', 404);
    }

    // Verify course belongs to this teacher (or admin)
    const course = await prisma.audioCourse.findUnique({ where: { id: courseId } });
    if (!course) return errorResponse(res, 'Course not found', 404);
    // Admin can upload to any course; teacher can only upload to their own
    if (effectiveRoleUpload === 'TEACHER' && course.teacherId !== teacherId) {
      return errorResponse(res, 'Not authorized to add lessons to this course', 403);
    }

    // Save to configured storage (local or S3)
    const ext      = path.extname(req.file.originalname).toLowerCase();
    const filename = `${uuidv4()}${ext}`;
    const { url: audioUrl, storageType } = await saveFile(
      req.file.buffer,
      filename,
      req.file.mimetype,
      'audio'
    );

    const lesson = await prisma.audioLesson.create({
      data: {
        schoolId:     schoolId || null,
        courseId,
        categoryId:   categoryId || course.categoryId,
        teacherId,
        title,
        description:  description || null,
        audioUrl,
        filename,
        originalName: req.file.originalname,
        mimeType:     req.file.mimetype,
        fileSize:     req.file.size,
        duration:     duration,
        orderIndex:   orderIndex ? parseInt(orderIndex) : 0,
      },
      include: {
        course:   { select: { id: true, title: true } },
        category: { select: { id: true, name: true } },
        teacher:  { include: { user: { select: { firstName: true, lastName: true } } } },
      },
    });

    return successResponse(res, lesson, 'Audio lesson uploaded', 201);
  } catch (error) { next(error); }
}

async function updateLesson(req, res, next) {
  try {
    const { title, description, orderIndex, isPublished } = req.body;
    // Step 1: add deletedAt: null to enforce soft-delete
    const lesson = await prisma.audioLesson.findUnique({ where: { id: req.params.id, deletedAt: null } });
    if (!lesson) return errorResponse(res, 'Lesson not found', 404);

    // F-6 FIX: Use effectiveRole for update lesson auth.
    const effectiveRoleUpdate = req.schoolMembership?.role || req.user.role;
    if (effectiveRoleUpdate === 'TEACHER') {
      const teacher = await prisma.teacher.findFirst({ where: { userId: req.user.id } });
      if (lesson.teacherId !== teacher?.id) return errorResponse(res, 'Not authorized', 403);
    }

    const updated = await prisma.audioLesson.update({
      where: { id: req.params.id },
      data: {
        title,
        description,
        // Step 7: fix falsy-zero bug — explicitly check for undefined/null/empty string
        orderIndex: (orderIndex !== undefined && orderIndex !== null && orderIndex !== '') ? parseInt(orderIndex, 10) : undefined,
        // Step 9: isPublished toggle — already destructured above, include explicitly
        isPublished: isPublished !== undefined ? Boolean(isPublished) : undefined,
      }
    });
    return successResponse(res, updated, 'Lesson updated');
  } catch (error) { next(error); }
}

async function deleteLesson(req, res, next) {
  try {
    // Step 1: add deletedAt: null to enforce soft-delete
    const lesson = await prisma.audioLesson.findUnique({ where: { id: req.params.id, deletedAt: null } });
    if (!lesson) return errorResponse(res, 'Lesson not found', 404);

    // F-6 FIX: Use effectiveRole for delete lesson auth.
    const effectiveRoleDeleteLesson = req.schoolMembership?.role || req.user.role;
    if (effectiveRoleDeleteLesson === 'TEACHER') {
      const teacher = await prisma.teacher.findFirst({ where: { userId: req.user.id } });
      if (lesson.teacherId !== teacher?.id) return errorResponse(res, 'Not authorized', 403);
    }

    // Soft delete
    await prisma.audioLesson.update({ where: { id: req.params.id }, data: { deletedAt: new Date() } });

    // Delete the audio file from storage (R2 or local)
    // audioUrl may be a full URL (R2) or a local path — deleteFile handles both
    if (lesson.audioUrl) {
      await deleteFile(lesson.audioUrl).catch(err =>
        logger.warn(`[audio] Could not delete file for lesson ${lesson.id}: ${err.message}`)
      );
    }

    return successResponse(res, null, 'Lesson deleted');
  } catch (error) { next(error); }
}

// Step 8: lesson reordering handler
async function reorderLessons(req, res, next) {
  try {
    const courseId = req.params.id;
    const lessons = req.body.lessons; // array of { id, orderIndex }

    if (!Array.isArray(lessons) || lessons.length === 0) {
      return errorResponse(res, 'lessons array is required', 400);
    }

    const schoolId = (req.schoolId || req.user.schoolId);
    const ids = lessons.map(l => l.id);

    // Validate all lesson IDs belong to this course and school
    const existing = await prisma.audioLesson.findMany({
      where: {
        id: { in: ids },
        courseId,
        deletedAt: null,
        course: { schoolId: schoolId || undefined },
      },
      select: { id: true },
    });

    if (existing.length !== ids.length) {
      return errorResponse(res, 'One or more lesson IDs are invalid or do not belong to this course', 400);
    }

    // Review fix 3: enforce teacher ownership — a TEACHER may only reorder lessons
    // in a course they own, consistent with updateLesson / deleteLesson.
    const effectiveRoleReorder = req.schoolMembership?.role || req.user.role;
    if (effectiveRoleReorder === 'TEACHER') {
      const course = await prisma.audioCourse.findUnique({ where: { id: courseId }, select: { teacherId: true } });
      const teacher = await prisma.teacher.findFirst({ where: { userId: req.user.id }, select: { id: true } });
      if (!course || course.teacherId !== teacher?.id) {
        return errorResponse(res, 'Not authorized', 403);
      }
    }

    // Update all orderIndex values in a transaction
    await prisma.$transaction(
      lessons.map(l =>
        prisma.audioLesson.update({
          where: { id: l.id },
          data: { orderIndex: l.orderIndex },
        })
      )
    );

    // Return updated lessons ordered by orderIndex
    const updated = await prisma.audioLesson.findMany({
      where: { courseId, deletedAt: null },
      orderBy: { orderIndex: 'asc' },
      include: {
        course: { select: { id: true, title: true } },
        category: { select: { id: true, name: true, slug: true } },
        teacher: { include: { user: { select: { firstName: true, lastName: true } } } },
      },
    });

    return successResponse(res, updated, 'Lesson order updated');
  } catch (error) { next(error); }
}

// ─── PROGRESS ────────────────────────────────────────────────────────────────

async function upsertProgress(req, res, next) {
  try {
    const { id: lessonId } = req.params;
    const { positionSec = 0, totalListenSec = 0, completed = false } = req.body;
    const userId  = req.user.id;
    const schoolId = (req.schoolId || req.user.schoolId) || null;

    const effectiveRole = req.schoolMembership?.role || req.user.role;
    const isLimitedRole = effectiveRole === 'STUDENT' || effectiveRole === 'GUARDIAN';

    const lesson = await prisma.audioLesson.findUnique({
      where: { id: lessonId, deletedAt: null },
    });
    if (!lesson) return errorResponse(res, 'Lesson not found', 404);
    if (isLimitedRole && !lesson.isPublished) return errorResponse(res, 'Lesson not found', 404);
    // Cross-school write guard: lesson must belong to the requester's school
    if (schoolId && lesson.schoolId && lesson.schoolId !== schoolId) {
      return errorResponse(res, 'Lesson not found', 404);
    }

    // Derive completed server-side: only trust completed:true when positionSec is
    // within the last 10 s of the lesson's known duration. If duration is unknown,
    // fall back to the client assertion (audio duration metadata may not be stored).
    const serverCompleted =
      completed &&
      (lesson.duration == null || lesson.duration === 0 || positionSec >= lesson.duration - 10);

    const progress = await prisma.audioLessonProgress.upsert({
      where: { userId_lessonId: { userId, lessonId } },
      update: {
        lastPositionSec: positionSec,
        totalListenSec,
        lastPlayedAt: new Date(),
        ...(serverCompleted ? { completedAt: new Date() } : {}),
      },
      create: {
        userId,
        lessonId,
        courseId: lesson.courseId,
        schoolId,
        lastPositionSec: positionSec,
        totalListenSec,
        ...(serverCompleted ? { completedAt: new Date() } : {}),
      },
    });

    return successResponse(res, progress, 'Progress saved');
  } catch (error) { next(error); }
}

async function getCourseProgress(req, res, next) {
  try {
    const { courseId } = req.query;
    if (!courseId) return errorResponse(res, 'courseId query param required', 400);

    // Finding 1: add schoolId filter to prevent cross-school progress leakage
    // req.schoolId is set by requireSchoolMember before this controller runs
    const schoolId = (req.schoolId || req.user.schoolId) || undefined;

    const records = await prisma.audioLessonProgress.findMany({
      where: {
        userId: req.user.id,
        courseId,
        ...(schoolId ? { schoolId } : {}),
      },
    });

    return successResponse(res, records, 'Progress fetched');
  } catch (error) { next(error); }
}

// ─── BOOKMARKS ────────────────────────────────────────────────────────────────

async function toggleBookmark(req, res, next) {
  try {
    const { id: lessonId } = req.params;
    const userId  = req.user.id;
    const schoolId = (req.schoolId || req.user.schoolId) || null;

    const effectiveRole = req.schoolMembership?.role || req.user.role;
    const isLimitedRole = effectiveRole === 'STUDENT' || effectiveRole === 'GUARDIAN';

    const lesson = await prisma.audioLesson.findUnique({
      where: { id: lessonId, deletedAt: null },
    });
    if (!lesson) return errorResponse(res, 'Lesson not found', 404);
    if (isLimitedRole && !lesson.isPublished) return errorResponse(res, 'Lesson not found', 404);
    // Cross-school write guard: lesson must belong to the requester's school
    if (schoolId && lesson.schoolId && lesson.schoolId !== schoolId) {
      return errorResponse(res, 'Lesson not found', 404);
    }

    const existing = await prisma.audioBookmark.findUnique({
      where: { userId_lessonId: { userId, lessonId } },
    });

    if (existing) {
      await prisma.audioBookmark.delete({ where: { userId_lessonId: { userId, lessonId } } });
      return successResponse(res, { bookmarked: false }, 'Bookmark removed');
    }

    // Finding 5: catch P2002 unique-violation from rapid double-tap race — treat as success
    try {
      await prisma.audioBookmark.create({ data: { userId, lessonId, schoolId } });
    } catch (createErr) {
      if (createErr.code !== 'P2002') throw createErr;
      // Another concurrent request already created the bookmark — that's fine
    }
    return successResponse(res, { bookmarked: true }, 'Bookmark added');
  } catch (error) { next(error); }
}

async function listBookmarks(req, res, next) {
  try {
    const userId  = req.user.id;
    const schoolId = req.schoolId || req.user.schoolId;

    const effectiveRole = req.schoolMembership?.role || req.user.role;
    const isLimitedRole = effectiveRole === 'STUDENT' || effectiveRole === 'GUARDIAN';

    const bookmarks = await prisma.audioBookmark.findMany({
      where: {
        userId,
        ...(schoolId ? { schoolId } : {}),
      },
      include: {
        lesson: {
          where: {
            deletedAt: null,
            // Finding 2: hide unpublished lessons from STUDENT/GUARDIAN bookmarks
            ...(isLimitedRole ? { isPublished: true } : {}),
          },
          include: {
            course:   { select: { id: true, title: true } },
            category: { select: { id: true, name: true, slug: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    // Filter out bookmarks whose lesson was soft-deleted or unpublished (lesson will be null after the where filter)
    const filtered = bookmarks.filter(b => b.lesson !== null);

    return successResponse(res, filtered, 'Bookmarks fetched');
  } catch (error) { next(error); }
}

// ─── DOWNLOAD (tracked) ───────────────────────────────────────────────────────

async function downloadLesson(req, res, next) {
  try {
    const { id: lessonId } = req.params;
    const schoolId = (req.schoolId || req.user.schoolId) || null;

    const effectiveRole = req.schoolMembership?.role || req.user.role;
    const isLimitedRole = effectiveRole === 'STUDENT' || effectiveRole === 'GUARDIAN';

    const lesson = await prisma.audioLesson.findUnique({
      where: { id: lessonId, deletedAt: null },
    });
    if (!lesson) return errorResponse(res, 'Lesson not found', 404);
    if (isLimitedRole && !lesson.isPublished) return errorResponse(res, 'Lesson not found', 404);
    // Cross-school write guard
    if (schoolId && lesson.schoolId && lesson.schoolId !== schoolId) {
      return errorResponse(res, 'Lesson not found', 404);
    }

    const audioUrl = lesson.audioUrl;
    const safeFilename = encodeURIComponent(lesson.originalName || lesson.filename || 'audio.mp3');
    const contentType = lesson.mimeType || 'audio/mpeg';

    // R2 or external URL — stream through backend to avoid XHR CORS issues.
    // The browser downloads via an authenticated API request so the Authorization
    // header is never sent cross-origin and no bucket CORS config is needed.
    if (audioUrl && audioUrl.startsWith('http')) {
      // Finding 3: enforce a configurable max download size to prevent unbounded streams
      // from saturating the Node process. Default to the upload limit (50 MB).
      const MAX_DOWNLOAD_BYTES = parseInt(process.env.MAX_DOWNLOAD_SIZE || '', 10) || 52428800; // 50 MB

      res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
      res.setHeader('Content-Type', contentType);

      // Node 18+ has globalThis.fetch; use native https as fallback for older runtimes
      if (typeof globalThis.fetch === 'function') {
        const upstream = await globalThis.fetch(audioUrl);
        // Finding 4: increment only after upstream confirms success
        if (!upstream.ok) return errorResponse(res, 'Could not fetch audio file', 502);
        const cl = upstream.headers.get('content-length');
        // Finding 3: reject early if Content-Length exceeds the cap
        if (cl && parseInt(cl, 10) > MAX_DOWNLOAD_BYTES) {
          return errorResponse(res, 'Audio file exceeds maximum download size', 413);
        }
        if (cl) res.setHeader('Content-Length', cl);
        prisma.audioLesson.update({
          where: { id: lessonId },
          data: { downloadCount: { increment: 1 } },
        }).catch(err => logger.warn(`[audio] downloadCount increment failed for ${lessonId}: ${err.message}`));
        const { Readable, Transform } = require('stream');
        // Finding 3: enforce byte cap during pipe via a Transform that aborts on overflow
        let bytesReceived = 0;
        const limiter = new Transform({
          transform(chunk, _enc, callback) {
            bytesReceived += chunk.length;
            if (bytesReceived > MAX_DOWNLOAD_BYTES) {
              res.destroy();
              return callback(new Error('Download size limit exceeded'));
            }
            callback(null, chunk);
          }
        });
        Readable.fromWeb(upstream.body).pipe(limiter).pipe(res);
      } else {
        const { get: httpGet } = audioUrl.startsWith('https') ? require('https') : require('http');
        httpGet(audioUrl, (upstream) => {
          if (upstream.statusCode && upstream.statusCode >= 400) {
            return errorResponse(res, 'Could not fetch audio file', 502);
          }
          const upstreamCl = upstream.headers['content-length'];
          // Finding 3: reject early if Content-Length exceeds the cap
          if (upstreamCl && parseInt(upstreamCl, 10) > MAX_DOWNLOAD_BYTES) {
            upstream.destroy();
            return errorResponse(res, 'Audio file exceeds maximum download size', 413);
          }
          if (upstreamCl) res.setHeader('Content-Length', upstreamCl);
          // Finding 4: increment after upstream confirms 2xx
          prisma.audioLesson.update({
            where: { id: lessonId },
            data: { downloadCount: { increment: 1 } },
          }).catch(err => logger.warn(`[audio] downloadCount increment failed for ${lessonId}: ${err.message}`));
          // Finding 3: enforce byte cap during pipe
          const { Transform } = require('stream');
          let bytesReceived = 0;
          const limiter = new Transform({
            transform(chunk, _enc, callback) {
              bytesReceived += chunk.length;
              if (bytesReceived > MAX_DOWNLOAD_BYTES) {
                upstream.destroy();
                res.destroy();
                return callback(new Error('Download size limit exceeded'));
              }
              callback(null, chunk);
            }
          });
          upstream.pipe(limiter).pipe(res);
        }).on('error', () => errorResponse(res, 'Error streaming audio file', 502));
      }
      return;
    }

    // Local file — resolve path and stream
    const uploadDir = path.resolve(process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads'));
    // audioUrl is like /uploads/audio/uuid.mp3 — strip the leading /uploads/
    const relativePath = audioUrl.startsWith('/uploads/')
      ? audioUrl.slice('/uploads/'.length)
      : audioUrl.replace(/^\//, '');
    const fullPath = path.resolve(path.join(uploadDir, relativePath));

    // Guard against path traversal: resolved path must stay inside uploadDir
    if (!fullPath.startsWith(uploadDir + path.sep) && fullPath !== uploadDir) {
      return errorResponse(res, 'Invalid file path', 400);
    }

    if (!fs.existsSync(fullPath)) {
      return errorResponse(res, 'Audio file not found on server', 404);
    }

    // Finding 4: increment after confirming file exists
    prisma.audioLesson.update({
      where: { id: lessonId },
      data: { downloadCount: { increment: 1 } },
    }).catch(err => logger.warn(`[audio] downloadCount increment failed for ${lessonId}: ${err.message}`));

    res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
    res.setHeader('Content-Type', contentType);
    const stream = fs.createReadStream(fullPath);
    stream.on('error', () => errorResponse(res, 'Error reading audio file', 500));
    stream.pipe(res);
  } catch (error) { next(error); }
}

// ─── ANALYTICS (Step 17) ──────────────────────────────────────────────────────

async function getAudioAnalytics(req, res, next) {
  try {
    const effectiveRole = req.schoolMembership?.role || req.user.role;
    if (effectiveRole !== 'SCHOOL_ADMIN') return errorResponse(res, 'Forbidden', 403);

    const schoolId = req.schoolId || req.user.schoolId;

    const schoolWhere = schoolId ? { schoolId } : {};

    const [
      totalCourses,
      totalLessons,
      listenAgg,
      downloadAgg,
      playAgg,
      mostPlayedLessons,
      mostDownloadedLessons,
      recentlyCompleted,
      studentEngagementAgg,
    ] = await Promise.all([
      prisma.audioCourse.count({ where: { ...schoolWhere, deletedAt: null } }),
      prisma.audioLesson.count({ where: { ...schoolWhere, deletedAt: null } }),
      prisma.audioLessonProgress.aggregate({
        _sum: { totalListenSec: true },
        where: schoolId ? { schoolId } : {},
      }),
      prisma.audioLesson.aggregate({
        _sum: { downloadCount: true },
        where: { ...schoolWhere, deletedAt: null },
      }),
      prisma.audioLesson.aggregate({
        _sum: { playCount: true },
        where: { ...schoolWhere, deletedAt: null },
      }),
      prisma.audioLesson.findMany({
        where: { ...schoolWhere, deletedAt: null },
        orderBy: { playCount: 'desc' },
        take: 5,
        select: {
          id: true,
          title: true,
          playCount: true,
          course: { select: { title: true } },
        },
      }),
      prisma.audioLesson.findMany({
        where: { ...schoolWhere, deletedAt: null },
        orderBy: { downloadCount: 'desc' },
        take: 5,
        select: {
          id: true,
          title: true,
          downloadCount: true,
          course: { select: { title: true } },
        },
      }),
      prisma.audioLessonProgress.findMany({
        where: {
          ...(schoolId ? { schoolId } : {}),
          completedAt: { not: null },
        },
        orderBy: { completedAt: 'desc' },
        take: 10,
        include: {
          lesson: { select: { title: true } },
          course: { select: { title: true } },
        },
      }),
      prisma.audioLessonProgress.groupBy({
        by: ['userId'],
        where: schoolId ? { schoolId } : {},
        _count: { userId: true },
      }),
    ]);

    // Most active courses — aggregate playCount per course for non-deleted lessons
    const coursePlayAgg = await prisma.audioLesson.groupBy({
      by: ['courseId'],
      where: { ...schoolWhere, deletedAt: null },
      _sum: { playCount: true },
      orderBy: { _sum: { playCount: 'desc' } },
      take: 5,
    });

    const courseIds = coursePlayAgg.map(r => r.courseId);
    const courseDetails = courseIds.length > 0
      ? await prisma.audioCourse.findMany({
          where: { id: { in: courseIds }, deletedAt: null },
          select: { id: true, title: true },
        })
      : [];
    const courseMap = Object.fromEntries(courseDetails.map(c => [c.id, c.title]));

    const mostActiveCourses = coursePlayAgg.map(r => ({
      courseId:   r.courseId,
      title:      courseMap[r.courseId] || null,
      totalPlays: r._sum.playCount || 0,
    }));

    const totalListenMinutes = Math.round((listenAgg._sum.totalListenSec || 0) / 60);

    return successResponse(res, {
      totalCourses,
      totalLessons,
      totalListenMinutes,
      totalDownloads:   downloadAgg._sum.downloadCount || 0,
      totalPlays:       playAgg._sum.playCount || 0,
      mostPlayedLessons: mostPlayedLessons.map(l => ({
        id:          l.id,
        title:       l.title,
        courseTitle: l.course?.title || null,
        playCount:   l.playCount,
      })),
      mostDownloadedLessons: mostDownloadedLessons.map(l => ({
        id:            l.id,
        title:         l.title,
        courseTitle:   l.course?.title || null,
        downloadCount: l.downloadCount,
      })),
      mostActiveCourses,
      recentlyCompleted: recentlyCompleted.map(p => ({
        lessonTitle:  p.lesson?.title || null,
        courseTitle:  p.course?.title || null,
        userId:       p.userId,
        completedAt:  p.completedAt,
      })),
      studentEngagement: studentEngagementAgg.length,
    }, 'Analytics fetched');
  } catch (error) { next(error); }
}

// ─── COURSE COVER IMAGE UPLOAD (Step 19) ─────────────────────────────────────

const coverImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 }, // 2 MB
  fileFilter: (req, file, cb) => {
    const allowed = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
    allowed.includes(file.mimetype)
      ? cb(null, true)
      : cb(new Error('Only JPEG, PNG, or WebP images are allowed'));
  },
});

async function uploadCourseCover(req, res, next) {
  try {
    if (!req.file) return errorResponse(res, 'Image file required', 400);

    const course = await prisma.audioCourse.findUnique({ where: { id: req.params.id, deletedAt: null } });
    if (!course) return errorResponse(res, 'Course not found', 404);

    const effectiveRole = req.schoolMembership?.role || req.user.role;
    if (effectiveRole === 'TEACHER') {
      const teacher = await prisma.teacher.findFirst({ where: { userId: req.user.id } });
      if (course.teacherId !== teacher?.id) return errorResponse(res, 'Not authorized', 403);
    }

    const ext = path.extname(req.file.originalname).toLowerCase() || '.jpg';
    const filename = `${uuidv4()}${ext}`;
    const { url: coverUrl } = await saveFile(req.file.buffer, filename, req.file.mimetype, 'covers');

    const updated = await prisma.audioCourse.update({
      where: { id: req.params.id },
      data: { coverUrl },
    });

    if (course.coverUrl) {
      deleteFile(course.coverUrl).catch(err =>
        logger.warn(`[audio] Could not delete old cover for course ${course.id}: ${err.message}`)
      );
    }

    return successResponse(res, updated, 'Course cover updated');
  } catch (error) { next(error); }
}

module.exports = {
  listCategories, createCategory, deleteCategory,
  listCourses, getCourse, createCourse, updateCourse, deleteCourse,
  listLessons, getLesson, playLesson, uploadLesson, updateLesson, deleteLesson,
  reorderLessons,
  upsertProgress, getCourseProgress,
  toggleBookmark, listBookmarks,
  downloadLesson,
  getAudioAnalytics,
  coverImageUpload, uploadCourseCover,
};
