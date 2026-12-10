/**
 * SFU-01 Grant Authorization Regression Tests
 * ─────────────────────────────────────────────────────────────────────────────
 * Evidence class: MOCKED UNIT TESTS
 *
 * Verifies that every SFU canPublish grant is gated on the authoritative DB
 * permission state (getVoiceAudioPermission), never hard-coded to true.
 *
 * Required assertions per spec 11-regression-test-specs.md:
 *   1.  grabMic with moderator-muted participant → sfuRevokePublish called with false
 *   2.  grabMic with unmuted HOST              → sfuRevokePublish called with true
 *   3.  _promoteUser with moderator-muted promotee → sfuRevokePublish called with false
 *   4.  _promoteUser clean promotee (DEF-002 isMuted=1) → sfuRevokePublish called with false
 *   5.  autoPromoteNext → sfuRevokePublish called with false unconditionally
 *   6.  self-mute via toggleMute → sfuRevokePublish called with false
 *   7.  self-unmute via toggleMute → sfuRevokePublish called with true (regression guard)
 *   8.  moderator-mute when target not found → 409 response (Change 6)
 *   9.  grabMic SQL does NOT clear mutedByModerator on seat assignment
 *
 * Mock conventions follow voice-p0-queue-approval-consent.test.js.
 */

// ─── Mocks (declared before any require) ─────────────────────────────────────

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

const ROOM_ID = 'room-sfu01';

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

// ─── grabMic helpers ─────────────────────────────────────────────────────────
//
// grabMic uses prisma.$queryRaw for the initial participant SELECT (JOIN with
// voice_room_members), then prisma.voiceRoom.findUnique for room check, then
// a $transaction with $queryRaw calls inside.  After the tx commits it does a
// Promise.all of voiceParticipant.findUnique + voiceRoom.findUnique for the
// post-commit permission check (Change 2b).

