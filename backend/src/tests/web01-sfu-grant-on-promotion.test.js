"use strict";
/**
 * WEB-01 (post SFU-01): publishing grants under the SFU-01 authorization contract
 * ─────────────────────────────────────────────────────────────────────────────
 * Evidence class: MOCKED UNIT TESTS
 *
 * REWRITTEN per the owner decision (Option a): WEB-01's unconditional
 * promotion-time canPublish:true grant WAS the SFU-01 vulnerability. Under the
 * SFU-01 design no promotion path grants publishing; the only grants are:
 *   - the explicit authorized microphone activation (PATCH /voice/:id/mute
 *     {isMuted:false} → "[voice:self-unmute]" → true) — this is the path the
 *     web "Turn On Mic" button drives, so it is the WEB-01 regression guard;
 *   - HOST/MOD grabMic with isMuted=0 and no locks (Change 2b,
 *     getVoiceAudioPermission-gated → "[voice:grab-mic]" → true).
 *
 * Verifies:
 *   A1. approveUser (queue approval) with a clean promotee (DEF-002 isMuted=1)
 *       → sfuRevokePublish(false) at promotion, NEVER canPublish:true.
 *   A2. approveUser with a moderator-muted promotee → sfuRevokePublish(false),
 *       NEVER canPublish:true.
 *   A3. PATCH self-unmute for a clean seated SPEAKER → sfuRevokePublish(true)
 *       via "[voice:self-unmute]" and canPublishAudio=true (WEB-01 regression
 *       guard for the user-visible Turn On Mic flow).
 *   B1. grabMic (open-mic) by an unmuted HOST with no locks →
 *       sfuRevokePublish(true) via "[voice:grab-mic]" (post-commit
 *       findUnique/room read authorized).
 *   B2. grabMic by a moderator-muted participant → sfuRevokePublish(false),
 *       NEVER canPublish:true.
 *
 * Harness conventions follow voice-sfu01-grant-authorization.test.js.
 */

// ─── Mocks (declared before any require) ────────────────────────────────────

jest.mock('../utils/prisma', () => ({
  voiceRoom: { findUnique: jest.fn() },
  voiceParticipant: {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
  },
  $queryRaw: jest.fn(),
  $executeRaw: jest.fn(),
  $transaction: jest.fn(),
}));

jest.mock('../utils/redis', () => ({
  getRedis: jest.fn(),
  isRedisReady: jest.fn().mockReturnValue(false),
  deleteCache: jest.fn().mockResolvedValue(undefined),
  setCache: jest.fn().mockResolvedValue(undefined),
  getCache: jest.fn().mockResolvedValue(null),
}));

jest.mock('../utils/voiceRoomCache', () => ({
  invalidateRoomCache: jest.fn().mockResolvedValue(undefined),
  getNextStageVersion: jest.fn().mockResolvedValue(1),
  getCurrentStageVersion: jest.fn().mockResolvedValue(1),
}));

jest.mock('../sockets', () => ({ getIo: jest.fn() }));

jest.mock('../utils/livekitService', () => ({
  sfuRevokePublish: jest.fn().mockResolvedValue({ enforced: true, reason: 'UPDATED' }),
  sfuEvict: jest.fn().mockResolvedValue(undefined),
  getLivekitRoomService: jest.fn().mockReturnValue(null),
}));

jest.mock('../services/notification.service', () => ({ notify: jest.fn().mockResolvedValue(undefined) }));

