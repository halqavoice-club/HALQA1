'use strict';
/**
 * Audio Progress / Bookmark / Download Unit Tests
 *
 * Covers the five new endpoints added in steps 11-13:
 *   POST /audio/lessons/:id/progress  — upsertProgress
 *   GET  /audio/progress              — getCourseProgress
 *   POST /audio/lessons/:id/bookmark  — toggleBookmark
 *   GET  /audio/bookmarks             — listBookmarks
 *   GET  /audio/lessons/:id/download  — downloadLesson
 *
 * Guards tested:
 *   - Cross-school write guard (lesson.schoolId !== requester schoolId)
 *   - isPublished filter for STUDENT/GUARDIAN
 *   - Server-side completion derivation (positionSec >= duration - 10)
 *   - downloadLesson MAX_DOWNLOAD_SIZE cap (Content-Length pre-check)
 *   - P2002 race handler in toggleBookmark
 *
 * All external deps mocked — no real DB, Redis, or filesystem needed.
 */

const request = require('supertest');
const express = require('express');

// ─── Mock Prisma ──────────────────────────────────────────────────────────────
jest.mock('../utils/prisma');

jest.mock('../utils/redis', () => ({
  isRedisReady: jest.fn(() => false),
  getRedis:     jest.fn(),
}));

