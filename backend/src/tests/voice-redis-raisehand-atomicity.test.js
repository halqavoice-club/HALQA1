'use strict';
/**
 * Voice Queue — raiseHand / cancelHand Atomicity Tests
 * ─────────────────────────────────────────────────────────────────────────────
 * Verifies DB-first ordering for raiseHand and cancelHand to prevent ghost
 * Redis entries and ensure consistent state on partial failure.
 *
 * Five tests (groups):
 *   1. Happy path — DB update then Redis enqueue, correct response shape.
 *   2. DB write fails — Redis enqueue never called (no ghost entry).
 *   3. DB write succeeds, Redis fails — non-fatal; warn logged, 200 returned.
 *   4. cancelHand happy path order — DB update(handRaised:false) before dequeue.
 *   5. Idempotent raiseHand — already-raised participant returns early, no double write.
 *
 * NOTE: Test 4 documents the REQUIRED ordering (DB-first). The current
 * cancelHand implementation calls queue.dequeue before prisma.voiceParticipant.update,
 * so this test will fail until cancelHand is updated to match raiseHand's DB-first pattern.
 */

jest.mock('../utils/prisma', () => ({
  voiceRoom:        { findUnique: jest.fn() },
  voiceParticipant: { findUnique: jest.fn(), update: jest.fn() },
}));

jest.mock('../utils/voiceQueue', () => ({
  enqueue:     jest.fn(),
  dequeue:     jest.fn(),
  getQueue:    jest.fn(),
  getPosition: jest.fn(),
  isInQueue:   jest.fn(),
  requeue:     jest.fn(),
  peekNext:    jest.fn(),
}));

jest.mock('../utils/redis', () => ({
  isRedisReady: jest.fn().mockReturnValue(true),
  deleteCache:  jest.fn().mockResolvedValue(undefined),
  getRedis:     jest.fn(),
}));

jest.mock('../sockets', () => ({ getIo: jest.fn().mockReturnValue(null) }));

jest.mock('../utils/voiceRoomCache', () => ({ getNextStageVersion: jest.fn() }));

jest.mock('../services/notification.service', () => ({ notify: jest.fn() }));

jest.mock('../utils/logger', () => ({
  info:  jest.fn(),
  warn:  jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

jest.mock('../utils/response', () => ({
  successResponse: (res, data, _msg, status = 200) => {
    res.statusCode = status;
    res.body = { success: true, data };
    return res;
  },
  errorResponse: (res, message, status = 400) => {
    res.statusCode = status;
    res.body = { success: false, message };
    return res;
  },
}));

const prisma  = require('../utils/prisma');
const queue   = require('../utils/voiceQueue');
const logger  = require('../utils/logger');

// Import after all mocks are in place
const { raiseHand, cancelHand } = require('../controllers/voice-queue.controller');

// ─── Shared fixtures ──────────────────────────────────────────────────────────

const ROOM_ID = 'room-atomicity-test';
const USER_ID = 'user-atomicity-test';

/** Minimal live room record. */
const liveRoom = {
  id:         ROOM_ID,
  status:     'LIVE',
  deletedAt:  null,
  archivedAt: null,
  micLocked:  false,
};

/** Audience participant with handRaised = false. */
const audienceParticipant = {
  id:           'participant-1',
  roomId:       ROOM_ID,
  userId:       USER_ID,
  role:         'AUDIENCE',
  isActive:     true,
  isMuted:      true,
  handRaised:   false,
  handRaisedAt: null,
};

function makeReq() {
  return {
    params: { id: ROOM_ID },
    user:   { id: USER_ID, firstName: 'Test', lastName: 'User', avatarUrl: null },
  };
}

function makeRes() {
  return { statusCode: null, body: null };
}

function makeNext() {
  return jest.fn();
}

// ─── Reset between tests ──────────────────────────────────────────────────────

beforeEach(() => {
  jest.clearAllMocks();

  // Room is always found and live unless overridden per-test
  prisma.voiceRoom.findUnique.mockResolvedValue(liveRoom);

  // Participant is active AUDIENCE with handRaised:false unless overridden
  prisma.voiceParticipant.findUnique.mockResolvedValue(audienceParticipant);

  // DB update succeeds by default
  prisma.voiceParticipant.update.mockResolvedValue({
    ...audienceParticipant,
    handRaised: true,
  });

  // enqueue returns position 2 by default
  queue.enqueue.mockResolvedValue(2);

  // dequeue succeeds silently by default
  queue.dequeue.mockResolvedValue(undefined);

  // getQueue returns empty list (used by broadcastQueue)
  queue.getQueue.mockResolvedValue([]);
});

// ─── Test 1: Happy path ───────────────────────────────────────────────────────

describe('Test 1 — raiseHand happy path', () => {
  test('DB update is called with handRaised:true and queue.enqueue is called', async () => {
    const req  = makeReq();
    const res  = makeRes();
    const next = makeNext();

    await raiseHand(req, res, next);

    expect(next).not.toHaveBeenCalled();

    expect(prisma.voiceParticipant.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ handRaised: true }),
      })
    );

    expect(queue.enqueue).toHaveBeenCalledWith(
      ROOM_ID,
      expect.objectContaining({ id: USER_ID })
    );
  });

  test('response is HTTP 200 with { raised: true, position: 2 }', async () => {
    const req  = makeReq();
    const res  = makeRes();
    const next = makeNext();

    await raiseHand(req, res, next);

    expect(res.statusCode).toBe(200);
    expect(res.body.data).toMatchObject({ raised: true, position: 2 });
  });

  test('DB update mock is called BEFORE queue.enqueue mock', async () => {
    const callOrder = [];

    prisma.voiceParticipant.update.mockImplementation(async () => {
      callOrder.push('db_update');
      return { ...audienceParticipant, handRaised: true };
    });
    queue.enqueue.mockImplementation(async () => {
      callOrder.push('queue_enqueue');
      return 2;
    });

    const req  = makeReq();
    const res  = makeRes();
    const next = makeNext();

    await raiseHand(req, res, next);

    expect(callOrder).toEqual(['db_update', 'queue_enqueue']);
  });
});

