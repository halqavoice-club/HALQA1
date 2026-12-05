/**
 * feat002-bulk-sfu-cleanup.test.js
 * ─────────────────────────────────────────────────────────────────────────────
 * FEAT-002 review blocker B-1 regression tests.
 *
 * The bulk platform-moderation handlers (platformEndAllRooms /
 * platformArchiveAllRooms) must perform SFU cleanup for every affected
 * room — the LiveKit room delete is the authoritative disconnect for
 * already-connected clients. Without it, a bulk end/archive leaves every
 * participant's WebRTC audio connection live.
 *
 * All DB, Socket.IO, cache and SFU boundaries are mocked; only the
 * controller's orchestration is exercised. Mock patterns mirror
 * backend/src/tests/unit/voice-lifecycle-invariants.test.js.
 */

// ── Mocks ───────────────────────────────────────────────────────────────────
jest.mock('../../utils/prisma', () => ({
  voiceRoom: {
    findUnique: jest.fn(),
    findMany:   jest.fn(),
    update:     jest.fn(),
    count:      jest.fn(),
  },
  voiceParticipant: {
    findMany:   jest.fn(),
    findFirst:  jest.fn(),
    updateMany: jest.fn(),
  },
  auditLog: { create: jest.fn() },
  $queryRaw:   jest.fn(),
  $transaction: jest.fn(),
}));

