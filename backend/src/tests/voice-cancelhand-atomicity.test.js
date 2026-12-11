'use strict';
/**
 * Voice Queue — cancelHand Atomicity Tests
 * ─────────────────────────────────────────────────────────────────────────────
 * Verifies DB-first ordering for cancelHand to prevent ghost Redis entries and
 * ensure consistent state on partial failure.
 *
 * Seven tests (groups):
 *   1. Happy path — DB update before Redis dequeue, correct response shape.
 *   2. DB write fails — Redis dequeue never called, error propagated.
 *   3. DB succeeds, Redis dequeue throws — non-fatal; warn logged, 200 returned.
 *   4. Already cancelled (idempotent) — no error, HTTP 200, no crash.
 *   5. Concurrent cancellation — no crash, final state handRaised=false.
 *   6. Redis unavailable (isRedisReady returns false) — DB updated, HTTP 200.
 *   7. broadcastQueue fires after Redis dequeue failure.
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
const { cancelHand } = require('../controllers/voice-queue.controller');

// ─── Shared fixtures ──────────────────────────────────────────────────────────

const ROOM_ID = 'room-cancelhand-atomicity-test';
const USER_ID = 'user-cancelhand-atomicity-test';

/** Minimal live room record. */
const liveRoom = {
  id:        ROOM_ID,
  status:    'LIVE',
  deletedAt: null,
};

/** Audience participant with handRaised = true (in queue). */
const audienceParticipant = {
  id:           'participant-cancel-1',
  roomId:       ROOM_ID,
  userId:       USER_ID,
  role:         'AUDIENCE',
  isActive:     true,
  isMuted:      true,
  handRaised:   true,
  handRaisedAt: new Date('2025-01-29T10:00:00Z'),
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

  // Participant is active AUDIENCE with handRaised:true (in queue) unless overridden
  prisma.voiceParticipant.findUnique.mockResolvedValue(audienceParticipant);

  // DB update succeeds by default — returns handRaised:false
  prisma.voiceParticipant.update.mockResolvedValue({
    ...audienceParticipant,
    handRaised: false,
    handRaisedAt: null,
  });

  // dequeue succeeds silently by default
  queue.dequeue.mockResolvedValue(undefined);

  // getQueue returns empty list (used by broadcastQueue)
  queue.getQueue.mockResolvedValue([]);
});

// ─── Test 1: Happy path ───────────────────────────────────────────────────────

describe('Test 1 — cancelHand happy path', () => {
  test('prisma.voiceParticipant.update is called BEFORE queue.dequeue', async () => {
    const callOrder = [];

    prisma.voiceParticipant.update.mockImplementation(async () => {
      callOrder.push('db_update');
      return { ...audienceParticipant, handRaised: false };
    });
    queue.dequeue.mockImplementation(async () => {
      callOrder.push('queue_dequeue');
    });

    await cancelHand(makeReq(), makeRes(), makeNext());

    expect(callOrder.indexOf('db_update')).toBeLessThan(
      callOrder.indexOf('queue_dequeue')
    );
  });

  test('DB update called with handRaised:false and response is HTTP 200', async () => {
    const res  = makeRes();
    const next = makeNext();

    await cancelHand(makeReq(), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(prisma.voiceParticipant.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ handRaised: false }),
      })
    );
    expect(res.statusCode).toBe(200);
  });

  test('queue.dequeue called once with correct roomId and userId', async () => {
    await cancelHand(makeReq(), makeRes(), makeNext());

    expect(queue.dequeue).toHaveBeenCalledTimes(1);
    expect(queue.dequeue).toHaveBeenCalledWith(ROOM_ID, USER_ID);
  });
});

// ─── Test 2: DB write fails ───────────────────────────────────────────────────

describe('Test 2 — DB write fails → no Redis side-effect', () => {
  test('queue.dequeue is NOT called when prisma.voiceParticipant.update throws', async () => {
    prisma.voiceParticipant.update.mockRejectedValue(new Error('DB connection lost'));

    await cancelHand(makeReq(), makeRes(), makeNext());

    expect(queue.dequeue).not.toHaveBeenCalled();
  });

  test('error is propagated to next() when DB update throws', async () => {
    prisma.voiceParticipant.update.mockRejectedValue(new Error('DB connection lost'));

    const next = makeNext();
    await cancelHand(makeReq(), makeRes(), next);

    expect(next).toHaveBeenCalledWith(expect.any(Error));
  });

  test('handRaised is not changed (DB update never committed)', async () => {
    prisma.voiceParticipant.update.mockRejectedValue(new Error('DB connection lost'));

    const next = makeNext();
    await cancelHand(makeReq(), makeRes(), next);

    // DB update was attempted but threw; the mock never returned handRaised:false
    // The key assertion is that next() received the error and queue.dequeue was not called
    expect(next).toHaveBeenCalledWith(expect.any(Error));
    expect(queue.dequeue).not.toHaveBeenCalled();
  });
});

// ─── Test 3: DB succeeds, Redis dequeue throws → non-fatal ───────────────────

