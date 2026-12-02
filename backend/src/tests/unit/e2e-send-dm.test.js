'use strict';

/**
 * Post-audit fix tests — final audit blocker 5 (Detox DM fixture endpoint)
 * ─────────────────────────────────────────────────────────────────────────────
 * POST /api/v1/e2e/send-dm (test-only, x-e2e-token gated) must:
 *   - accept a valid token and deliver the DM (DB write + socket emit),
 *   - reject an invalid or missing token with 401,
 *   - be unavailable (404) when E2E_TEST_API_TOKEN is not configured,
 *   - never mount when NODE_ENV === 'production'.
 *
 * Exercised through the real Express router (supertest).
 */

jest.mock('../../utils/prisma', () => ({
  dmConversation: { findFirst: jest.fn(), update: jest.fn() },
  directMessage:  { create: jest.fn() },
}));

jest.mock('../../utils/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));

const express = require('express');
const request = require('supertest');
const prisma = require('../../utils/prisma');
const e2eRoutes = require('../../routes/e2e.routes');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/e2e', e2eRoutes.router);
  return app;
}

const CONV = {
  id: 'conv-1',
  userAId: 'sender-1',
  userBId: 'recipient-1',
  lastMessageAt: new Date('2026-01-01T00:00:00Z'),
};

const CREATED_MSG = {
  id: 'msg-1',
  conversationId: 'conv-1',
  senderId: 'sender-1',
  receiverId: 'recipient-1',
  body: 'E2E-incoming-1',
  msgType: 'TEXT',
  status: 'SENT',
  createdAt: new Date('2026-01-02T00:00:00Z'),
};

describe('E2E fixture endpoint POST /api/v1/e2e/send-dm', () => {
  let app;
  let mockIo;

  beforeEach(() => {
    jest.clearAllMocks();
    app = buildApp();
    process.env.E2E_TEST_API_TOKEN = 'tok-123';
    process.env.NODE_ENV = 'test';
    // Fake Socket.IO instance on global.io (what getIo() reads)
    mockIo = { to: jest.fn(() => ({ emit: jest.fn() })) };
    global.io = mockIo;
  });

  afterEach(() => {
    delete process.env.E2E_TEST_API_TOKEN;
    delete global.io;
  });

  it('valid token + valid body → message created, conversation updated, socket emit to recipient', async () => {
    prisma.dmConversation.findFirst.mockResolvedValue(CONV);
    prisma.directMessage.create.mockResolvedValue(CREATED_MSG);
    prisma.dmConversation.update.mockResolvedValue({});

    const res = await request(app)
      .post('/api/v1/e2e/send-dm')
      .set('x-e2e-token', 'tok-123')
      .send({ toUserId: 'recipient-1', text: 'E2E-incoming-1' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.conversationId).toBe('conv-1');
    expect(prisma.directMessage.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        conversationId: 'conv-1',
        senderId: 'sender-1',      // the other party → renders as incoming
        receiverId: 'recipient-1',
        body: 'E2E-incoming-1',
        msgType: 'TEXT',
      }),
    }));
    expect(prisma.dmConversation.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'conv-1' },
    }));
    expect(mockIo.to).toHaveBeenCalledWith('user:recipient-1');
    const room = mockIo.to.mock.results[0].value;
    expect(room.emit).toHaveBeenCalledWith('dm:message', expect.objectContaining({
      convId: 'conv-1',
      message: expect.objectContaining({ id: 'msg-1' }),
    }));
  });

  it('invalid token → 401 and no writes', async () => {
    const res = await request(app)
      .post('/api/v1/e2e/send-dm')
      .set('x-e2e-token', 'wrong-token')
      .send({ toUserId: 'recipient-1', text: 'hi' });

    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
    expect(prisma.directMessage.create).not.toHaveBeenCalled();
  });

  it('missing token → 401 and no writes', async () => {
    const res = await request(app)
      .post('/api/v1/e2e/send-dm')
      .send({ toUserId: 'recipient-1', text: 'hi' });

    expect(res.status).toBe(401);
    expect(prisma.directMessage.create).not.toHaveBeenCalled();
  });

  it('missing body fields → 400', async () => {
    const res = await request(app)
      .post('/api/v1/e2e/send-dm')
      .set('x-e2e-token', 'tok-123')
      .send({ toUserId: 'recipient-1' });

    expect(res.status).toBe(400);
  });

  it('no conversation fixture for toUserId → 409, no message created', async () => {
    prisma.dmConversation.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .post('/api/v1/e2e/send-dm')
      .set('x-e2e-token', 'tok-123')
      .send({ toUserId: 'recipient-1', text: 'hi' });

    expect(res.status).toBe(409);
    expect(prisma.directMessage.create).not.toHaveBeenCalled();
  });

  it('is unavailable (404) when E2E_TEST_API_TOKEN is unset', async () => {
    delete process.env.E2E_TEST_API_TOKEN;

    const res = await request(app)
      .post('/api/v1/e2e/send-dm')
      .set('x-e2e-token', 'anything')
      .send({ toUserId: 'recipient-1', text: 'hi' });

    expect(res.status).toBe(404);
    expect(prisma.directMessage.create).not.toHaveBeenCalled();
  });

  it('never mounts when NODE_ENV is production, even with a token set', () => {
    process.env.E2E_TEST_API_TOKEN = 'tok-123';
    process.env.NODE_ENV = 'production';
    try {
      expect(e2eRoutes.shouldMountE2eRoutes()).toBe(false);
    } finally {
      delete process.env.NODE_ENV;
      delete process.env.E2E_TEST_API_TOKEN;
    }
  });

  it('mounts when NODE_ENV is test', () => {
    process.env.E2E_TEST_API_TOKEN = 'tok-123';
    process.env.NODE_ENV = 'test';
    try {
      expect(e2eRoutes.shouldMountE2eRoutes()).toBe(true);
    } finally {
      delete process.env.NODE_ENV;
      delete process.env.E2E_TEST_API_TOKEN;
    }
  });

  it('mounts when only E2E_TEST_API_TOKEN is set (non-production env)', () => {
    process.env.E2E_TEST_API_TOKEN = 'tok-123';
    process.env.NODE_ENV = 'development';
    try {
      expect(e2eRoutes.shouldMountE2eRoutes()).toBe(true);
    } finally {
      delete process.env.NODE_ENV;
      delete process.env.E2E_TEST_API_TOKEN;
    }
  });
});