jest.mock('../../utils/logger', () => ({
  info:  jest.fn(),
  warn:  jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

jest.mock('../../utils/response', () => ({
  successResponse: (res, data, message, status = 200) => {
    Object.assign(res, { statusCode: status, body: { success: true, data, message } });
    return res;
  },
  errorResponse: (res, message, status = 400) => {
    Object.assign(res, { statusCode: status, body: { success: false, message } });
    return res;
  },
}));

jest.mock('../../sockets', () => ({ getIo: jest.fn(() => null) }));

jest.mock('../../utils/feedLive', () => ({
  broadcastLiveEnd: jest.fn(),
}));

jest.mock('../../utils/voiceRoomCache', () => ({
  invalidateRoomCache: jest.fn(() => Promise.resolve()),
}));

jest.mock('../../utils/voiceQueue', () => ({
  clearQueue: jest.fn(() => Promise.resolve()),
}));

jest.mock('../../services/voiceRoomLifecycle.service', () => ({
  terminateVoiceRoom: jest.fn(),
  archiveVoiceRoom:  jest.fn(),
  runSfuCleanup:     jest.fn(() => Promise.resolve({
    participantsAttempted:    0,
    participantsDisconnected: 0,
    participantsFailed:       0,
    participantsTimedOut:     0,
    roomDeleted:              false,
    notConfigured:            true,
    cleanupMode:               'room_delete',
  })),
}));

// ── Requires (after mocks) ──────────────────────────────────────────────────
const prisma = require('../../utils/prisma');
const {
  terminateVoiceRoom,
  archiveVoiceRoom,
  runSfuCleanup,
} = require('../../services/voiceRoomLifecycle.service');
const {
  platformEndAllRooms,
  platformArchiveAllRooms,
} = require('../../controllers/voice-platform-moderation.controller');

const ADMIN_ID = 'admin-feat002-b1';

function makeReqRes() {
  const req = {
    params: {},
    query:  {},
    body:   {},
    user:   { id: ADMIN_ID, role: 'SUPER_ADMIN', schoolId: null },
    platformModeration: { reason: 'B-1 regression test' },
  };
  const res = {};
  const next = jest.fn();
  return { req, res, next };
}

const SFU_RESULT = {
  participantsAttempted: 0, participantsDisconnected: 0,
  participantsFailed: 0, participantsTimedOut: 0,
  roomDeleted: false, notConfigured: true, cleanupMode: 'room_delete',
};

const SNAPSHOT = [
  { userId: 'user-1', joinedAt: new Date() },
  { userId: 'user-2', joinedAt: new Date() },
];

beforeEach(() => {
  jest.clearAllMocks();
  prisma.auditLog.create.mockResolvedValue({});
  runSfuCleanup.mockResolvedValue(SFU_RESULT);
});

// ════════════════════════════════════════════════════════════════════════════
// platformEndAllRooms — SFU cleanup per affected room
// ════════════════════════════════════════════════════════════════════════════
describe('B-1: platformEndAllRooms performs SFU cleanup', () => {
  it('calls runSfuCleanup once per affected room with retryMode false', async () => {
    const rooms = [
      { id: 'room-b1-1', schoolId: 'school-1' },
      { id: 'room-b1-2', schoolId: 'school-1' },
      { id: 'room-b1-3', schoolId: null },
    ];
    prisma.voiceRoom.findMany.mockResolvedValue(rooms);
    terminateVoiceRoom.mockImplementation(async (roomId) => ({
      alreadyEnded: false,
      participantSnapshot: SNAPSHOT,
    }));

    const { req, res, next } = makeReqRes();
    await platformEndAllRooms(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(res.body.data.affected).toBe(3);
    expect(runSfuCleanup).toHaveBeenCalledTimes(3);
    for (const room of rooms) {
      expect(runSfuCleanup).toHaveBeenCalledWith(room.id, SNAPSHOT, { retryMode: false });
    }
  });

  it('skips SFU cleanup for rooms the lifecycle service reports already ended', async () => {
    const rooms = [
      { id: 'room-b1-ended', schoolId: 'school-1' },
      { id: 'room-b1-live',  schoolId: 'school-1' },
    ];
    prisma.voiceRoom.findMany.mockResolvedValue(rooms);
    terminateVoiceRoom.mockImplementation(async (roomId) => ({
      alreadyEnded: roomId === 'room-b1-ended',
      participantSnapshot: roomId === 'room-b1-ended' ? [] : SNAPSHOT,
    }));

    const { req, res, next } = makeReqRes();
    await platformEndAllRooms(req, res, next);

    expect(res.statusCode).toBe(200);
    expect(res.body.data.affected).toBe(1);
    expect(res.body.data.skipped).toBe(1);
    expect(runSfuCleanup).toHaveBeenCalledTimes(1);
    expect(runSfuCleanup).toHaveBeenCalledWith('room-b1-live', SNAPSHOT, { retryMode: false });
  });

  it('SFU cleanup failure does not fail the bulk operation', async () => {
    prisma.voiceRoom.findMany.mockResolvedValue([{ id: 'room-b1-err', schoolId: null }]);
    terminateVoiceRoom.mockResolvedValue({ alreadyEnded: false, participantSnapshot: SNAPSHOT });
    runSfuCleanup.mockRejectedValue(new Error('SFU down'));

    const { req, res, next } = makeReqRes();
    await platformEndAllRooms(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(res.body.data.affected).toBe(1);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// platformArchiveAllRooms — SFU cleanup per affected room
// ════════════════════════════════════════════════════════════════════════════
describe('B-1: platformArchiveAllRooms performs SFU cleanup', () => {
  it('calls runSfuCleanup once per affected room with retryMode false', async () => {
    const rooms = [
      { id: 'room-b1-a1', schoolId: 'school-1' },
      { id: 'room-b1-a2', schoolId: null },
    ];
    prisma.voiceRoom.findMany.mockResolvedValue(rooms);
    archiveVoiceRoom.mockImplementation(async () => ({
      alreadyArchived: false,
      participantSnapshot: SNAPSHOT,
    }));

    const { req, res, next } = makeReqRes();
    await platformArchiveAllRooms(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(res.body.data.affected).toBe(2);
    expect(runSfuCleanup).toHaveBeenCalledTimes(2);
    for (const room of rooms) {
      expect(runSfuCleanup).toHaveBeenCalledWith(room.id, SNAPSHOT, { retryMode: false });
    }
  });

  it('skips SFU cleanup for rooms the lifecycle service reports already archived', async () => {
    const rooms = [
      { id: 'room-b1-archived', schoolId: 'school-1' },
      { id: 'room-b1-fresh',    schoolId: 'school-1' },
    ];
    prisma.voiceRoom.findMany.mockResolvedValue(rooms);
    archiveVoiceRoom.mockImplementation(async (roomId) => ({
      alreadyArchived: roomId === 'room-b1-archived',
      participantSnapshot: roomId === 'room-b1-archived' ? [] : SNAPSHOT,
    }));

    const { req, res, next } = makeReqRes();
    await platformArchiveAllRooms(req, res, next);

    expect(res.statusCode).toBe(200);
    expect(res.body.data.affected).toBe(1);
    expect(res.body.data.skipped).toBe(1);
    expect(runSfuCleanup).toHaveBeenCalledTimes(1);
    expect(runSfuCleanup).toHaveBeenCalledWith('room-b1-fresh', SNAPSHOT, { retryMode: false });
  });
});
