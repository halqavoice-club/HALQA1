'use strict';
/**
 * Voice Mic-Pass Expiry — Unit Tests
 * ─────────────────────────────────────────────────────────────────────────────
 * Tests for the BullMQ expiry job lifecycle on mic-pass offers:
 *
 *   1. passMic enqueues a BullMQ job with correct delay, jobId, and payload.
 *   2. acceptMicOffer cancels (removes) the BullMQ job on acceptance.
 *   3. declineMicOffer cancels the BullMQ job on rejection.
 *   4. Worker — offer gone from Redis: emits voice:mic_offer_expired to both
 *      sender and receiver (and the voice room channel).
 *   5. Worker — offer still in Redis: does NOT emit voice:mic_offer_expired.
 *   6. Worker — job removal error (job not found): gracefully ignored.
 * ─────────────────────────────────────────────────────────────────────────────
 */

// ─── Mock setup ───────────────────────────────────────────────────────────────

jest.mock('../utils/prisma', () => ({
  voiceParticipant: { findUnique: jest.fn(), count: jest.fn() },
  voiceRoom:        { findUnique: jest.fn() },
  $queryRaw:        jest.fn(),
}));

jest.mock('../utils/redis', () => ({
  setCache:     jest.fn().mockResolvedValue(undefined),
  getCache:     jest.fn(),
  deleteCache:  jest.fn().mockResolvedValue(undefined),
  getRedis:     jest.fn(),
  isRedisReady: jest.fn().mockReturnValue(true),
}));

jest.mock('../sockets', () => ({ getIo: jest.fn() }));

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

jest.mock('../middleware/voiceRole.middleware', () => ({
  VOICE_ROLES:   { HOST: 'HOST', MODERATOR: 'MODERATOR', SPEAKER: 'SPEAKER', AUDIENCE: 'AUDIENCE' },
  SPEAKER_ROLES: ['HOST', 'MODERATOR', 'SPEAKER'],
}));

jest.mock('../utils/livekitService', () => ({
  sfuRevokePublish: jest.fn().mockResolvedValue({ enforced: true, reason: 'TEST' }),
}));

jest.mock('../utils/voiceRoomCache', () => ({
  getNextStageVersion: jest.fn().mockResolvedValue(1),
}));

// Mock the expiry queue — holds add/remove as jest.fn() so tests can spy on them
const mockExpiryQueueAdd    = jest.fn().mockResolvedValue({ id: 'job-1' });
const mockExpiryQueueRemove = jest.fn().mockResolvedValue(undefined);
const mockExpiryQueue = { add: mockExpiryQueueAdd, remove: mockExpiryQueueRemove };

jest.mock('../utils/micPassExpiryQueue', () => ({
  getMicPassExpiryQueue: jest.fn().mockReturnValue(mockExpiryQueue),
}));

// ─── Module imports (after mocks) ─────────────────────────────────────────────

const prisma  = require('../utils/prisma');
const redisUtils = require('../utils/redis');
const { getIo } = require('../sockets');
const logger  = require('../utils/logger');
const { processMicPassExpiry } = require('../workers/micPassExpiry.worker');

// Controllers loaded last — their require('../utils/micPassExpiryQueue') hits the mock
const { sendMicOffer, acceptMicOffer, declineMicOffer, cancelMicOffer } = require('../controllers/voice-mic.controller');

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const ROOM_ID   = 'room-expiry-test';
const OFFER_ID  = 'offer-expiry-test';
const PASSER_ID = 'user-passer';
const TARGET_ID = 'user-target';

const liveRoom = {
  id:          ROOM_ID,
  status:      'LIVE',
  maxSpeakers: 12,
  allMuted:    false,
  lockedSeats: [],
  micLocked:   false,
  deletedAt:   null,
  archivedAt:  null,
};

const passerParticipant = {
  id: 'pp-1', roomId: ROOM_ID, userId: PASSER_ID, role: 'SPEAKER',
  isActive: true, isMuted: false, seatNumber: 2,
  user: { id: PASSER_ID, firstName: 'Alice', lastName: 'Pass', avatarUrl: null },
};

const targetParticipant = {
  id: 'pp-2', roomId: ROOM_ID, userId: TARGET_ID, role: 'AUDIENCE',
  isActive: true, isMuted: true, seatNumber: null,
  user: { id: TARGET_ID, firstName: 'Bob', lastName: 'Target', avatarUrl: null },
};

function makeReq(params = {}, userOverride = {}) {
  return {
    params: { id: ROOM_ID, targetUserId: TARGET_ID, offerId: OFFER_ID, ...params },
    user:   { id: PASSER_ID, firstName: 'Alice', lastName: 'Pass', avatarUrl: null, ...userOverride },
  };
}

function makeRes() { return { statusCode: null, body: null }; }
function makeNext() { return jest.fn(); }

// ─── Helpers ──────────────────────────────────────────────────────────────────

