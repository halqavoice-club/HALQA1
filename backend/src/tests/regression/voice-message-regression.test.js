/**
 * PHASE 6 — REG-C-01..05 — Voice message send-path regression tests
 *
 * Scope §1.1 entry 11 / report §5.4. Guards the sendMessage contract that the
 * Phase 6 XSS remediation must not regress: room lifecycle gates, participant
 * gate, persistence via prisma.voiceMessage.create, and the voice:message
 * socket broadcast. Fully mocked — no DB, no Redis, no network.
 */

'use strict';

// Mutable socket harness so REG-C-05 can install a capturing io instance.
const emitted = [];
const ioRef = { io: null };

jest.mock('../../utils/prisma', () => ({
  $transaction: jest.fn(),
  $queryRaw: jest.fn(),
  $executeRaw: jest.fn(),
  user: { findUnique: jest.fn(), findFirst: jest.fn() },
  voiceRoom: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  voiceParticipant: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn(), findMany: jest.fn() },
  voiceMessage: { create: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn() },
  voiceRoomMember: { findUnique: jest.fn(), upsert: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
}));
jest.mock('../../utils/response', () => ({
  successResponse: (res, data, message, status = 200) => {
    res.statusCode = status;
    res.body = { success: true, data, message };
    return res;
  },
  errorResponse: (res, message, status = 400) => {
    res.statusCode = status;
    res.body = { success: false, message };
    return res;
  },
  paginatedResponse: jest.fn(),
  getPagination: jest.fn(),
  buildPaginationMeta: jest.fn(),
}));
jest.mock('../../utils/redis', () => ({
  getRedis: jest.fn(() => ({ eval: jest.fn() })),
  isRedisReady: jest.fn(() => false),
  setCache: jest.fn(),
  getCache: jest.fn(),
  deleteCache: jest.fn().mockResolvedValue(undefined),
  deleteCachePattern: jest.fn(),
}));
jest.mock('../../utils/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));
jest.mock('../../sockets', () => ({ getIo: () => ioRef.io }));

const prisma = require('../../utils/prisma');
const voice = require('../../controllers/voice.controller');

function reqRes(body) {
  const req = {
    params: { id: 'room-1' },
    user: { id: 'user-1', firstName: 'A', lastName: 'B' },
    body: { body },
  };
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  const next = jest.fn();
  return { req, res, next };
}

function primeRoomAndParticipant() {
  prisma.voiceRoom.findUnique.mockResolvedValue({
    status: 'LIVE', deletedAt: null, commentsEnabled: true, slowMode: false, messageType: 'all',
  });
  prisma.voiceParticipant.findUnique.mockResolvedValue({
    id: 'p1', roomId: 'room-1', userId: 'user-1', role: 'SPEAKER', isActive: true,
  });
  prisma.voiceMessage.create.mockImplementation(async ({ data }) => ({
    id: 'm1', roomId: data.roomId, userId: data.userId, body: data.body,
  }));
}

describe('PHASE 6 — REG-C: voice message send-path regression', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    emitted.length = 0;
    ioRef.io = null;
    primeRoomAndParticipant();
  });

  test('REG-C-01 — missing or deleted room returns 404 and persists nothing', async () => {
    prisma.voiceRoom.findUnique.mockResolvedValue(null);
    let r = reqRes('hello');
    await voice.sendMessage(r.req, r.res, r.next);
    expect(r.res.statusCode).toBe(404);
    prisma.voiceRoom.findUnique.mockResolvedValue({ status: 'LIVE', deletedAt: new Date(), commentsEnabled: true });
    r = reqRes('hello');
    await voice.sendMessage(r.req, r.res, r.next);
    expect(r.res.statusCode).toBe(404);
    expect(prisma.voiceMessage.create).not.toHaveBeenCalled();
    expect(r.next).not.toHaveBeenCalled();
  });

  test('REG-C-02 — ENDED room returns 400 and chat-disabled room returns 403', async () => {
    prisma.voiceRoom.findUnique.mockResolvedValue({ status: 'ENDED', deletedAt: null, commentsEnabled: true });
    let r = reqRes('hello');
    await voice.sendMessage(r.req, r.res, r.next);
    expect(r.res.statusCode).toBe(400);
    prisma.voiceRoom.findUnique.mockResolvedValue({ status: 'LIVE', deletedAt: null, commentsEnabled: false });
    r = reqRes('hello');
    await voice.sendMessage(r.req, r.res, r.next);
    expect(r.res.statusCode).toBe(403);
    expect(prisma.voiceMessage.create).not.toHaveBeenCalled();
  });

  test('REG-C-03 — non-participant and inactive participant both return 403', async () => {
    prisma.voiceParticipant.findUnique.mockResolvedValue(null);
    let r = reqRes('hello');
    await voice.sendMessage(r.req, r.res, r.next);
    expect(r.res.statusCode).toBe(403);
    prisma.voiceParticipant.findUnique.mockResolvedValue({ id: 'p1', isActive: false, role: 'SPEAKER' });
    r = reqRes('hello');
    await voice.sendMessage(r.req, r.res, r.next);
    expect(r.res.statusCode).toBe(403);
    expect(prisma.voiceMessage.create).not.toHaveBeenCalled();
  });

  test('REG-C-04 — happy path persists the sanitized trimmed body via prisma.voiceMessage.create', async () => {
    const r = reqRes('  plain text message  ');
    await voice.sendMessage(r.req, r.res, r.next);
    expect(r.res.statusCode).toBe(201);
    expect(r.res.body.message).toMatch(/Message sent/i);
    expect(prisma.voiceMessage.create).toHaveBeenCalledTimes(1);
    const call = prisma.voiceMessage.create.mock.calls[0][0];
    expect(call.data.roomId).toBe('room-1');
    expect(call.data.userId).toBe('user-1');
    expect(call.data.body).toBe('plain text message');
    expect(call.include.user.select.id).toBe(true);
  });

  test('REG-C-05 — the persisted message is broadcast to the room as voice:message', async () => {
    const toMock = jest.fn(() => ({ emit: (event, payload) => emitted.push({ event, payload }) }));
    ioRef.io = { to: toMock };
    const r = reqRes('broadcast me');
    await voice.sendMessage(r.req, r.res, r.next);
    expect(r.res.statusCode).toBe(201);
    expect(toMock).toHaveBeenCalledWith('voice:room-1');
    expect(emitted).toHaveLength(1);
    expect(emitted[0].event).toBe('voice:message');
    expect(emitted[0].payload.roomId).toBe('room-1');
    expect(emitted[0].payload.message.body).toBe('broadcast me');
  });
});