// ─── Test 2: DB write fails ───────────────────────────────────────────────────

describe('Test 2 — DB write fails → no ghost Redis entry', () => {
  test('queue.enqueue is NOT called when prisma.voiceParticipant.update throws', async () => {
    prisma.voiceParticipant.update.mockRejectedValue(new Error('DB connection lost'));

    const req  = makeReq();
    const res  = makeRes();
    const next = makeNext();

    await raiseHand(req, res, next);

    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  test('error is propagated to next() when DB update throws', async () => {
    prisma.voiceParticipant.update.mockRejectedValue(new Error('DB connection lost'));

    const req  = makeReq();
    const res  = makeRes();
    const next = makeNext();

    await raiseHand(req, res, next);

    expect(next).toHaveBeenCalledWith(expect.any(Error));
  });
});

// ─── Test 3: DB succeeds, Redis fails ────────────────────────────────────────

describe('Test 3 — DB write succeeds, Redis write fails → non-fatal', () => {
  test('response is still HTTP 200 when queue.enqueue throws', async () => {
    queue.enqueue.mockRejectedValue(new Error('Redis ECONNREFUSED'));

    const req  = makeReq();
    const res  = makeRes();
    const next = makeNext();

    await raiseHand(req, res, next);

    expect(res.statusCode).toBe(200);
    expect(next).not.toHaveBeenCalled();
  });

  test('logger.warn is called with "Redis write failed after DB commit" when enqueue throws', async () => {
    queue.enqueue.mockRejectedValue(new Error('Redis ECONNREFUSED'));

    const req  = makeReq();
    const res  = makeRes();
    const next = makeNext();

    await raiseHand(req, res, next);

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Redis write failed after DB commit')
    );
  });

  test('no error is returned to the user when only Redis fails', async () => {
    queue.enqueue.mockRejectedValue(new Error('Redis ECONNREFUSED'));

    const req  = makeReq();
    const res  = makeRes();
    const next = makeNext();

    await raiseHand(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.body.success).toBe(true);
  });
});

// ─── Test 4: cancelHand ordering ─────────────────────────────────────────────

describe('Test 4 — cancelHand happy path: DB update before dequeue', () => {
  /**
   * This test documents the REQUIRED DB-first ordering for cancelHand.
   * Currently cancelHand calls queue.dequeue before prisma.voiceParticipant.update,
   * which is the reverse of the correct order. This test will fail until
   * cancelHand is updated to match the DB-first pattern applied to raiseHand.
   */
  test('prisma.voiceParticipant.update(handRaised:false) is called BEFORE queue.dequeue', async () => {
    const callOrder = [];

    prisma.voiceParticipant.update.mockImplementation(async () => {
      callOrder.push('db_update');
      return { ...audienceParticipant, handRaised: false };
    });
    queue.dequeue.mockImplementation(async () => {
      callOrder.push('queue_dequeue');
      return undefined;
    });

    const req  = makeReq();
    const res  = makeRes();
    const next = makeNext();

    await cancelHand(req, res, next);

    expect(callOrder.indexOf('db_update')).toBeLessThan(
      callOrder.indexOf('queue_dequeue')
    );
  });

  test('DB update is called with handRaised:false and response is HTTP 200', async () => {
    const req  = makeReq();
    const res  = makeRes();
    const next = makeNext();

    await cancelHand(req, res, next);

    expect(prisma.voiceParticipant.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ handRaised: false }),
      })
    );
    expect(res.statusCode).toBe(200);
  });
});

// ─── Test 5: Idempotent raiseHand ─────────────────────────────────────────────

describe('Test 5 — idempotent raiseHand (already raised)', () => {
  test('returns early without calling update or enqueue when handRaised is already true', async () => {
    prisma.voiceParticipant.findUnique.mockResolvedValue({
      ...audienceParticipant,
      handRaised: true,
    });

    const req  = makeReq();
    const res  = makeRes();
    const next = makeNext();

    await raiseHand(req, res, next);

    expect(prisma.voiceParticipant.update).not.toHaveBeenCalled();
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  test('returns HTTP 200 for an already-raised participant (idempotent acknowledgement)', async () => {
    prisma.voiceParticipant.findUnique.mockResolvedValue({
      ...audienceParticipant,
      handRaised: true,
    });

    const req  = makeReq();
    const res  = makeRes();
    const next = makeNext();

    await raiseHand(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(res.body.data).toMatchObject({ raised: true });
  });
});