jest.mock('../utils/logger', () => ({
  info:  jest.fn(),
  warn:  jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

jest.mock('../utils/storage', () => ({
  saveFile:     jest.fn(),
  deleteFile:   jest.fn(),
  STORAGE_TYPE: 'local',
}));

// ─── Auth middleware: inject user via test helper ─────────────────────────────
jest.mock('../middleware/auth.middleware', () => ({
  authenticate: (req, _res, next) => {
    if (global.__TEST_USER__) req.user = global.__TEST_USER__;
    next();
  },
  authorize:           (..._r) => (_q, _s, next) => next(),
  requireSchoolAccess: (_q, _s, next) => next(),
  optionalAuth:        (_q, _s, next) => next(),
  invalidateUserCache: jest.fn(),
  USER_SELECT:         {},
}));

// ─── schoolAuth: inject schoolMembership + schoolId via test helper ───────────
jest.mock('../middleware/schoolAuth.middleware', () => ({
  requireSchoolMember: () => (req, _res, next) => {
    if (global.__TEST_MEMBERSHIP__) {
      req.schoolMembership = global.__TEST_MEMBERSHIP__;
      req.schoolId         = global.__TEST_MEMBERSHIP__.schoolId;
    } else if (global.__TEST_USER__) {
      req.schoolId = global.__TEST_USER__.schoolId;
    }
    next();
  },
  requireSchoolRole: (..._roles) => (_req, _res, next) => next(),
}));

// Mock multer so upload routes don't fail in test environment
jest.mock('multer', () => {
  const m = () => ({ single: () => (_req, _res, next) => next() });
  m.memoryStorage = () => ({});
  return m;
});

const prisma = require('../utils/prisma');

// ─── App builder ──────────────────────────────────────────────────────────────
function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/audio', require('../routes/audio.routes'));
  app.use(require('../middleware/errorHandler'));
  return app;
}

// ─── Shared fixtures ──────────────────────────────────────────────────────────
const SCHOOL_A = 'school-aaa';
const SCHOOL_B = 'school-bbb';
const USER_ID  = 'user-111';
const LESSON_ID = 'lesson-222';
const COURSE_ID = 'course-333';

const PUBLISHED_LESSON = {
  id: LESSON_ID, title: 'Test Lesson', isPublished: true,
  schoolId: SCHOOL_A, courseId: COURSE_ID, deletedAt: null,
  audioUrl: 'http://cdn.example.com/audio/test.mp3',
  duration: 300, mimeType: 'audio/mpeg', originalName: 'test.mp3',
  downloadCount: 0,
};

const UNPUBLISHED_LESSON = { ...PUBLISHED_LESSON, isPublished: false };
const OTHER_SCHOOL_LESSON = { ...PUBLISHED_LESSON, schoolId: SCHOOL_B };

function setUser(role = 'TEACHER', schoolId = SCHOOL_A) {
  global.__TEST_USER__       = { id: USER_ID, role, schoolId };
  global.__TEST_MEMBERSHIP__ = { userId: USER_ID, schoolId, role, status: 'ACTIVE' };
}

afterEach(() => {
  jest.clearAllMocks();
  global.__TEST_USER__       = null;
  global.__TEST_MEMBERSHIP__ = null;
});

// ─────────────────────────────────────────────────────────────────────────────
// upsertProgress
// ─────────────────────────────────────────────────────────────────────────────
describe('POST /api/v1/audio/lessons/:id/progress — upsertProgress', () => {
  let app;
  beforeEach(() => { app = buildApp(); });

  test('saves progress for a published lesson (TEACHER)', async () => {
    setUser('TEACHER', SCHOOL_A);
    prisma.audioLesson.findUnique.mockResolvedValue(PUBLISHED_LESSON);
    prisma.audioLessonProgress.upsert.mockResolvedValue({
      id: 'prog-1', userId: USER_ID, lessonId: LESSON_ID, courseId: COURSE_ID,
      schoolId: SCHOOL_A, lastPositionSec: 60, totalListenSec: 60, completedAt: null,
    });

    const res = await request(app)
      .post(`/api/v1/audio/lessons/${LESSON_ID}/progress`)
      .send({ positionSec: 60, totalListenSec: 60, completed: false });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(prisma.audioLessonProgress.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId_lessonId: { userId: USER_ID, lessonId: LESSON_ID } },
      })
    );
  });

  test('STUDENT — 404 on unpublished lesson', async () => {
    setUser('STUDENT', SCHOOL_A);
    prisma.audioLesson.findUnique.mockResolvedValue(UNPUBLISHED_LESSON);

    const res = await request(app)
      .post(`/api/v1/audio/lessons/${LESSON_ID}/progress`)
      .send({ positionSec: 10 });

    expect(res.status).toBe(404);
  });

  test('GUARDIAN — 404 on unpublished lesson', async () => {
    setUser('GUARDIAN', SCHOOL_A);
    prisma.audioLesson.findUnique.mockResolvedValue(UNPUBLISHED_LESSON);

    const res = await request(app)
      .post(`/api/v1/audio/lessons/${LESSON_ID}/progress`)
      .send({ positionSec: 10 });

    expect(res.status).toBe(404);
  });

  test('cross-school guard — 404 when lesson belongs to different school', async () => {
    setUser('TEACHER', SCHOOL_A);
    prisma.audioLesson.findUnique.mockResolvedValue(OTHER_SCHOOL_LESSON);

    const res = await request(app)
      .post(`/api/v1/audio/lessons/${LESSON_ID}/progress`)
      .send({ positionSec: 10 });

    expect(res.status).toBe(404);
  });

  test('server-side completion: completed=true only when positionSec >= duration-10', async () => {
    setUser('TEACHER', SCHOOL_A);
    prisma.audioLesson.findUnique.mockResolvedValue({ ...PUBLISHED_LESSON, duration: 300 });
    prisma.audioLessonProgress.upsert.mockResolvedValue({ id: 'p', completedAt: null });

    // positionSec = 285 — that is 300 - 15, so NOT within last 10 s
    await request(app)
      .post(`/api/v1/audio/lessons/${LESSON_ID}/progress`)
      .send({ positionSec: 285, totalListenSec: 285, completed: true });

    const upsertCall = prisma.audioLessonProgress.upsert.mock.calls[0][0];
    // completedAt should NOT be set because 285 < 300 - 10 = 290
    expect(upsertCall.update.completedAt).toBeUndefined();
    expect(upsertCall.create.completedAt).toBeUndefined();
  });

  test('server-side completion: completedAt set when positionSec >= duration-10', async () => {
    setUser('TEACHER', SCHOOL_A);
    prisma.audioLesson.findUnique.mockResolvedValue({ ...PUBLISHED_LESSON, duration: 300 });
    prisma.audioLessonProgress.upsert.mockResolvedValue({ id: 'p', completedAt: new Date() });

    // positionSec = 295 — that is >= 300 - 10 = 290
    await request(app)
      .post(`/api/v1/audio/lessons/${LESSON_ID}/progress`)
      .send({ positionSec: 295, totalListenSec: 295, completed: true });

    const upsertCall = prisma.audioLessonProgress.upsert.mock.calls[0][0];
    expect(upsertCall.update.completedAt).toBeInstanceOf(Date);
  });

  test('server-side completion: completed=true with unknown duration falls back to client assertion', async () => {
    setUser('TEACHER', SCHOOL_A);
    prisma.audioLesson.findUnique.mockResolvedValue({ ...PUBLISHED_LESSON, duration: null });
    prisma.audioLessonProgress.upsert.mockResolvedValue({ id: 'p', completedAt: new Date() });

    await request(app)
      .post(`/api/v1/audio/lessons/${LESSON_ID}/progress`)
      .send({ positionSec: 10, totalListenSec: 10, completed: true });

    const upsertCall = prisma.audioLessonProgress.upsert.mock.calls[0][0];
    // duration is null/0 — trust the client assertion
    expect(upsertCall.update.completedAt).toBeInstanceOf(Date);
  });

  test('400 when positionSec is negative (validation)', async () => {
    setUser('TEACHER', SCHOOL_A);
    const res = await request(app)
      .post(`/api/v1/audio/lessons/${LESSON_ID}/progress`)
      .send({ positionSec: -1 });
    expect(res.status).toBe(400);
  });

  test('404 when lesson not found', async () => {
    setUser('TEACHER', SCHOOL_A);
    prisma.audioLesson.findUnique.mockResolvedValue(null);

    const res = await request(app)
      .post(`/api/v1/audio/lessons/${LESSON_ID}/progress`)
      .send({ positionSec: 10 });

    expect(res.status).toBe(404);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// getCourseProgress
// ─────────────────────────────────────────────────────────────────────────────
describe('GET /api/v1/audio/progress — getCourseProgress', () => {
  let app;
  beforeEach(() => { app = buildApp(); });

  test('returns progress records for the caller\'s course', async () => {
    setUser('STUDENT', SCHOOL_A);
    const records = [
      { id: 'p1', userId: USER_ID, courseId: COURSE_ID, lessonId: LESSON_ID, lastPositionSec: 60, totalListenSec: 60, completedAt: null },
    ];
    prisma.audioLessonProgress.findMany.mockResolvedValue(records);

    const res = await request(app)
      .get(`/api/v1/audio/progress?courseId=${COURSE_ID}`);

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(prisma.audioLessonProgress.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: USER_ID, courseId: COURSE_ID }),
      })
    );
  });

  test('400 when courseId missing', async () => {
    setUser('STUDENT', SCHOOL_A);
    const res = await request(app).get('/api/v1/audio/progress');
    expect(res.status).toBe(400);
  });

  test('scopes query to caller\'s schoolId to prevent cross-school leakage', async () => {
    setUser('STUDENT', SCHOOL_A);
    prisma.audioLessonProgress.findMany.mockResolvedValue([]);

    await request(app).get(`/api/v1/audio/progress?courseId=${COURSE_ID}`);

    const call = prisma.audioLessonProgress.findMany.mock.calls[0][0];
    // The where clause must include the caller's schoolId
    expect(call.where.schoolId).toBe(SCHOOL_A);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// toggleBookmark
// ─────────────────────────────────────────────────────────────────────────────
describe('POST /api/v1/audio/lessons/:id/bookmark — toggleBookmark', () => {
  let app;
  beforeEach(() => { app = buildApp(); });

  test('creates bookmark when none exists', async () => {
    setUser('STUDENT', SCHOOL_A);
    prisma.audioLesson.findUnique.mockResolvedValue(PUBLISHED_LESSON);
    prisma.audioBookmark.findUnique.mockResolvedValue(null);
    prisma.audioBookmark.create.mockResolvedValue({ id: 'bm-1' });

    const res = await request(app)
      .post(`/api/v1/audio/lessons/${LESSON_ID}/bookmark`);

    expect(res.status).toBe(200);
    expect(res.body.data.bookmarked).toBe(true);
    expect(prisma.audioBookmark.create).toHaveBeenCalled();
  });

  test('removes bookmark when it already exists', async () => {
    setUser('STUDENT', SCHOOL_A);
    prisma.audioLesson.findUnique.mockResolvedValue(PUBLISHED_LESSON);
    prisma.audioBookmark.findUnique.mockResolvedValue({ id: 'bm-1' });
    prisma.audioBookmark.delete.mockResolvedValue({ id: 'bm-1' });

    const res = await request(app)
      .post(`/api/v1/audio/lessons/${LESSON_ID}/bookmark`);

    expect(res.status).toBe(200);
    expect(res.body.data.bookmarked).toBe(false);
    expect(prisma.audioBookmark.delete).toHaveBeenCalled();
  });

  test('STUDENT — 404 on unpublished lesson', async () => {
    setUser('STUDENT', SCHOOL_A);
    prisma.audioLesson.findUnique.mockResolvedValue(UNPUBLISHED_LESSON);

    const res = await request(app)
      .post(`/api/v1/audio/lessons/${LESSON_ID}/bookmark`);

    expect(res.status).toBe(404);
  });

  test('GUARDIAN — 404 on unpublished lesson', async () => {
    setUser('GUARDIAN', SCHOOL_A);
    prisma.audioLesson.findUnique.mockResolvedValue(UNPUBLISHED_LESSON);

    const res = await request(app)
      .post(`/api/v1/audio/lessons/${LESSON_ID}/bookmark`);

    expect(res.status).toBe(404);
  });

  test('TEACHER — can bookmark unpublished lesson', async () => {
    setUser('TEACHER', SCHOOL_A);
    prisma.audioLesson.findUnique.mockResolvedValue(UNPUBLISHED_LESSON);
    prisma.audioBookmark.findUnique.mockResolvedValue(null);
    prisma.audioBookmark.create.mockResolvedValue({ id: 'bm-2' });

    const res = await request(app)
      .post(`/api/v1/audio/lessons/${LESSON_ID}/bookmark`);

    expect(res.status).toBe(200);
    expect(res.body.data.bookmarked).toBe(true);
  });

  test('cross-school guard — 404 when lesson belongs to different school', async () => {
    setUser('TEACHER', SCHOOL_A);
    prisma.audioLesson.findUnique.mockResolvedValue(OTHER_SCHOOL_LESSON);

    const res = await request(app)
      .post(`/api/v1/audio/lessons/${LESSON_ID}/bookmark`);

    expect(res.status).toBe(404);
  });

  test('P2002 race: returns bookmarked:true instead of 500 on duplicate-create race', async () => {
    setUser('STUDENT', SCHOOL_A);
    prisma.audioLesson.findUnique.mockResolvedValue(PUBLISHED_LESSON);
    prisma.audioBookmark.findUnique.mockResolvedValue(null);
    // Simulate concurrent create throwing P2002
    prisma.audioBookmark.create.mockRejectedValue({ code: 'P2002' });

    const res = await request(app)
      .post(`/api/v1/audio/lessons/${LESSON_ID}/bookmark`);

    expect(res.status).toBe(200);
    expect(res.body.data.bookmarked).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// listBookmarks
// ─────────────────────────────────────────────────────────────────────────────
describe('GET /api/v1/audio/bookmarks — listBookmarks', () => {
  let app;
  beforeEach(() => { app = buildApp(); });

  test('returns bookmarks for the caller', async () => {
    setUser('STUDENT', SCHOOL_A);
    prisma.audioBookmark.findMany.mockResolvedValue([
      {
        id: 'bm-1', userId: USER_ID, lessonId: LESSON_ID, schoolId: SCHOOL_A, createdAt: new Date(),
        lesson: { ...PUBLISHED_LESSON, course: { id: COURSE_ID, title: 'Course A' }, category: { id: 'cat-1', name: 'Tajwiid', slug: 'tajwiid' } },
      },
    ]);

    const res = await request(app).get('/api/v1/audio/bookmarks');

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].lessonId).toBe(LESSON_ID);
  });

  test('STUDENT — filters out bookmarks where lesson is unpublished (lesson = null after include filter)', async () => {
    setUser('STUDENT', SCHOOL_A);
    // findMany returns bookmark where lesson is null (filtered by isPublished:true inside include)
    prisma.audioBookmark.findMany.mockResolvedValue([
      { id: 'bm-2', userId: USER_ID, lessonId: 'unpub-lesson', schoolId: SCHOOL_A, createdAt: new Date(), lesson: null },
    ]);

    const res = await request(app).get('/api/v1/audio/bookmarks');

    expect(res.status).toBe(200);
    // The null-lesson bookmark must be filtered out
    expect(res.body.data).toHaveLength(0);
  });

  test('scopes findMany to caller\'s schoolId', async () => {
    setUser('STUDENT', SCHOOL_A);
    prisma.audioBookmark.findMany.mockResolvedValue([]);

    await request(app).get('/api/v1/audio/bookmarks');

    const call = prisma.audioBookmark.findMany.mock.calls[0][0];
    expect(call.where.userId).toBe(USER_ID);
    expect(call.where.schoolId).toBe(SCHOOL_A);
  });

  test('STUDENT isPublished filter is applied to include clause', async () => {
    setUser('STUDENT', SCHOOL_A);
    prisma.audioBookmark.findMany.mockResolvedValue([]);

    await request(app).get('/api/v1/audio/bookmarks');

    const call = prisma.audioBookmark.findMany.mock.calls[0][0];
    // lesson include should contain isPublished: true for students
    expect(call.include.lesson.where.isPublished).toBe(true);
  });

  test('TEACHER — no isPublished filter applied to include clause', async () => {
    setUser('TEACHER', SCHOOL_A);
    prisma.audioBookmark.findMany.mockResolvedValue([]);

    await request(app).get('/api/v1/audio/bookmarks');

    const call = prisma.audioBookmark.findMany.mock.calls[0][0];
    // lesson include should NOT force isPublished for teachers
    expect(call.include.lesson.where.isPublished).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// downloadLesson
// ─────────────────────────────────────────────────────────────────────────────
describe('GET /api/v1/audio/lessons/:id/download — downloadLesson', () => {
  let app;

  beforeEach(() => {
    app = buildApp();
    // Default: lesson is published, in requester's school
    prisma.audioLesson.findUnique.mockResolvedValue(PUBLISHED_LESSON);
    // downloadCount increment fires-and-forgets — always succeed silently
    prisma.audioLesson.update.mockResolvedValue({ ...PUBLISHED_LESSON, downloadCount: 1 });
  });

  test('STUDENT — 404 on unpublished lesson', async () => {
    setUser('STUDENT', SCHOOL_A);
    prisma.audioLesson.findUnique.mockResolvedValue(UNPUBLISHED_LESSON);

    const res = await request(app)
      .get(`/api/v1/audio/lessons/${LESSON_ID}/download`);

    expect(res.status).toBe(404);
  });

  test('GUARDIAN — 404 on unpublished lesson', async () => {
    setUser('GUARDIAN', SCHOOL_A);
    prisma.audioLesson.findUnique.mockResolvedValue(UNPUBLISHED_LESSON);

    const res = await request(app)
      .get(`/api/v1/audio/lessons/${LESSON_ID}/download`);

    expect(res.status).toBe(404);
  });

  test('cross-school guard — 404 when lesson belongs to different school', async () => {
    setUser('TEACHER', SCHOOL_A);
    prisma.audioLesson.findUnique.mockResolvedValue(OTHER_SCHOOL_LESSON);

    const res = await request(app)
      .get(`/api/v1/audio/lessons/${LESSON_ID}/download`);

    expect(res.status).toBe(404);
  });

  test('404 when lesson record not found', async () => {
    setUser('TEACHER', SCHOOL_A);
    prisma.audioLesson.findUnique.mockResolvedValue(null);

    const res = await request(app)
      .get(`/api/v1/audio/lessons/${LESSON_ID}/download`);

    expect(res.status).toBe(404);
  });

  test('R2/external URL: 413 when Content-Length exceeds MAX_DOWNLOAD_SIZE', async () => {
    setUser('TEACHER', SCHOOL_A);
    // lesson.audioUrl starts with 'http' — R2/external path
    prisma.audioLesson.findUnique.mockResolvedValue({
      ...PUBLISHED_LESSON,
      audioUrl: 'https://r2.example.com/audio/big.mp3',
    });

    // Mock globalThis.fetch to return a response with oversized Content-Length
    const MAX = 52428800; // 50 MB
    const originalFetch = globalThis.fetch;
    globalThis.fetch = jest.fn().mockResolvedValue({
      ok: true,
      headers: {
        get: (key) => key === 'content-length' ? String(MAX + 1) : null,
      },
      body: null,
    });

    const res = await request(app)
      .get(`/api/v1/audio/lessons/${LESSON_ID}/download`);

    expect(res.status).toBe(413);
    globalThis.fetch = originalFetch;
  });

  test('R2/external URL: 502 when upstream fetch fails (not ok)', async () => {
    setUser('TEACHER', SCHOOL_A);
    prisma.audioLesson.findUnique.mockResolvedValue({
      ...PUBLISHED_LESSON,
      audioUrl: 'https://r2.example.com/audio/missing.mp3',
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = jest.fn().mockResolvedValue({
      ok: false,
      headers: { get: () => null },
      status: 404,
    });

    const res = await request(app)
      .get(`/api/v1/audio/lessons/${LESSON_ID}/download`);

    expect(res.status).toBe(502);
    globalThis.fetch = originalFetch;
  });

  test('local file: 404 when file does not exist on disk', async () => {
    setUser('TEACHER', SCHOOL_A);
    prisma.audioLesson.findUnique.mockResolvedValue({
      ...PUBLISHED_LESSON,
      audioUrl: '/uploads/audio/nonexistent.mp3',
    });

    const res = await request(app)
      .get(`/api/v1/audio/lessons/${LESSON_ID}/download`);

    // File doesn't exist — expect 404
    expect(res.status).toBe(404);
  });

  test('local file: 400 on path traversal attempt', async () => {
    setUser('TEACHER', SCHOOL_A);
    // Craft a URL that attempts path traversal
    prisma.audioLesson.findUnique.mockResolvedValue({
      ...PUBLISHED_LESSON,
      audioUrl: '/uploads/../../../etc/passwd',
    });

    const res = await request(app)
      .get(`/api/v1/audio/lessons/${LESSON_ID}/download`);

    // Path traversal guard must reject before streaming
    expect(res.status).toBe(400);
  });
});