function setupSendMicOffer() {
  prisma.voiceParticipant.findUnique
    .mockResolvedValueOnce(passerParticipant)   // passer
    .mockResolvedValueOnce(targetParticipant);  // target
  prisma.voiceRoom.findUnique.mockResolvedValue(liveRoom);
  prisma.voiceParticipant.count.mockResolvedValue(0);
  getIo.mockReturnValue({ to: jest.fn().mockReturnThis(), emit: jest.fn() });
}

function setupOffer(overrides = {}) {
  redisUtils.getCache.mockResolvedValue({
    offerId:    OFFER_ID,
    roomId:     ROOM_ID,
    passerId:   PASSER_ID,
    targetId:   TARGET_ID,
    passerRole: 'SPEAKER',
    ...overrides,
  });
}

// ─── Test suite ───────────────────────────────────────────────────────────────

beforeEach(() => {
  jest.clearAllMocks();
  mockExpiryQueueAdd.mockResolvedValue({ id: 'job-1' });
  mockExpiryQueueRemove.mockResolvedValue(undefined);
  require('../utils/micPassExpiryQueue').getMicPassExpiryQueue.mockReturnValue(mockExpiryQueue);
});

// ═══════════════════════════════════════════════════════════════════════════════
// Test 1: passMic enqueues a BullMQ job with correct delay, jobId, and payload
// ═══════════════════════════════════════════════════════════════════════════════
describe('sendMicOffer — BullMQ job enqueued', () => {
  test('enqueues mic-pass expiry job with delay=30000, correct jobId and payload', async () => {
    setupSendMicOffer();

    const req  = makeReq();
    const res  = makeRes();
    const next = makeNext();

    await sendMicOffer(req, res, next);

    expect(res.statusCode).toBe(200);
    expect(mockExpiryQueueAdd).toHaveBeenCalledTimes(1);

    const [jobName, jobData, jobOpts] = mockExpiryQueueAdd.mock.calls[0];
    expect(jobName).toBe('expire');
    expect(jobData.roomId).toBe(ROOM_ID);
    expect(jobData.fromUserId).toBe(PASSER_ID);
    expect(jobData.toUserId).toBe(TARGET_ID);
    expect(typeof jobData.offerId).toBe('string');
    expect(jobData.offerId).toBeTruthy();
    expect(jobOpts.delay).toBe(30_000);
    expect(jobOpts.jobId).toBe(`micpass-${jobData.offerId}`);
  });

  test('sendMicOffer still returns 200 when BullMQ job scheduling throws', async () => {
    setupSendMicOffer();
    mockExpiryQueueAdd.mockRejectedValueOnce(new Error('Redis unavailable'));

    const req  = makeReq();
    const res  = makeRes();
    const next = makeNext();

    await sendMicOffer(req, res, next);

    expect(res.statusCode).toBe(200);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Failed to schedule expiry job'));
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Test 2: acceptMicOffer cancels (removes) the BullMQ job
// ═══════════════════════════════════════════════════════════════════════════════
describe('acceptMicOffer — BullMQ job cancelled', () => {
  test('removes the pending expiry job on acceptance', async () => {
    setupOffer();
    prisma.voiceRoom.findUnique.mockResolvedValue(liveRoom);
    prisma.voiceParticipant.findUnique
      .mockResolvedValueOnce({ ...passerParticipant, isActive: true })
      .mockResolvedValueOnce({ ...targetParticipant, isActive: true });
    prisma.$queryRaw.mockResolvedValue([{ seatNumber: 2, role: 'SPEAKER' }]);
    prisma.voiceParticipant.findUnique
      .mockResolvedValue({ ...targetParticipant, isActive: true });
    // transaction mock
    const txExecuteRaw = jest.fn().mockResolvedValue(1);
    const txFindUnique = jest.fn().mockResolvedValue({ role: 'AUDIENCE', isActive: true, seatNumber: null });
    prisma.$transaction = jest.fn().mockImplementation(cb =>
      cb({ $executeRaw: txExecuteRaw, voiceParticipant: { findUnique: txFindUnique } })
    );
    prisma.voiceParticipant.findMany = jest.fn().mockResolvedValue([]);
    getIo.mockReturnValue({ to: jest.fn().mockReturnThis(), emit: jest.fn() });

    const req  = { params: { id: ROOM_ID, offerId: OFFER_ID }, user: { id: TARGET_ID } };
    const res  = makeRes();
    const next = makeNext();

    await acceptMicOffer(req, res, next);

    expect(mockExpiryQueueRemove).toHaveBeenCalledWith(`micpass-${OFFER_ID}`);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Test 3: declineMicOffer cancels the BullMQ job
// ═══════════════════════════════════════════════════════════════════════════════
describe('declineMicOffer — BullMQ job cancelled', () => {
  test('removes the pending expiry job on rejection', async () => {
    setupOffer();
    prisma.voiceParticipant.findUnique.mockResolvedValue({
      ...targetParticipant,
      userId: TARGET_ID, isActive: true,
      user: { firstName: 'Bob', lastName: 'Target' },
    });
    getIo.mockReturnValue({ to: jest.fn().mockReturnThis(), emit: jest.fn() });

    const req  = { params: { id: ROOM_ID, offerId: OFFER_ID }, user: { id: TARGET_ID } };
    const res  = makeRes();
    const next = makeNext();

    await declineMicOffer(req, res, next);

    expect(res.statusCode).toBe(200);
    expect(mockExpiryQueueRemove).toHaveBeenCalledWith(`micpass-${OFFER_ID}`);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Test 3b: cancelMicOffer cancels the BullMQ job
// ═══════════════════════════════════════════════════════════════════════════════
describe('cancelMicOffer — BullMQ job cancelled', () => {
  test('removes the pending expiry job on passer cancellation', async () => {
    setupOffer();
    getIo.mockReturnValue({ to: jest.fn().mockReturnThis(), emit: jest.fn() });

    const req  = { params: { id: ROOM_ID, offerId: OFFER_ID }, user: { id: PASSER_ID } };
    const res  = makeRes();
    const next = makeNext();

    await cancelMicOffer(req, res, next);

    expect(res.statusCode).toBe(200);
    expect(mockExpiryQueueRemove).toHaveBeenCalledWith(`micpass-${OFFER_ID}`);
  });

  test('gracefully ignores job removal error when job was not found during cancellation', async () => {
    setupOffer();
    mockExpiryQueueRemove.mockRejectedValueOnce(new Error('Job not found'));
    getIo.mockReturnValue({ to: jest.fn().mockReturnThis(), emit: jest.fn() });

    const req  = { params: { id: ROOM_ID, offerId: OFFER_ID }, user: { id: PASSER_ID } };
    const res  = makeRes();
    const next = makeNext();

    await cancelMicOffer(req, res, next);

    expect(res.statusCode).toBe(200);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Failed to cancel expiry job')
    );
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Tests 4–6: micPassExpiry.worker — processMicPassExpiry
// ═══════════════════════════════════════════════════════════════════════════════
describe('micPassExpiry worker — processMicPassExpiry', () => {
  const mockIo = { to: jest.fn().mockReturnThis(), emit: jest.fn() };

  beforeEach(() => {
    mockIo.to.mockReturnThis();
    mockIo.emit.mockClear();
    mockIo.to.mockClear();
  });

  // ── Test 4: offer gone → emits to room + sender + receiver ──────────────
  test('emits voice:mic_offer_expired to sender, receiver, and room when offer is gone', async () => {
    const mockRedis = { exists: jest.fn().mockResolvedValue(0) };
    redisUtils.getRedis.mockReturnValue(mockRedis);
    getIo.mockReturnValue(mockIo);

    await processMicPassExpiry({
      id: 'job-test-4',
      data: { offerId: OFFER_ID, roomId: ROOM_ID, fromUserId: PASSER_ID, toUserId: TARGET_ID },
    });

    // Should have emitted to sender, receiver, and voice room
    const toCalls = mockIo.to.mock.calls.map(c => c[0]);
    expect(toCalls).toContain(`user:${PASSER_ID}`);
    expect(toCalls).toContain(`user:${TARGET_ID}`);
    expect(toCalls).toContain(`voice:${ROOM_ID}`);

    expect(mockIo.emit).toHaveBeenCalledWith('voice:mic_offer_expired', {
      roomId: ROOM_ID,
      offerId: OFFER_ID,
    });
  });

  // ── Test 5: offer still exists → does NOT emit ───────────────────────────
  test('does NOT emit voice:mic_offer_expired when offer is still in Redis', async () => {
    const mockRedis = { exists: jest.fn().mockResolvedValue(1) };
    redisUtils.getRedis.mockReturnValue(mockRedis);
    getIo.mockReturnValue(mockIo);

    await processMicPassExpiry({
      id: 'job-test-5',
      data: { offerId: OFFER_ID, roomId: ROOM_ID, fromUserId: PASSER_ID, toUserId: TARGET_ID },
    });

    expect(mockIo.emit).not.toHaveBeenCalled();
  });

  // ── Test 6: job removal error gracefully ignored ─────────────────────────
  test('gracefully ignores job removal error when job was not found', async () => {
    // This test verifies the try/catch in acceptMicOffer/declineMicOffer
    // for the case where the BullMQ job was already fired or never existed.
    mockExpiryQueueRemove.mockRejectedValueOnce(new Error('Job not found'));

    setupOffer();
    prisma.voiceParticipant.findUnique
      .mockResolvedValue({ ...targetParticipant, userId: TARGET_ID, isActive: true,
        user: { firstName: 'Bob', lastName: 'Target' } });
    getIo.mockReturnValue({ to: jest.fn().mockReturnThis(), emit: jest.fn() });

    const req  = { params: { id: ROOM_ID, offerId: OFFER_ID }, user: { id: TARGET_ID } };
    const res  = makeRes();
    const next = makeNext();

    // Should not throw even though queue.remove threw
    await declineMicOffer(req, res, next);

    expect(res.statusCode).toBe(200);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Failed to cancel expiry job')
    );
  });
});
