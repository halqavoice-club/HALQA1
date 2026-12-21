/**
 * PHASE 6 — MIC-U-01..06 — Voice Club microphone authorization unit tests
 *
 * Scope §1.1 entry 10 / report §5.4. These six tests VERIFY EXISTING production
 * behavior of the microphone authorization model (role checks precede SFU
 * publish permission; kicked/banned participants cannot take the stage; mute
 * state never clears a stage seat; LiveKit tokens carry canPublish=false for
 * muted participants). No production change is involved.
 *
 * Historical MIC-I identifiers are retired: these are mocked unit tests.
 */

'use strict';

// Suite-level LiveKit SDK mock so token-grant assertions can capture canPublish.
let capturedGrant = null;
jest.mock('livekit-server-sdk', () => ({
  AccessToken: jest.fn().mockImplementation(() => ({
    addGrant: (grant) => { capturedGrant = grant; },
    toJwt: async () => 'mock-livekit-token',
  })),
  RoomServiceClient: jest.fn(),
}));

// ── Mocks ────────────────────────────────────────────────────────────────────
jest.mock('../utils/prisma', () => ({
  $transaction: jest.fn(),
  $queryRaw: jest.fn(),
  $executeRaw: jest.fn(),
  user: { findUnique: jest.fn(), findFirst: jest.fn() },
  voiceRoom: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  voiceParticipant: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn(), findMany: jest.fn() },
  voiceMessage: { create: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn() },
  voiceRoomMember: { findUnique: jest.fn(), upsert: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
}));
jest.mock('../utils/response', () => ({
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
jest.mock('../utils/redis', () => ({
  getRedis: jest.fn(() => ({ eval: jest.fn() })),
  isRedisReady: jest.fn(() => false),
  setCache: jest.fn(),
  getCache: jest.fn(),
  deleteCache: jest.fn().mockResolvedValue(undefined),
  deleteCachePattern: jest.fn(),
}));
jest.mock('../utils/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));
jest.mock('../sockets', () => ({ getIo: () => null }));
jest.mock('../utils/livekitService', () => ({
  sfuEvict: jest.fn().mockResolvedValue({ enforced: true }),
  sfuRevokePublish: jest.fn().mockResolvedValue({ enforced: true, reason: 'ALLOWED' }),
  getLivekitRoomService: jest.fn(() => null),
}));

// ── Requires (after mocks) ──────────────────────────────────────────────────
const prisma = require('../utils/prisma');
const livekitService = require('../utils/livekitService');
const voice = require('../controllers/voice.controller');
const livekit = require('../controllers/livekit.controller');

// ── Helpers ──────────────────────────────────────────────────────────────────
function reqRes(userId = 'user-1', body = {}) {
  const req = {
    params: { id: 'room-1' },
    user: { id: userId, role: 'MEMBER', firstName: 'A', lastName: 'B' },
    body,
  };
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  const next = jest.fn();
  return { req, res, next };
}

function liveRoom(extra = {}) {
  return Object.assign({
    status: 'LIVE', deletedAt: null, archivedAt: null, isOpenMic: true,
    micLocked: false, allMuted: false, maxSpeakers: 12, hostId: 'host-1',
  }, extra);
}

function grabParticipant(extra = {}) {
  return Object.assign({
    id: 'p1', roomId: 'room-1', userId: 'user-1', role: 'AUDIENCE',
    isMuted: 1, mutedByModerator: 0, handRaised: 0, handRaisedAt: null,
    seatNumber: null, isPinned: 0, isActive: 1, wasKicked: 0, isBanned: 0,
  }, extra);
}

// toggleMute performs an initial full-row subject read (no `select`) and then a
// post-write re-read WITH `select` (role/isActive/isMuted/mutedByModerator/
// seatNumber). The mock distinguishes the two so each test can model the
// pre-write and authoritative post-write participant state independently.
function subjectAwareParticipantMock({ callerId = null, callerRole = 'HOST', subjectId, pre, post }) {
  return jest.fn(async ({ where, select }) => {
    if (callerId && where.roomId_userId.userId === callerId) {
      return { role: callerRole, isActive: true };
    }
    return select ? post : pre;
  });
}

// ── Tests ────────────────────────────────────────────────────────────────────
describe('PHASE 6 — MIC-U: voice microphone authorization model', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    capturedGrant = null;
  });

  test('MIC-U-01 — a kicked participant is blocked from taking a stage seat (403, no seat assignment)', async () => {
    prisma.voiceRoom.findUnique.mockResolvedValue(liveRoom());
    prisma.$queryRaw.mockResolvedValue([grabParticipant({ wasKicked: 1 })]);
    const { req, res, next } = reqRes('user-1');
    await voice.grabMic(req, res, next);
    expect(res.statusCode).toBe(403);
    expect(res.body.message).toMatch(/removed from this room/i);
    expect(prisma.$transaction).not.toHaveBeenCalled(); // no seat assignment attempted
    expect(next).not.toHaveBeenCalled();
  });

  test('MIC-U-02 — a banned participant is blocked from the room (403, no seat assignment)', async () => {
    prisma.voiceRoom.findUnique.mockResolvedValue(liveRoom());
    prisma.$queryRaw.mockResolvedValue([grabParticipant({ isBanned: 1 })]);
    const { req, res, next } = reqRes('user-1');
    await voice.grabMic(req, res, next);
    expect(res.statusCode).toBe(403);
    expect(res.body.message).toMatch(/banned from this room/i);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  test('MIC-U-03 — a moderator mute never clears the target stage seat (seatNumber retained)', async () => {
    prisma.voiceParticipant.findUnique.mockImplementation(subjectAwareParticipantMock({
      callerId: 'host-1', callerRole: 'HOST', subjectId: 'user-2',
      pre: {
        id: 'p2', role: 'SPEAKER', isActive: true, seatNumber: 3,
        isMuted: false, mutedByModerator: false,
      },
      post: {
        id: 'p2', role: 'SPEAKER', isActive: true, seatNumber: 3,
        isMuted: true, mutedByModerator: true,
      },
    }));
    prisma.voiceParticipant.updateMany.mockResolvedValue({ count: 1 });
    prisma.voiceRoom.findUnique.mockResolvedValue(liveRoom({ micLocked: false, allMuted: false }));
    const { req, res, next } = reqRes('host-1', { isMuted: true, targetUserId: 'user-2' });
    await voice.toggleMute(req, res, next);
    expect(res.statusCode).toBe(200);
    expect(res.body.data.isMuted).toBe(true);
    expect(res.body.data.mutedByModerator).toBe(true);
    expect(prisma.voiceParticipant.updateMany).toHaveBeenCalledTimes(1);
    const updateArgs = prisma.voiceParticipant.updateMany.mock.calls[0][0];
    // The mute write touches ONLY isMuted/mutedByModerator — never seatNumber.
    expect(Object.keys(updateArgs.data).sort()).toEqual(['isMuted', 'mutedByModerator']);
    expect(updateArgs.data).not.toHaveProperty('seatNumber');
    // The authoritative post-update re-read still selects seatNumber.
    const reRead = prisma.voiceParticipant.findUnique.mock.calls
      .map((c) => c[0])
      .find((c) => c.select && 'seatNumber' in c.select);
    expect(reRead).toBeTruthy();
  });

  test('MIC-U-04 — a muted on-stage speaker receives a LiveKit token with canPublish=false', async () => {
    prisma.user.findUnique.mockResolvedValue({ status: 'ACTIVE' });
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      voiceRoom: { findUnique: jest.fn().mockResolvedValue(
        { status: 'LIVE', deletedAt: null, archivedAt: null, micLocked: false, allMuted: false }
      ) },
      voiceParticipant: { findUnique: jest.fn().mockResolvedValue(
        { role: 'SPEAKER', isActive: true, isMuted: true, mutedByModerator: false, seatNumber: 2 }
      ) },
    };
    prisma.$transaction.mockImplementation(async (fn) => fn(tx));
    const { req, res, next } = reqRes('user-1');
    await livekit.getLiveKitToken(req, res, next);
    expect(res.statusCode).toBe(200);
    expect(res.body.data.micEnabled).toBe(false);
    expect(res.body.data.audioPermissionReason).toBe('SELF_MUTED');
    expect(capturedGrant).toBeTruthy();
    expect(capturedGrant.canPublish).toBe(false);
    expect(capturedGrant.roomJoin).toBe(true);
  });

  test('MIC-U-05 — a successful self-unmute restores SFU publish permission (canPublish=true)', async () => {
    prisma.voiceParticipant.findUnique.mockImplementation(subjectAwareParticipantMock({
      callerId: null, subjectId: 'user-1',
      pre: {
        id: 'p1', role: 'SPEAKER', isActive: true, seatNumber: 2,
        isMuted: true, mutedByModerator: false,
      },
      post: {
        id: 'p1', role: 'SPEAKER', isActive: true, seatNumber: 2,
        isMuted: false, mutedByModerator: false,
      },
    }));
    prisma.voiceRoom.findUnique.mockResolvedValue(liveRoom());
    prisma.voiceParticipant.updateMany.mockResolvedValue({ count: 1 });
    const { req, res, next } = reqRes('user-1', { isMuted: false });
    await voice.toggleMute(req, res, next);
    expect(res.statusCode).toBe(200);
    expect(res.body.data.isMuted).toBe(false);
    expect(res.body.data.canPublishAudio).toBe(true);
    expect(livekitService.sfuRevokePublish).toHaveBeenCalledWith(
      'room-1', 'user-1', true, '[voice:self-unmute]'
    );
    expect(next).not.toHaveBeenCalled();
  });

  test('MIC-U-06 — an offline moderator mute persists: token refresh still yields canPublish=false', async () => {
    prisma.user.findUnique.mockResolvedValue({ status: 'ACTIVE' });
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      voiceRoom: { findUnique: jest.fn().mockResolvedValue(
        { status: 'LIVE', deletedAt: null, archivedAt: null, micLocked: false, allMuted: false }
      ) },
      voiceParticipant: { findUnique: jest.fn().mockResolvedValue(
        { role: 'SPEAKER', isActive: true, isMuted: false, mutedByModerator: true, seatNumber: 4 }
      ) },
    };
    prisma.$transaction.mockImplementation(async (fn) => fn(tx));
    const { req, res, next } = reqRes('user-1');
    await livekit.getLiveKitToken(req, res, next);
    expect(res.statusCode).toBe(200);
    expect(res.body.data.micEnabled).toBe(false);
    expect(res.body.data.audioPermissionReason).toBe('MUTED_BY_MODERATOR');
    expect(capturedGrant.canPublish).toBe(false);
  });
});