describe('Test 3 — DB succeeds, Redis dequeue throws → non-fatal', () => {
  test('response is still HTTP 200 when queue.dequeue throws', async () => {
    queue.dequeue.mockRejectedValue(new Error('Redis ECONNREFUSED'));

    const res = makeRes();
    await cancelHand(makeReq(), res, makeNext());

    expect(res.statusCode).toBe(200);
  });

  test('logger.warn called with canonical message when queue.dequeue throws', async () => {
    queue.dequeue.mockRejectedValue(new Error('Redis ECONNREFUSED'));

    await cancelHand(makeReq(), makeRes(), makeNext());

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('[cancelHand] Redis dequeue failed after DB commit — queue self-heals via DB fallback')
    );
  });

  test('DB update still committed (handRaised:false) when Redis dequeue throws', async () => {
    queue.dequeue.mockRejectedValue(new Error('Redis ECONNREFUSED'));

    await cancelHand(makeReq(), makeRes(), makeNext());

    expect(prisma.voiceParticipant.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ handRaised: false }),
      })
    );
  });

  test('next() NOT called with error when only Redis fails', async () => {
    queue.dequeue.mockRejectedValue(new Error('Redis ECONNREFUSED'));

    const next = makeNext();
    await cancelHand(makeReq(), makeRes(), next);

    expect(next).not.toHaveBeenCalled();
  });
});

// ─── Test 4: Already cancelled (idempotent) ───────────────────────────────────

describe('Test 4 — cancelHand idempotent: already not in queue', () => {
  test('no error returned, HTTP 200 when handRaised is already false', async () => {
    prisma.voiceParticipant.findUnique.mockResolvedValue({
      ...audienceParticipant,
      handRaised: false,
      handRaisedAt: null,
    });

    const res  = makeRes();
    const next = makeNext();
    await cancelHand(makeReq(), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
  });

  test('no crash on idempotent cancel', async () => {
    prisma.voiceParticipant.findUnique.mockResolvedValue({
      ...audienceParticipant,
      handRaised: false,
      handRaisedAt: null,
    });

    await expect(cancelHand(makeReq(), makeRes(), makeNext())).resolves.not.toThrow();
  });

  test('DB update still called with handRaised:false on idempotent cancel (no-op at SQL level)', async () => {
    prisma.voiceParticipant.findUnique.mockResolvedValue({
      ...audienceParticipant,
      handRaised: false,
      handRaisedAt: null,
    });

    await cancelHand(makeReq(), makeRes(), makeNext());

    // cancelHand does not early-return for already-cancelled; it performs the
    // idempotent DB update (sets false → false, no-op at SQL level)
    expect(prisma.voiceParticipant.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ handRaised: false }),
      })
    );
  });
});

// ─── Test 5: Concurrent cancellation ─────────────────────────────────────────

describe('Test 5 — Concurrent cancelHand: no crash', () => {
  test('two simultaneous cancelHand calls do not crash and both return 200', async () => {
    const res1  = makeRes();
    const res2  = makeRes();
    const next1 = makeNext();
    const next2 = makeNext();

    await Promise.all([
      cancelHand(makeReq(), res1, next1),
      cancelHand(makeReq(), res2, next2),
    ]);

    expect(next1).not.toHaveBeenCalled();
    expect(next2).not.toHaveBeenCalled();
    expect(res1.statusCode).toBe(200);
    expect(res2.statusCode).toBe(200);
  });

  test('DB update mock called with handRaised:false on both concurrent calls', async () => {
    await Promise.all([
      cancelHand(makeReq(), makeRes(), makeNext()),
      cancelHand(makeReq(), makeRes(), makeNext()),
    ]);

    // Both calls attempt the update; second is a no-op at DB level.
    // Mock records both calls; both use handRaised: false.
    const calls = prisma.voiceParticipant.update.mock.calls;
    expect(calls.length).toBe(2);
    calls.forEach(([arg]) => {
      expect(arg.data).toMatchObject({ handRaised: false });
    });
  });
});

// ─── Test 6: Redis unavailable (isRedisReady returns false) ──────────────────

describe('Test 6 — cancelHand: Redis unavailable', () => {
  test('DB still updated, HTTP 200 when isRedisReady returns false', async () => {
    const { isRedisReady } = require('../utils/redis');
    isRedisReady.mockReturnValue(false);

    const res = makeRes();
    await cancelHand(makeReq(), res, makeNext());

    expect(prisma.voiceParticipant.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ handRaised: false }),
      })
    );
    expect(res.statusCode).toBe(200);
  });

  test('no error thrown when isRedisReady returns false', async () => {
    const { isRedisReady } = require('../utils/redis');
    isRedisReady.mockReturnValue(false);

    const next = makeNext();
    const res  = makeRes();
    await cancelHand(makeReq(), res, next);

    // next was not called with an error — same instance passed to cancelHand
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
  });
});

// ─── Test 7: broadcastQueue fires after Redis dequeue failure ─────────────────

describe('Test 7 — broadcastQueue fires even when Redis dequeue fails', () => {
  test('io.emit voice:queue_updated is called after Redis dequeue failure when io is available', async () => {
    const mockEmit = jest.fn();
    const mockTo   = jest.fn().mockReturnValue({ emit: mockEmit });
    const mockIo   = { to: mockTo };
    const { getIo } = require('../sockets');
    getIo.mockReturnValue(mockIo);

    queue.dequeue.mockRejectedValue(new Error('Redis ECONNREFUSED'));
    queue.getQueue.mockResolvedValue([]);

    await cancelHand(makeReq(), makeRes(), makeNext());

    expect(mockTo).toHaveBeenCalledWith(`voice:${ROOM_ID}`);
    expect(mockEmit).toHaveBeenCalledWith(
      'voice:queue_updated',
      expect.objectContaining({ roomId: ROOM_ID })
    );
  });
});
