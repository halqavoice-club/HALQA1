/**
 * PHASE 6 — REG-Q-01..03 — Voice FIFO speaker-queue regression tests
 *
 * Scope §1.1 entry 12 / report §5.4. Guards the queue raise/cancel/approve
 * controller contract around the newly wired queueRateLimiter: DB-first
 * atomicity on raise/cancel, and the HOST/MODERATOR authorization gates on
 * approve. Fully mocked — no DB, no Redis, no network.
 */

'use strict';

// Shared ordering log proving the DB write precedes the Redis queue write.
const order = [];

jest.mock('../../utils/prisma', () => ({
  $transaction: jest.fn(),
  $queryRaw: jest.fn(),
  $executeRaw: jest.fn(),
  user: { findUnique: jest.fn(), findFirst: jest.fn() },
  voiceRoom: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  voiceParticipant: {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    update: jest.fn().mockImplementation(async () => { order.push('dbUpdate'); return {}; }),
    updateMany: jest.fn(),
    findMany: jest.fn(),
  },
  voiceMessage: { create: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn() },
  voiceRoomMember: { findUnique: jest.fn(), upsert: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
}));
jest.mock('../../utils/voiceQueue', () => ({
  enqueue: jest.fn().mockImplementation(async () => { order.push('redisEnqueue'); return 3; }),
  dequeue: jest.fn().mockImplementation(async () => { order.push('redisDequeue'); }),
  getQueue: jest.fn().mockResolvedValue([]),
  getPosition: jest.fn().mockResolvedValue(2),
  peekNext: jest.fn().mockResolvedValue(null),
  isInQueue: jest.fn().mockResolvedValue(false),
  requeue: jest.fn().mockResolvedValue(undefined),
  clearQueue: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../utils/redis', () => ({
  getRedis: jest.fn(() => ({ eval: jest.fn() })),
  isRedisReady: jest.fn(() => false),
  setCache: jest.fn(),
  getCache: jest.fn(),
  deleteCache: jest.fn().mockResolvedValue(undefined),
  deleteCachePattern: jest.fn(),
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
jest.mock('../../utils/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));
jest.mock('../../sockets', () => ({ getIo: () => null }));
jest.mock('../../services/notification.service', () => ({ notify: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../utils/voiceRoomCache', () => ({
  getNextStageVersion: jest.fn().mockResolvedValue('1'),
  getCurrentStageVersion: jest.fn().mockResolvedValue('0'),
}));

const prisma = require('../../utils/prisma');
const queue = require('../../utils/voiceQueue');
const queueController = require('../../controllers/voice-queue.controller');

function reqRes(userId = 'user-1') {
  const req = {
    params: { id: 'room-1' },
    user: { id: userId, firstName: 'A', lastName: 'B', role: 'MEMBER' },
  };
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  const next = jest.fn();
  return { req, res, next };
}

describe('PHASE 6 — REG-Q: voice queue controller regression', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    order.length = 0;
  });

  test('REG-Q-01 — raise-hand gates and happy path with DB-first ordering', async () => {
    // micLocked room blocks queue entry.
    prisma.voiceRoom.findUnique.mockResolvedValue({
      status: 'LIVE', deletedAt: null, archivedAt: null, micLocked: true, maxSpeakers: 12,
    });
    let r = reqRes('user-1');
    await queueController.raiseHand(r.req, r.res, r.next);
    expect(r.res.statusCode).toBe(403);
    expect(r.res.body.message).toMatch(/mic is locked/i);

    // Happy path: AUDIENCE participant, DB write BEFORE Redis enqueue.
    order.length = 0;
    prisma.voiceRoom.findUnique.mockResolvedValue({
      status: 'LIVE', deletedAt: null, archivedAt: null, micLocked: false, maxSpeakers: 12,
    });
    prisma.voiceParticipant.findUnique.mockResolvedValue({
      id: 'p1', roomId: 'room-1', userId: 'user-1', role: 'AUDIENCE',
      isActive: true, handRaised: false,
    });
    r = reqRes('user-1');
    await queueController.raiseHand(r.req, r.res, r.next);
    expect(r.res.statusCode).toBe(200);
    expect(r.res.body.data.raised).toBe(true);
    expect(order).toEqual(['dbUpdate', 'redisEnqueue']);
    expect(prisma.voiceParticipant.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'p1' },
        data: expect.objectContaining({ handRaised: true }),
      })
    );
    expect(queue.enqueue).toHaveBeenCalledWith('room-1', expect.objectContaining({ id: 'user-1' }));
    expect(r.next).not.toHaveBeenCalled();
  });

  test('REG-Q-02 — cancel-hand lowers the hand and dequeues from Redis after the DB commit', async () => {
    prisma.voiceRoom.findUnique.mockResolvedValue({ status: 'LIVE', deletedAt: null });
    prisma.voiceParticipant.findUnique.mockResolvedValue({
      id: 'p2', roomId: 'room-1', userId: 'user-1', role: 'AUDIENCE', isActive: true, handRaised: true,
    });
    const r = reqRes('user-1');
    await queueController.cancelHand(r.req, r.res, r.next);
    expect(r.res.statusCode).toBe(200);
    expect(r.res.body.data.raised).toBe(false);
    expect(prisma.voiceParticipant.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'p2' },
        data: expect.objectContaining({ handRaised: false, handRaisedAt: null }),
      })
    );
    expect(queue.dequeue).toHaveBeenCalledWith('room-1', 'user-1');
    expect(order).toEqual(['dbUpdate', 'redisDequeue']);
  });

  test('REG-Q-03 — approve-next authorization gates: non-moderator 403, locked stage 403, missing room 404', async () => {
    // Caller is AUDIENCE — not HOST/MODERATOR.
    prisma.voiceParticipant.findUnique.mockResolvedValue({ role: 'AUDIENCE', isActive: true });
    let r = reqRes('user-9');
    await queueController.approveNext(r.req, r.res, r.next);
    expect(r.res.statusCode).toBe(403);
    expect(r.res.body.message).toMatch(/host or moderator/i);

    // Caller is HOST but the stage is mic-locked.
    prisma.voiceParticipant.findUnique.mockResolvedValue({ role: 'HOST', isActive: true });
    prisma.voiceRoom.findUnique.mockResolvedValue({ status: 'LIVE', deletedAt: null, micLocked: true });
    r = reqRes('host-1');
    await queueController.approveNext(r.req, r.res, r.next);
    expect(r.res.statusCode).toBe(403);
    expect(r.res.body.message).toMatch(/mic is locked/i);

    // Room vanished between authorization and the room read.
    prisma.voiceRoom.findUnique.mockResolvedValue(null);
    r = reqRes('host-1');
    await queueController.approveNext(r.req, r.res, r.next);
    expect(r.res.statusCode).toBe(404);
  });
});
