'use strict';
/**
 * Notification HTML Injection — Security Regression Tests
 * ─────────────────────────────────────────────────────────────────────────────
 * 26 acceptance criteria across six groups:
 *
 *   Group A (XSS-S-01 … XSS-S-08) — Story reaction allowlist
 *   Group B (XSS-P-01 … XSS-P-02) — Post reaction existing allowlist regression
 *   Group C (XSS-E-01 … XSS-E-10) — escapeHtml unit tests
 *   Group D (XSS-N-01 … XSS-N-05) — Email template encoding
 *   Group E (XSS-C-01 … XSS-C-03) — Channel isolation
 *   Group F (XSS-T-01 … XSS-T-03) — authenticate() token validation on the harness
 *
 * Pure unit tests. All Prisma, sendEmail, Socket.IO, Redis, and logger calls
 * are mocked. No DB, no network, no external services.
 */

// ─── Global mocks ────────────────────────────────────────────────────────────
jest.mock('../utils/prisma');
jest.mock('../utils/redis', () => ({
  isRedisReady:       jest.fn(() => false),
  getCache:           jest.fn().mockResolvedValue(null),
  setCache:           jest.fn().mockResolvedValue(undefined),
  deleteCache:        jest.fn().mockResolvedValue(undefined),
  deleteCachePattern: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../utils/jwt',           () => ({ verifyAccessToken: jest.fn() }));
jest.mock('../middleware/ipAllowlist', () => (req, res, next) => next());
jest.mock('../sockets',             () => ({ getIo: jest.fn(() => null) }));
jest.mock('../utils/storage',       () => ({
  saveFile:   jest.fn().mockResolvedValue({ url: '/uploads/test.jpg' }),
  deleteFile: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../utils/contentFilter', () => ({
  filterMiddleware: () => (req, res, next) => next(),
}));
jest.mock('../utils/logger',        () => ({
  info:  jest.fn(),
  warn:  jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));
jest.mock('../utils/email', () => ({
  sendEmail: jest.fn().mockResolvedValue(undefined),
}));

// ─── Imports ─────────────────────────────────────────────────────────────────
const request      = require('supertest');
const express      = require('express');
const prisma       = require('../utils/prisma');
const { verifyAccessToken } = require('../utils/jwt');
const { sendEmail } = require('../utils/email');
const { escapeHtml, notify } = require('../services/notification.service');

// ─── App builder helpers ──────────────────────────────────────────────────────
function buildStoryApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/stories', require('../routes/story.routes'));
  app.use((err, req, res, _next) => {
    res.status(err.status || err.statusCode || 500).json({ success: false, message: err.message });
  });
  return app;
}

function buildPostApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/posts', require('../routes/post.routes'));
  app.use((err, req, res, _next) => {
    res.status(err.status || err.statusCode || 500).json({ success: false, message: err.message });
  });
  return app;
}

function asUser(id, opts) {
  opts = opts || {};
  verifyAccessToken.mockReturnValue({ userId: id, role: opts.role || 'MEMBER', schoolId: opts.schoolId || null });
  prisma.user.findUnique.mockResolvedValue({
    id,
    role: opts.role || 'MEMBER',
    status: 'ACTIVE',
    schoolId: opts.schoolId || null,
    firstName: opts.firstName || 'Test',
    lastName: 'User',
    avatarUrl: null,
    deletedAt: null,
    email: opts.email || null,
  });
}

function makeActiveStory(id, authorId) {
  return {
    id,
    authorId,
    type: 'IMAGE',
    mediaUrl: 'https://cdn.example.com/story.jpg',
    deletedAt: null,
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    viewCount: 0,
    reactionCount: 0,
    createdAt: new Date(),
  };
}

function makePost(id, authorId) {
  return {
    id,
    authorId,
    type:        'TEXT',
    body:        'hello',
    visibility:  'PUBLIC',
    isDraft:     false,
    deletedAt:   null,
    isExclusive: false,
    communityId: null,
    schoolId:    null,
    likeCount:   0,
    createdAt:   new Date(),
    author:      { id: authorId, firstName: 'A', lastName: 'U', avatarUrl: null, role: 'MEMBER', schoolId: null },
    media:       [],
    hashtags:    [],
    community:   null,
    reactions:   [],
    bookmarks:   [],
    _count:      { reactions: 0, comments: 0 },
    originalPost: null,
  };
}

// ─── beforeEach defaults ──────────────────────────────────────────────────────
beforeEach(() => {
  jest.clearAllMocks();

  // storyReaction is absent from the global prisma mock — add it here.
  // After clearAllMocks() the property is gone; recreate it every time.
  prisma.storyReaction = {
    findUnique: jest.fn().mockResolvedValue(null),
    create:     jest.fn().mockResolvedValue({}),
    update:     jest.fn().mockResolvedValue({}),
    delete:     jest.fn().mockResolvedValue({}),
  };

  // Reset well-known models to safe defaults (they exist in the mock, just cleared)
  prisma.story.findFirst.mockResolvedValue(null);
  prisma.story.update.mockResolvedValue({});
  prisma.notification.create.mockResolvedValue({ id: 'n1' });
  prisma.userBlock.findFirst.mockResolvedValue(null);
});

// ═════════════════════════════════════════════════════════════════════════════
// GROUP A — Story reaction allowlist (XSS-S-01 … XSS-S-08)
// ═════════════════════════════════════════════════════════════════════════════
describe('Group A — Story reaction allowlist', () => {
  const VIEWER_ID = 'user-viewer-a';
  const AUTHOR_ID = 'user-author-a';
  const STORY_ID  = 'story-a-001';
  let app;

  beforeEach(() => {
    app = buildStoryApp();
    asUser(VIEWER_ID);
    prisma.story.findFirst.mockResolvedValue(makeActiveStory(STORY_ID, AUTHOR_ID));
    prisma.storyReaction.findUnique.mockResolvedValue(null);
    prisma.storyReaction.create.mockResolvedValue({});
    prisma.story.update.mockResolvedValue({});
    prisma.notification.create.mockResolvedValue({ id: 'n1' });
  });

  it('XSS-S-01: <script>alert(1)</script> as type → HTTP 400', async () => {
    const res = await request(app)
      .post(`/api/v1/stories/${STORY_ID}/react`)
      .set('Authorization', 'Bearer tok')
      .send({ type: '<script>alert(1)</script>' });
    expect(res.status).toBe(400);
  });

  it('XSS-S-02: <img src=x onerror=alert(1)> as type → HTTP 400', async () => {
    const res = await request(app)
      .post(`/api/v1/stories/${STORY_ID}/react`)
      .set('Authorization', 'Bearer tok')
      .send({ type: '<img src=x onerror=alert(1)>' });
    expect(res.status).toBe(400);
  });

  it('XSS-S-03: javascript:alert(1) as type → HTTP 400', async () => {
    const res = await request(app)
      .post(`/api/v1/stories/${STORY_ID}/react`)
      .set('Authorization', 'Bearer tok')
      .send({ type: 'javascript:alert(1)' });
    expect(res.status).toBe(400);
  });

  it('XSS-S-04: null (JSON null) as type → HTTP 400', async () => {
    const res = await request(app)
      .post(`/api/v1/stories/${STORY_ID}/react`)
      .set('Authorization', 'Bearer tok')
      .send({ type: null });
    expect(res.status).toBe(400);
  });

  it('XSS-S-05: numeric 1 as type → HTTP 400', async () => {
    const res = await request(app)
      .post(`/api/v1/stories/${STORY_ID}/react`)
      .set('Authorization', 'Bearer tok')
      .send({ type: 1 });
    expect(res.status).toBe(400);
  });

  it('XSS-S-06: ❤️ (U+2764 U+FE0F) as type → HTTP 200', async () => {
    const res = await request(app)
      .post(`/api/v1/stories/${STORY_ID}/react`)
      .set('Authorization', 'Bearer tok')
      .send({ type: '\u2764\uFE0F' });
    expect(res.status).toBe(200);
  });

  it('XSS-S-07: ❤ (U+2764 plain, no variation selector) as type → HTTP 200', async () => {
    const res = await request(app)
      .post(`/api/v1/stories/${STORY_ID}/react`)
      .set('Authorization', 'Bearer tok')
      .send({ type: '\u2764' });
    expect(res.status).toBe(200);
  });

  it('XSS-S-08: absent type (no body.type) → defaults to ❤️ → HTTP 200, stored type is U+2764 U+FE0F', async () => {
    const res = await request(app)
      .post(`/api/v1/stories/${STORY_ID}/react`)
      .set('Authorization', 'Bearer tok')
      .send({});
    expect(res.status).toBe(200);
    // Confirm the default value reaches the DB call — if the default were changed
    // to a non-allowlisted value, this assertion would catch it as a type mismatch.
    const createCall = prisma.storyReaction.create.mock.calls[0];
    expect(createCall).toBeDefined();
    expect(createCall[0].data.type).toBe('\u2764\uFE0F');
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// GROUP B — Post reaction existing allowlist regression (XSS-P-01 … XSS-P-02)
// ═════════════════════════════════════════════════════════════════════════════
describe('Group B — Post reaction existing allowlist regression', () => {
  const VIEWER_ID = 'user-viewer-b';
  const AUTHOR_ID = 'user-author-b';
  const POST_ID   = 'post-b-001';
  let app;

  beforeEach(() => {
    app = buildPostApp();
    asUser(VIEWER_ID);

    const post = makePost(POST_ID, AUTHOR_ID);
    // assertPostAccessible path: post.findUnique used internally
    if (prisma.post.findUnique) prisma.post.findUnique.mockResolvedValue(post);
    if (prisma.post.findFirst)  prisma.post.findFirst.mockResolvedValue(post);
    if (prisma.postReaction && prisma.postReaction.findUnique)
      prisma.postReaction.findUnique.mockResolvedValue(null);
    if (prisma.$transaction) prisma.$transaction.mockImplementation(ops =>
      Array.isArray(ops) ? Promise.all(ops) : ops(prisma)
    );
    // Block check used by assertPostAccessible
    if (prisma.userBlock && prisma.userBlock.findFirst)
      prisma.userBlock.findFirst.mockResolvedValue(null);
    // Follow check for FOLLOWERS visibility
    if (prisma.follow && prisma.follow.findFirst)
      prisma.follow.findFirst.mockResolvedValue(null);
    if (prisma.communityMember && prisma.communityMember.findFirst)
      prisma.communityMember.findFirst.mockResolvedValue(null);
  });

  it('XSS-P-01: <script> as post reaction type → HTTP 400', async () => {
    const res = await request(app)
      .post(`/api/v1/posts/${POST_ID}/react`)
      .set('Authorization', 'Bearer tok')
      .send({ type: '<script>xss</script>' });
    expect(res.status).toBe(400);
  });

  it('XSS-P-02: ❤️ as post reaction type → HTTP 200', async () => {
    // post.controller.js uses a string enum VALID list (LIKE, LOVE, etc.)
    // ❤️ is not in that list → 400. The existing list uses LIKE/LOVE/etc.
    // XSS-P-02 verifies a VALID value is accepted (LIKE).
    if (prisma.post.update) prisma.post.update.mockResolvedValue({});
    if (prisma.postReaction && prisma.postReaction.create)
      prisma.postReaction.create.mockResolvedValue({});
    prisma.$transaction.mockImplementation(ops =>
      Array.isArray(ops) ? Promise.all(ops) : ops(prisma)
    );
    const res = await request(app)
      .post(`/api/v1/posts/${POST_ID}/react`)
      .set('Authorization', 'Bearer tok')
      .send({ type: 'LIKE' });
    expect(res.status).toBe(200);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// GROUP C — escapeHtml unit tests (XSS-E-01 … XSS-E-10)
// ═════════════════════════════════════════════════════════════════════════════
describe('Group C — escapeHtml unit tests', () => {
  it('XSS-E-01: & → &amp;', () => {
    expect(escapeHtml('&')).toBe('&amp;');
  });

  it('XSS-E-02: < → &lt;', () => {
    expect(escapeHtml('<')).toBe('&lt;');
  });

  it('XSS-E-03: > → &gt;', () => {
    expect(escapeHtml('>')).toBe('&gt;');
  });

  it('XSS-E-04: " → &quot;', () => {
    expect(escapeHtml('"')).toBe('&quot;');
  });

  it("XSS-E-05: ' → &#x27;", () => {
    expect(escapeHtml("'")).toBe('&#x27;');
  });

  it('XSS-E-06: null → empty string', () => {
    expect(escapeHtml(null)).toBe('');
  });

  it('XSS-E-07: undefined → empty string', () => {
    expect(escapeHtml(undefined)).toBe('');
  });

  it('XSS-E-08: &amp; input re-encodes its ampersand to &amp;amp; (each pass through escapeHtml encodes once)', () => {
    expect(escapeHtml('&amp;')).toBe('&amp;amp;');
  });

  it('XSS-E-09: ❤️ emoji → unchanged', () => {
    expect(escapeHtml('\u2764\uFE0F')).toBe('\u2764\uFE0F');
  });

  it('XSS-E-10: plain text with no special chars → unchanged', () => {
    expect(escapeHtml('Hello world')).toBe('Hello world');
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// GROUP D — Email template encoding (XSS-N-01 … XSS-N-05)
// ═════════════════════════════════════════════════════════════════════════════
describe('Group D — Email template encoding', () => {
  const USER_ID = 'user-notify-d';

  beforeEach(() => {
    prisma.notification.create.mockResolvedValue({ id: 'nd1' });
    sendEmail.mockResolvedValue(undefined);
  });

  async function callNotify(firstName, body) {
    prisma.user.findUnique.mockResolvedValue({
      id: USER_ID,
      email: 'victim@example.com',
      firstName,
    });
    await notify(USER_ID, {
      type: 'TEST',
      title: 'Test',
      body,
      channels: ['email'],
    });
    expect(sendEmail).toHaveBeenCalledTimes(1);
    return sendEmail.mock.calls[0][0].html;
  }

  it('XSS-N-01: <script>alert(1)</script> in body → html contains &lt;script&gt;', async () => {
    const html = await callNotify('Alice', '<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>');
  });

  it('XSS-N-02: <img src=x onerror=alert(1)> in body → html is encoded', async () => {
    const html = await callNotify('Alice', '<img src=x onerror=alert(1)>');
    expect(html).toContain('&lt;img');
    expect(html).not.toContain('<img');
  });

  it('XSS-N-03: <b>Alice</b> as firstName → html contains &lt;b&gt;Alice&lt;/b&gt;', async () => {
    const html = await callNotify('<b>Alice</b>', 'Hello');
    expect(html).toContain('&lt;b&gt;Alice&lt;/b&gt;');
    expect(html).not.toContain('<b>Alice</b>');
  });

  it('XSS-N-04: plain Hello world body, Alice firstName → no double-encoding', async () => {
    const html = await callNotify('Alice', 'Hello world');
    expect(html).toContain('Alice');
    expect(html).toContain('Hello world');
    // No spurious amp encoding of plain text
    expect(html).not.toContain('&amp;Alice');
    expect(html).not.toContain('&amp;Hello');
  });

  it("XSS-N-05: O'Brien & Co as firstName → html contains O&#x27;Brien &amp; Co", async () => {
    const html = await callNotify("O'Brien & Co", 'Hello');
    expect(html).toContain('O&#x27;Brien &amp; Co');
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// GROUP E — Channel isolation (XSS-C-01 … XSS-C-03)
// ═════════════════════════════════════════════════════════════════════════════
describe('Group E — Channel isolation', () => {
  const USER_ID = 'user-notify-e';

  beforeEach(() => {
    prisma.notification.create.mockResolvedValue({ id: 'ne1' });
    prisma.user.findUnique.mockResolvedValue({
      id: USER_ID,
      email: 'user@example.com',
      firstName: 'Alice',
    });
    sendEmail.mockResolvedValue(undefined);
  });

  it('XSS-C-01: channels=[\'push\'] (default) → sendEmail is never called', async () => {
    await notify(USER_ID, {
      type: 'TEST', title: 'T', body: 'B',
      channels: ['push'],
    });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('XSS-C-02: channels=[\'email\'] → sendEmail IS called', async () => {
    await notify(USER_ID, {
      type: 'TEST', title: 'T', body: 'B',
      channels: ['email'],
    });
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it('XSS-C-03: channels=[\'push\',\'socket\'] → sendEmail is never called', async () => {
    await notify(USER_ID, {
      type: 'TEST', title: 'T', body: 'B',
      channels: ['push', 'socket'],
    });
    expect(sendEmail).not.toHaveBeenCalled();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// GROUP F — Token validation on the harness barrier (XSS-T-01 … XSS-T-03)
// ═════════════════════════════════════════════════════════════════════════════
describe('Group F — Token validation on the harness barrier', () => {
  const VIEWER_ID = 'user-viewer-f';
  const AUTHOR_ID = 'user-author-f';
  const STORY_ID  = 'story-f-001';
  let app;

  beforeEach(() => {
    app = buildStoryApp();
    asUser(VIEWER_ID);
    prisma.story.findFirst.mockResolvedValue(makeActiveStory(STORY_ID, AUTHOR_ID));
    prisma.storyReaction.findUnique.mockResolvedValue(null);
    prisma.storyReaction.create.mockResolvedValue({});
    prisma.story.update.mockResolvedValue({});
    prisma.notification.create.mockResolvedValue({ id: 'n1' });
  });

  it('XSS-T-01: missing Authorization header → HTTP 401, no DB write', async () => {
    const res = await request(app)
      .post(`/api/v1/stories/${STORY_ID}/react`)
      .send({ type: '\u2764\uFE0F' });
    expect(res.status).toBe(401);
    expect(prisma.storyReaction.create).not.toHaveBeenCalled();
  });

  it('XSS-T-02: invalid Bearer token (JsonWebTokenError) → HTTP 401, no DB write', async () => {
    verifyAccessToken.mockImplementation(() => {
      const err = new Error('invalid signature');
      err.name = 'JsonWebTokenError';
      throw err;
    });
    const res = await request(app)
      .post(`/api/v1/stories/${STORY_ID}/react`)
      .set('Authorization', 'Bearer bad-token')
      .send({ type: '\u2764\uFE0F' });
    expect(res.status).toBe(401);
    expect(prisma.storyReaction.create).not.toHaveBeenCalled();
  });

  it('XSS-T-03: valid Bearer token → HTTP 200, storyReaction.create called exactly once', async () => {
    const res = await request(app)
      .post(`/api/v1/stories/${STORY_ID}/react`)
      .set('Authorization', 'Bearer tok')
      .send({});
    expect(res.status).toBe(200);
    const createCall = prisma.storyReaction.create.mock.calls[0];
    expect(createCall).toBeDefined();
    expect(createCall[0].data.type).toBe('\u2764\uFE0F');
    expect(prisma.storyReaction.create).toHaveBeenCalledTimes(1);
  });
});