jest.mock('../utils/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));

jest.mock('../utils/feedLive', () => ({
  broadcastLiveStart: jest.fn(), broadcastLiveEnd: jest.fn(), broadcastLiveUpdate: jest.fn(),
}));

jest.mock('../services/queue.service', () => ({
  queueBulkNotifications: jest.fn().mockResolvedValue(undefined),
  scheduleRoomReminder: jest.fn().mockResolvedValue(undefined),
  cancelRoomReminder: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../services/voiceRoomLifecycle.service', () => ({
  terminateVoiceRoom: jest.fn().mockResolvedValue(undefined),
  runSfuCleanup: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../utils/storage', () => ({
  saveFile: jest.fn(), deleteFile: jest.fn(),
}));

jest.mock('../utils/voiceQueue', () => ({
  clearQueue: jest.fn().mockResolvedValue(undefined),
  enqueue: jest.fn().mockResolvedValue(1),
  getQueue: jest.fn().mockResolvedValue([]),
  isInQueue: jest.fn().mockResolvedValue(false),
  dequeue: jest.fn().mockResolvedValue(undefined),
  peekNext: jest.fn().mockResolvedValue(null),
  requeue: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../utils/autoPromote', () => ({
  autoPromoteNext: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../utils/voiceSeat', () => ({
  findAvailableSeat: jest.fn().mockResolvedValue(2),
  assignSeat: jest.fn().mockResolvedValue(undefined),
  countOnStage: jest.fn().mockResolvedValue(1),
}));

jest.mock('../utils/response', () => ({
  successResponse: (res, data, message, status = 200) => {
    Object.assign(res, { statusCode: status, body: { success: true, data, message } });
    return res;
  },
  errorResponse: (res, message, status = 400) => {
    Object.assign(res, { statusCode: status, body: { success: false, message } });
    return res;
  },
  paginatedResponse: jest.fn(),
  getPagination: jest.fn().mockReturnValue({ skip: 0, take: 20 }),
  buildPaginationMeta: jest.fn().mockReturnValue({}),
}));

// ─── Imports ─────────────────────────────────────────────────────────────────

const prisma = require('../utils/prisma');
const { getIo } = require('../sockets');
const { sfuRevokePublish } = require('../utils/livekitService');
const { approveUser } = require('../controllers/voice-queue.controller');
const { toggleMute, grabMic } = require('../controllers/voice.controller');

// ─── Helpers ─────────────────────────────────────────────────────────────────

const ROOM_ID = 'room-web01';

function makeIo() {
  const emit = jest.fn();
  const to = jest.fn().mockReturnValue({ emit });
  return { to, emit };
}

function makePRoom(overrides = {}) {
  return {
    id: ROOM_ID, status: 'LIVE', micLocked: false, allMuted: false,
    isOpenMic: true, maxSpeakers: 8, lockedSeats: [], deletedAt: null,
    hostId: 'host-user',
    ...overrides,
  };
}

function makeParticipant(overrides = {}) {
  return {
    id: 'p-1', roomId: ROOM_ID, userId: 'user-1',
    role: 'SPEAKER', seatNumber: 2, isActive: true,
    isMuted: false, mutedByModerator: false,
    handRaised: false, handRaisedAt: null,
    wasKicked: false, isBanned: false, mutedByRoom: false,
    ...overrides,
  };
}

// grabMic: initial raw participant read, in-tx re-reads, seat UPDATE, then the
// Change 2b post-commit Promise.all (voiceParticipant.findUnique +
// voiceRoom.findUnique) that gates the grant.
function setupGrabMic({ p, room, postCommitP }) {
  const r = makePRoom(room);

  prisma.voiceRoom.findUnique.mockResolvedValue(r);

  prisma.$queryRaw.mockImplementation(async (strings) => {
    const sql = strings.join('?');
    // 1. Initial participant read with VRM join
    if (/voice_room_members/.test(sql)) {
      return [{ ...p, isBanned: 0 }];
    }
    // 2. In-tx participant re-read
    if (/SELECT role.*seatNumber.*isActive/.test(sql) || (/FROM voice_participants/.test(sql) && /LIMIT 1/.test(sql) && !/LEFT JOIN/.test(sql))) {
      return [{ role: p.role, isMuted: p.isMuted ? 1 : 0, seatNumber: p.seatNumber, isActive: 1 }];
    }
    // 3. In-tx room re-read
    if (/FROM voice_rooms/.test(sql)) {
      return [{ id: r.id, micLocked: 0, isOpenMic: 1, maxSpeakers: r.maxSpeakers || 8, allMuted: r.allMuted ? 1 : 0, lockedSeats: null }];
    }
    if (/COUNT\(\*\)/.test(sql)) return [{ cnt: 0 }];
    // 4b. Occupied seats
    if (/SELECT seatNumber FROM voice_participants/.test(sql)) return [];
    // 5. Stage state broadcast
    if (/FROM voice_participants vp/.test(sql) && /LEFT JOIN users/.test(sql)) return [];
    return [];
  });

  prisma.$executeRaw.mockResolvedValue(1);
  prisma.$transaction.mockImplementation(async (cb) => cb(prisma));

  // Post-commit reads (Change 2b): participant state after the seat UPDATE.
  prisma.voiceParticipant.findUnique.mockResolvedValue(postCommitP || p);
}

// approveUser/_promoteUser: in-memory participant state interpreted by all
// findUnique/$queryRaw/$executeRaw mocks.
function setupPromote({ promoteeOverrides = {} } = {}) {
  const actor = {
    id: 'p-actor', roomId: ROOM_ID, userId: 'actor',
    role: 'HOST', seatNumber: 1, isActive: true,
    isMuted: false, mutedByModerator: false,
    handRaised: false, handRaisedAt: null, wasKicked: false,
    user: { id: 'actor', firstName: 'A', lastName: 'B', avatarUrl: null },
  };
  const promotee = {
    id: 'p-promo', roomId: ROOM_ID, userId: 'promotee',
    role: 'AUDIENCE', seatNumber: null, isActive: true,
    isMuted: false, mutedByModerator: false,
    handRaised: true, handRaisedAt: new Date(1000), wasKicked: false,
    user: { id: 'promotee', firstName: 'P', lastName: 'Q', avatarUrl: null },
    ...promoteeOverrides,
  };
  if (!promotee.user) {
    promotee.user = { id: 'promotee', firstName: 'P', lastName: 'Q', avatarUrl: null };
  }
  const participants = [actor, promotee];
  const room = makePRoom({ maxSpeakers: 8, lockedSeats: [] });

  const find = (uid) => participants.find(p => p.userId === uid);

  prisma.voiceRoom.findUnique.mockResolvedValue({ ...room });

  prisma.voiceParticipant.findUnique.mockImplementation(async ({ where }) => {
    const uid = where?.roomId_userId?.userId;
    if (!uid) return null;
    const p = find(uid);
    if (!p) return null;
    return { ...p, user: p.user ? { ...p.user } : null };
  });
  prisma.voiceParticipant.findFirst.mockResolvedValue({ ...promotee, user: { ...promotee.user } });

  prisma.$queryRaw.mockImplementation(async (strings) => {
    const sql = strings.join('?');
    if (/COUNT\(\*\)/.test(sql)) return [{ cnt: 1 }];
    if (/SELECT seatNumber FROM voice_participants/.test(sql) && !/userId/.test(sql)) {
      return participants.filter(p => p.seatNumber != null).map(p => ({ seatNumber: p.seatNumber }));
    }
    if (/SELECT seatNumber FROM voice_participants/.test(sql) && /userId/.test(sql)) {
      return [{ seatNumber: promotee.seatNumber }];
    }
    if (/FROM voice_participants vp/.test(sql)) {
      return participants.map(p => ({
        ...p, firstName: p.user?.firstName ?? 'X', lastName: p.user?.lastName ?? 'Y', avatarUrl: null,
      }));
    }
    return [];
  });

  // $executeRaw: apply the seat UPDATE to in-memory state (DEF-002: seated → isMuted=1)
  prisma.$executeRaw.mockImplementation(async (strings, ...vals) => {
    const sql = strings.join('?');
    if (/UPDATE voice_participants/.test(sql) && /seatNumber/.test(sql)) {
      const seatVal = vals.find(v => typeof v === 'number' && v > 0 && v < 20);
      if (seatVal != null) {
        promotee.seatNumber = seatVal;
        promotee.isMuted = true;   // DEF-002
        promotee.role = 'SPEAKER';
        promotee.handRaised = false;
      }
      return 1;
    }
    return 1;
  });

  prisma.$transaction.mockImplementation(async (cb) => cb(prisma));

  return { participants, room, find };
}

// ─── beforeEach ──────────────────────────────────────────────────────────────

beforeEach(() => {
  jest.clearAllMocks();
  sfuRevokePublish.mockResolvedValue({ enforced: true, reason: 'UPDATED' });
  getIo.mockReturnValue(makeIo());
  prisma.voiceRoom.findUnique.mockResolvedValue(makePRoom());
  prisma.$queryRaw.mockResolvedValue([]);
  prisma.$executeRaw.mockResolvedValue(1);
  prisma.$transaction.mockImplementation(async (cb) => cb(prisma));
  prisma.voiceParticipant.findUnique.mockResolvedValue(null);
  prisma.voiceParticipant.updateMany.mockResolvedValue({ count: 1 });
});

// ─── Promotion paths NEVER grant (SFU-01) ────────────────────────────────────

describe('WEB-01 (post SFU-01): queue-approval promotion never grants publishing', () => {
  test('A1. approveUser with a clean promotee (DEF-002 isMuted=1) → sfuRevokePublish(false), never true', async () => {
    setupPromote({ promoteeOverrides: { mutedByModerator: false } });

    const req = {
      params: { id: ROOM_ID, userId: 'promotee' },
      user: { id: 'actor', firstName: 'A', lastName: 'B' },
    };
    const res = {};
    await approveUser(req, res, jest.fn());

    await new Promise(r => setImmediate(r));

    const sfuCalls = sfuRevokePublish.mock.calls.filter(
      c => c[1] === 'promotee' && c[3] === '[voice:promote]'
    );
    expect(sfuCalls.length).toBeGreaterThanOrEqual(1);
    expect(sfuCalls[sfuCalls.length - 1][2]).toBe(false);
    // WEB-01 anti-assertion: the promotion path must never grant canPublish:true
    expect(sfuRevokePublish.mock.calls.filter(
      c => c[1] === 'promotee' && c[3] === '[voice:promote]' && c[2] === true
    )).toHaveLength(0);
  });

  test('A2. approveUser with a moderator-muted promotee → sfuRevokePublish(false), never true', async () => {
    setupPromote({ promoteeOverrides: { mutedByModerator: true } });

    const req = {
      params: { id: ROOM_ID, userId: 'promotee' },
      user: { id: 'actor', firstName: 'A', lastName: 'B' },
    };
    const res = {};
    await approveUser(req, res, jest.fn());

    await new Promise(r => setImmediate(r));

    const sfuCalls = sfuRevokePublish.mock.calls.filter(
      c => c[1] === 'promotee' && c[3] === '[voice:promote]'
    );
    expect(sfuCalls.length).toBeGreaterThanOrEqual(1);
    expect(sfuCalls[sfuCalls.length - 1][2]).toBe(false);
    expect(sfuRevokePublish.mock.calls.filter(
      c => c[1] === 'promotee' && c[3] === '[voice:promote]' && c[2] === true
    )).toHaveLength(0);
  });
});

// ─── The real WEB-01 flow: explicit activation grants ────────────────────────

describe('WEB-01 (post SFU-01): explicit microphone activation grants publishing', () => {
  test('A3. PATCH self-unmute for a clean seated SPEAKER → sfuRevokePublish(true) "[voice:self-unmute]" (Turn On Mic regression guard)', async () => {
    const p = makeParticipant({
      userId: 'spk', role: 'SPEAKER', seatNumber: 2,
      isMuted: true, mutedByModerator: false,
    });
    // findUnique: 1st = initial participant read, 2nd = post-update `updated` read
    prisma.voiceParticipant.findUnique
      .mockResolvedValueOnce({ ...p })
      .mockResolvedValue({ ...p, isMuted: false });
    prisma.voiceParticipant.updateMany.mockResolvedValue({ count: 1 });
    prisma.voiceRoom.findUnique.mockResolvedValue(makePRoom());

    const req = {
      params: { id: ROOM_ID },
      body: { isMuted: false }, // no targetUserId → self-unmute (Turn On Mic)
      user: { id: 'spk' },
    };
    const res = {};
    await toggleMute(req, res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(res.body.data.canPublishAudio).toBe(true);

    const unmuteCalls = sfuRevokePublish.mock.calls.filter(
      c => c[1] === 'spk' && c[3] === '[voice:self-unmute]'
    );
    expect(unmuteCalls.length).toBeGreaterThanOrEqual(1);
    expect(unmuteCalls[0][2]).toBe(true);
  });
});

// ─── grabMic grant is gated on the post-commit authoritative read ───────────

describe('WEB-01 (post SFU-01): grabMic grant gated on post-commit permission read', () => {
  test('B1. unmuted HOST with no locks → sfuRevokePublish(true) "[voice:grab-mic]"', async () => {
    const p = makeParticipant({
      userId: 'host-user', role: 'HOST', seatNumber: null,
      isMuted: false, mutedByModerator: false,
    });
    const postCommitP = {
      ...p, seatNumber: 1, isActive: true, isMuted: false, mutedByModerator: false,
    };

    setupGrabMic({ p, room: { isOpenMic: true, allMuted: false }, postCommitP });

    const req = {
      params: { id: ROOM_ID },
      user: { id: 'host-user', firstName: 'H', lastName: 'O', avatarUrl: null },
    };
    const res = {};
    await grabMic(req, res, jest.fn());

    await new Promise(r => setImmediate(r));

    const grabCalls = sfuRevokePublish.mock.calls.filter(
      c => c[1] === 'host-user' && c[3] === '[voice:grab-mic]'
    );
    expect(grabCalls.length).toBeGreaterThanOrEqual(1);
    expect(grabCalls[grabCalls.length - 1][2]).toBe(true);
  });

  test('B2. moderator-muted participant → sfuRevokePublish(false) "[voice:grab-mic]", never true', async () => {
    const p = makeParticipant({
      userId: 'mod-muted', role: 'AUDIENCE', seatNumber: null,
      isMuted: true, mutedByModerator: true,
    });
    // Post-commit state: seated, moderator lock preserved, isMuted=1
    const postCommitP = {
      ...p, role: 'SPEAKER', seatNumber: 2, isActive: true,
      isMuted: true, mutedByModerator: true,
    };

    setupGrabMic({ p, room: { isOpenMic: true, allMuted: false }, postCommitP });

    const req = {
      params: { id: ROOM_ID },
      user: { id: 'mod-muted', firstName: 'A', lastName: 'B', avatarUrl: null },
    };
    const res = {};
    await grabMic(req, res, jest.fn());

    await new Promise(r => setImmediate(r));

    const grabCalls = sfuRevokePublish.mock.calls.filter(
      c => c[1] === 'mod-muted' && c[3] === '[voice:grab-mic]'
    );
    expect(grabCalls.length).toBeGreaterThanOrEqual(1);
    expect(grabCalls[grabCalls.length - 1][2]).toBe(false);
    expect(sfuRevokePublish.mock.calls.filter(
      c => c[1] === 'mod-muted' && c[3] === '[voice:grab-mic]' && c[2] === true
    )).toHaveLength(0);
  });
});