function setupGrabMic({ p, room, postCommitP }) {
  const r = makePRoom(room);

  // Initial room check (voiceRoom.findUnique)
  prisma.voiceRoom.findUnique.mockResolvedValue(r);

  // All $queryRaw calls — grabMic uses raw SQL for:
  //   1. Initial participant read (JOIN voice_room_members)
  //   2. In-tx participant re-read (SELECT role,isMuted,seatNumber,isActive FROM voice_participants WHERE roomId AND userId)
  //   3. In-tx room re-read (SELECT micLocked … FROM voice_rooms)
  //   4. In-tx occupied seats (SELECT seatNumber FROM voice_participants WHERE roomId … seatNumber IS NOT NULL)
  //   5. Stage state broadcast (SELECT … FROM voice_participants vp LEFT JOIN users)
  prisma.$queryRaw.mockImplementation(async (strings, ...vals) => {
    const sql = strings.join('?');

    // 1. Initial participant read with VRM join
    if (/voice_room_members/.test(sql)) {
      return [{ ...p, isBanned: 0 }];
    }
    // 2. In-tx participant re-read: SELECT role, isMuted, seatNumber, isActive … WHERE roomId AND userId LIMIT 1
    if (/SELECT role.*seatNumber.*isActive/.test(sql) || (/FROM voice_participants/.test(sql) && /LIMIT 1/.test(sql) && !/LEFT JOIN/.test(sql))) {
      return [{ role: p.role, isMuted: p.isMuted ? 1 : 0, seatNumber: p.seatNumber, isActive: 1 }];
    }
    // 3. In-tx room re-read
    if (/FROM voice_rooms/.test(sql)) {
      return [{ id: r.id, micLocked: 0, isOpenMic: 1, maxSpeakers: r.maxSpeakers || 8, allMuted: r.allMuted ? 1 : 0, lockedSeats: null }];
    }
    // 4. COUNT(*) inside tx
    if (/COUNT\(\*\)/.test(sql)) return [{ cnt: 0 }];
    // 4b. Occupied seats (SELECT seatNumber FROM voice_participants WHERE roomId … seatNumber IS NOT NULL)
    if (/SELECT seatNumber FROM voice_participants/.test(sql)) return [];
    // 5. Stage state broadcast
    if (/FROM voice_participants vp/.test(sql) && /LEFT JOIN users/.test(sql)) return [];
    return [];
  });

  // $executeRaw for the seat UPDATE inside tx (returns 1 to signal success)
  prisma.$executeRaw.mockResolvedValue(1);

  // $transaction: execute callback directly with prisma
  prisma.$transaction.mockImplementation(async (cb) => cb(prisma));

  // Post-commit reads (Change 2b Promise.all):
  //   The first voiceParticipant.findUnique call after the tx is the post-commit participant read.
  //   voiceRoom.findUnique returns the same room (already set above).
  prisma.voiceParticipant.findUnique
    .mockResolvedValueOnce(postCommitP || p);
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

// ─── Test 1 & 2: grabMic SFU grant ───────────────────────────────────────────

describe('grabMic', () => {
  test('1. moderator-muted participant → sfuRevokePublish called with false', async () => {
    // Participant: AUDIENCE with moderator lock, not yet seated
    const p = makeParticipant({
      userId: 'mod-muted', role: 'AUDIENCE', seatNumber: null,
      isMuted: true, mutedByModerator: true,
    });
    // Post-commit state: seated, lock preserved, isMuted=1 (IF(mutedByModerator,1,0))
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

    // Allow fire-and-forget promises to settle
    await new Promise(r => setImmediate(r));

    const grabCalls = sfuRevokePublish.mock.calls.filter(
      c => c[1] === 'mod-muted' && c[3] === '[voice:grab-mic]'
    );
    expect(grabCalls.length).toBeGreaterThanOrEqual(1);
    // A moderator-locked participant must NEVER get canPublish=true at seat grab
    const lastCall = grabCalls[grabCalls.length - 1];
    expect(lastCall[2]).toBe(false);
  });

  test('2. unmuted HOST with no locks → sfuRevokePublish called with true', async () => {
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
    const lastCall = grabCalls[grabCalls.length - 1];
    // HOST, unmuted, no lock → permission = ALLOWED → grant = true
    expect(lastCall[2]).toBe(true);
  });

  test('9. grabMic SQL SET clause does NOT contain mutedByModerator', async () => {
    const p = makeParticipant({
      userId: 'aud-user', role: 'AUDIENCE', seatNumber: null,
      isMuted: false, mutedByModerator: false,
    });
    const postCommitP = { ...p, role: 'SPEAKER', seatNumber: 2 };

    const executeRawCalls = [];
    prisma.$executeRaw.mockImplementation(async (strings, ...vals) => {
      executeRawCalls.push(strings.join('?'));
      return 1;
    });

    setupGrabMic({ p, room: {}, postCommitP });
    // Re-apply executeRaw mock after setupGrabMic (which sets it to a simple fn)
    prisma.$executeRaw.mockImplementation(async (strings, ...vals) => {
      executeRawCalls.push(strings.join('?'));
      return 1;
    });

    const req = {
      params: { id: ROOM_ID },
      user: { id: 'aud-user', firstName: 'A', lastName: 'U', avatarUrl: null },
    };
    await grabMic(req, {}, jest.fn());

    for (const sql of executeRawCalls) {
      if (/UPDATE voice_participants/.test(sql)) {
        const setClause = sql.split(/\bWHERE\b/i)[0];
        // The SET clause must not contain "mutedByModerator ="
        expect(setClause).not.toMatch(/mutedByModerator\s*=/i);
      }
    }
  });
});

// ─── Tests 3 & 4: _promoteUser SFU grant (via approveUser harness) ───────────
//
// These tests use the same mock harness pattern as voice-p0-queue-approval-consent.test.js
// to ensure the full _promoteUser code path runs with correct mocks.

describe('_promoteUser (via approveUser)', () => {
  /**
   * Build the same in-memory state used by voice-p0-queue-approval-consent.test.js.
   * The $queryRaw, $executeRaw, $transaction, findUnique mocks all interpret the
   * same state object so the production controller runs against realistic data.
   */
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
    // Keep user sub-object separate from promoteeOverrides if it clobbered it
    if (!promotee.user) {
      promotee.user = { id: 'promotee', firstName: 'P', lastName: 'Q', avatarUrl: null };
    }
    const participants = [actor, promotee];
    const room = makePRoom({ maxSpeakers: 8, lockedSeats: [] });

    const find = (uid) => participants.find(p => p.userId === uid);

    prisma.voiceRoom.findUnique.mockResolvedValue({ ...room });

    // findUnique handles both plain and include:{user} variants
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
      // COUNT(*) seated — used by countSpeakers (returns 1: actor is seated at seat 1)
      if (/COUNT\(\*\)/.test(sql)) return [{ cnt: 1 }];
      // Occupied seats list
      if (/SELECT seatNumber FROM voice_participants/.test(sql) && !/userId/.test(sql)) {
        return participants.filter(p => p.seatNumber != null).map(p => ({ seatNumber: p.seatNumber }));
      }
      // Single-user seat check (ALREADY_ON_STAGE check inside tx)
      if (/SELECT seatNumber FROM voice_participants/.test(sql) && /userId/.test(sql)) {
        return [{ seatNumber: promotee.seatNumber }]; // null → not already seated
      }
      // Stage state broadcast
      if (/FROM voice_participants vp/.test(sql)) {
        return participants.map(p => ({
          ...p, firstName: p.user?.firstName ?? 'X', lastName: p.user?.lastName ?? 'Y', avatarUrl: null,
        }));
      }
      return [];
    });

    // $executeRaw: apply the seat UPDATE to in-memory state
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

  test('3. moderator-muted promotee → sfuRevokePublish called with false', async () => {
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
    // Anti-assertion: never called with true
    expect(sfuRevokePublish.mock.calls.filter(
      c => c[1] === 'promotee' && c[3] === '[voice:promote]' && c[2] === true
    )).toHaveLength(0);
  });

  test('4. clean promotee (DEF-002 isMuted=1, no mod lock) → sfuRevokePublish called with false', async () => {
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
    // promotedIsMuted=true (DEF-002) → !false && !true = false
    expect(sfuCalls[sfuCalls.length - 1][2]).toBe(false);
  });
});

