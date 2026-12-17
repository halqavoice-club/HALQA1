'use strict';
/**
 * AUTH-R9-002 — getRoomWithParticipants guarded retry + stale-cache fallback
 * ─────────────────────────────────────────────────────────────────────────────
 * Runtime behavior tests with the controller's dependency surface mocked
 * (pattern established by voice-cancelhand-atomicity.test.js).
 *
 *   Test 1 — transient Prisma failure, retry succeeds:
 *             first findUnique rejects (P2024-style), second resolves the room;
 *             the room is returned, exactly one warn is logged, nothing throws.
 *   Test 2 — both attempts fail, stale cache present:
 *             getCache returns the stale room object; it is returned; three
 *             warns are logged (primary, retry, stale-cache notice).
 *   Test 3 — both attempts fail, no stale cache:
 *             getCache resolves null; the ORIGINAL first error is re-thrown so
 *             errorHandler still maps Prisma P-codes to HTTP 500.
 */
jest.mock('../utils/prisma', () => ({
  voiceRoom: { findUnique: jest.fn() },
  $queryRaw: jest.fn(),
}));
jest.mock('../utils/redis', () => ({
  setCache:     jest.fn().mockResolvedValue(undefined),
  getCache:     jest.fn().mockResolvedValue(null),
  deleteCache:  jest.fn().mockResolvedValue(undefined),
  isRedisReady: jest.fn().mockReturnValue(true),
}));
jest.mock('../utils/storage', () => ({
  saveFile:   jest.fn(),
  deleteFile: jest.fn(),
}));
jest.mock('../utils/voiceRoomCache', () => ({
  invalidateRoomCache:  jest.fn(),
  getNextStageVersion:  jest.fn(),
  getCurrentStageVersion: jest.fn(),
}));
jest.mock('../utils/response', () => ({
  successResponse:   (res, data, _msg, status = 200) => { res.statusCode = status; return res; },
  errorResponse:     (res, message, status = 400) => { res.statusCode = status; res.body = { message }; return res; },
  paginatedResponse: jest.fn(),
  getPagination:     jest.fn(),
  buildPaginationMeta: jest.fn(),
}));
jest.mock('../sockets', () => ({ getIo: jest.fn().mockReturnValue(null) }));
jest.mock('../controllers/voice-stats.controller', () => ({ upsertDailyStats: jest.fn() }));
jest.mock('../utils/voiceQueue', () => ({
  clearQueue: jest.fn(),
  enqueue:    jest.fn(),
  getQueue:   jest.fn(),
  isInQueue:  jest.fn(),
  dequeue:    jest.fn(),
}));
jest.mock('../utils/autoPromote', () => ({ autoPromoteNext: jest.fn() }));
jest.mock('../middleware/voiceRole.middleware', () => ({
  VOICE_ROLES: { HOST: 'HOST', MODERATOR: 'MODERATOR', SPEAKER: 'SPEAKER', AUDIENCE: 'AUDIENCE' },
  MODERATOR_ROLES: ['HOST', 'MODERATOR'],
}));
jest.mock('../utils/logger', () => ({
  info:  jest.fn(),
  warn:  jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));
jest.mock('../utils/feedLive', () => ({
  broadcastLiveStart: jest.fn(),
  broadcastLiveEnd:   jest.fn(),
  broadcastLiveUpdate: jest.fn(),
}));
jest.mock('../services/queue.service', () => ({
  queueBulkNotifications: jest.fn(),
  scheduleRoomReminder:   jest.fn(),
  cancelRoomReminder:     jest.fn(),
}));
jest.mock('../utils/livekitService', () => ({
  sfuEvict:             jest.fn(),
  sfuRevokePublish:     jest.fn(),
  getLivekitRoomService: jest.fn().mockReturnValue(null),
}));
jest.mock('../utils/voiceAudioPermission', () => ({
  getVoiceAudioPermission: jest.fn(),
}));
jest.mock('../services/voiceRoomLifecycle.service', () => ({
  terminateVoiceRoom: jest.fn(),
  runSfuCleanup:      jest.fn(),
}));

const prisma = require('../utils/prisma');
const redis  = require('../utils/redis');
const logger = require('../utils/logger');
// Import after all mocks are in place
const { getRoomWithParticipants } = require('../controllers/voice.controller');

const ROOM_ID = 'room-r9-002-retry-test';
const prismaError = Object.assign(new Error('connection timed out'), { code: 'P2024' });
const roomFixture = {
  id: ROOM_ID,
  status: 'IDLE',
  visibility: 'PUBLIC',
  host: { id: 'host-1', firstName: 'AudioE2E', lastName: 'Host', avatarUrl: null },
  participants: [],
  _count: { participants: 0 },
};
const staleRoomFixture = {
  id: ROOM_ID,
  status: 'LIVE',
  staleMarker: 'served-from-redis',
  participants: [],
  _count: { participants: 0 },
};

beforeEach(() => {
  jest.clearAllMocks();
  prisma.$queryRaw.mockResolvedValue([]);
  redis.setCache.mockResolvedValue(undefined);
  redis.getCache.mockResolvedValue(null);
});

describe('AUTH-R9-002 — getRoomWithParticipants guarded read', () => {
  test('1. transient Prisma failure → retry returns the room, one warn, no throw', async () => {
    prisma.voiceRoom.findUnique
      .mockRejectedValueOnce(prismaError)
      .mockResolvedValueOnce(roomFixture);

    const result = await getRoomWithParticipants(ROOM_ID, { bypassCache: true });

    expect(result).toEqual(roomFixture);
    expect(prisma.voiceRoom.findUnique).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(redis.setCache).toHaveBeenCalledWith(
      `voice:room:${ROOM_ID}`,
      roomFixture,
      expect.any(Number)
    );
  });

  test('2. both attempts fail + stale cache present → stale room returned, three warns', async () => {
    prisma.voiceRoom.findUnique
      .mockRejectedValueOnce(prismaError)
      .mockRejectedValueOnce(prismaError);
    redis.getCache.mockResolvedValue(staleRoomFixture);

    const result = await getRoomWithParticipants(ROOM_ID, { bypassCache: true });

    expect(result).toEqual(staleRoomFixture);
    expect(prisma.voiceRoom.findUnique).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledTimes(3);
    expect(redis.getCache).toHaveBeenCalledWith(`voice:room:${ROOM_ID}`);
  });

  test('3. both attempts fail + no stale cache → original error re-thrown (maps to HTTP 500)', async () => {
    prisma.voiceRoom.findUnique
      .mockRejectedValueOnce(prismaError)
      .mockRejectedValue(new Error('second failure'));
    redis.getCache.mockResolvedValue(null);

    await expect(
      getRoomWithParticipants(ROOM_ID, { bypassCache: true })
    ).rejects.toThrow('connection timed out');

    expect(prisma.voiceRoom.findUnique).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });
});