// ─── Test 5: autoPromoteNext always-false ─────────────────────────────────────

describe('autoPromoteNext (real implementation)', () => {
  // Load the real autoPromoteNext (jest.mock above replaces it for voice.controller;
  // we need the actual file here — un-mock then re-require).
  let realAutoPromoteNext;
  beforeAll(() => {
    jest.unmock('../utils/autoPromote');
    realAutoPromoteNext = require('../utils/autoPromote').autoPromoteNext;
  });

  afterAll(() => {
    // Restore the mock so other test suites that import voice.controller still work.
    jest.mock('../utils/autoPromote', () => ({
      autoPromoteNext: jest.fn().mockResolvedValue(undefined),
    }));
  });

  test('5. auto-promoted participant → sfuRevokePublish always false (unconditionally)', async () => {
    const promotee = {
      id: 'p-auto', roomId: ROOM_ID, userId: 'auto-promo',
      role: 'AUDIENCE', seatNumber: null, isActive: true,
      isMuted: false, mutedByModerator: false,
      handRaised: true, handRaisedAt: new Date(1000), wasKicked: false,
    };
    const room = makePRoom({ micLocked: false });

    // voiceQueue.peekNext returns a user to promote
    const voiceQueue = require('../utils/voiceQueue');
    voiceQueue.peekNext.mockResolvedValue({ userId: 'auto-promo', firstName: 'X', raisedAt: new Date(1000).toISOString() });
    voiceQueue.dequeue.mockResolvedValue(undefined);

    prisma.voiceRoom.findUnique.mockResolvedValue({ ...room });
    prisma.voiceParticipant.findUnique.mockResolvedValue({ ...promotee });
    prisma.voiceParticipant.findFirst.mockResolvedValue({ ...promotee });

    prisma.$queryRaw.mockImplementation(async (strings) => {
      const sql = strings.join('?');
      if (/COUNT\(\*\)/.test(sql)) return [{ cnt: 0 }];
      if (/SELECT seatNumber FROM voice_participants/.test(sql)) return [];
      if (/FROM voice_participants vp/.test(sql)) return [
        { userId: 'auto-promo', role: 'SPEAKER', isMuted: 1, seatNumber: 2,
          isPinned: 0, handRaised: 0, mutedByModerator: 0, joinedAt: new Date(),
          firstName: 'X', lastName: 'Y', avatarUrl: null },
      ];
      return [];
    });

    prisma.$executeRaw.mockResolvedValue(1);

    // After the tx, findUnique returns the promoted (seated muted) state
    prisma.$transaction.mockImplementation(async (cb) => {
      const result = await cb(prisma);
      prisma.voiceParticipant.findUnique.mockResolvedValue({
        ...promotee, role: 'SPEAKER', seatNumber: 2, isMuted: true,
        mutedByModerator: false,
      });
      return result;
    });

    const io = makeIo();
    await realAutoPromoteNext(ROOM_ID, io);
    await new Promise(r => setImmediate(r));

    const sfuCalls = sfuRevokePublish.mock.calls.filter(
      c => c[1] === 'auto-promo' && c[3] === '[voice:auto-promote]'
    );
    expect(sfuCalls.length).toBeGreaterThanOrEqual(1);
    for (const call of sfuCalls) {
      expect(call[2]).toBe(false);
    }
  });
});

// ─── Tests 6, 7, 8: toggleMute ───────────────────────────────────────────────

describe('toggleMute', () => {
  function setupSelf({ p, postMutedP } = {}) {
    // first call: initial participant read
    // second call: post-updateMany read (updated)
    prisma.voiceParticipant.findUnique
      .mockResolvedValueOnce({ ...p })
      .mockResolvedValue({ ...postMutedP });
    prisma.voiceParticipant.updateMany.mockResolvedValue({ count: 1 });
    prisma.voiceRoom.findUnique.mockResolvedValue(makePRoom());
  }

  test('6. self-mute → sfuRevokePublish called with false (VC-F-001)', async () => {
    const p = makeParticipant({
      userId: 'spk', role: 'SPEAKER', seatNumber: 2,
      isMuted: false, mutedByModerator: false,
    });
    setupSelf({ p, postMutedP: { ...p, isMuted: true } });

    const req = {
      params: { id: ROOM_ID },
      body: { isMuted: true },
      user: { id: 'spk' },
    };
    const res = {};
    await toggleMute(req, res, jest.fn());

    await new Promise(r => setImmediate(r));

    expect(res.statusCode).toBe(200);

    const selfMuteCalls = sfuRevokePublish.mock.calls.filter(
      c => c[1] === 'spk' && c[3] === '[voice:self-mute]'
    );
    expect(selfMuteCalls.length).toBeGreaterThanOrEqual(1);
    expect(selfMuteCalls[0][2]).toBe(false);
  });

  test('7. self-unmute → sfuRevokePublish called with true (pre-existing path, regression guard)', async () => {
    const p = makeParticipant({
      userId: 'spk', role: 'SPEAKER', seatNumber: 2,
      isMuted: true, mutedByModerator: false,
    });
    // first call: initial participant read
    // second call: post-updateMany read (isMuted=false)
    prisma.voiceParticipant.findUnique
      .mockResolvedValueOnce({ ...p })
      .mockResolvedValue({ ...p, isMuted: false });
    prisma.voiceParticipant.updateMany.mockResolvedValue({ count: 1 });
    prisma.voiceRoom.findUnique.mockResolvedValue(makePRoom());

    const req = {
      params: { id: ROOM_ID },
      body: { isMuted: false },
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

  test('8. moderator-mute when target not found (count=0) → 409 (Change 6)', async () => {
    const actor = makeParticipant({
      userId: 'actor', role: 'HOST', seatNumber: 1, isMuted: false,
    });
    const target = makeParticipant({
      userId: 'target', role: 'SPEAKER', seatNumber: 2, isMuted: false,
    });
    // findUnique calls in order: actor (moderator check), then target (participant check)
    prisma.voiceParticipant.findUnique
      .mockResolvedValueOnce({ ...actor })
      .mockResolvedValueOnce({ ...target });
    // count=0: target left the room concurrently
    prisma.voiceParticipant.updateMany.mockResolvedValue({ count: 0 });

    const req = {
      params: { id: ROOM_ID },
      body: { isMuted: true, targetUserId: 'target' },
      user: { id: 'actor' },
    };
    const res = {};
    await toggleMute(req, res, jest.fn());

    expect(res.statusCode).toBe(409);
    // SFU must NOT be called with true when updateMany returned 0
    const trueCalls = sfuRevokePublish.mock.calls.filter(c => c[2] === true);
    expect(trueCalls).toHaveLength(0);
  });
});
