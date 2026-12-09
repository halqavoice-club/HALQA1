"use strict";
/**
 * WEB-01: SFU canPublish:true grant fires on speaker promotion
 * ─────────────────────────────────────────────────────────────────────────────
 * Evidence class: MOCKED UNIT TESTS
 *
 * Verifies:
 *   Test A — sfuRevokePublish(canPublish:true) is called after a successful
 *            queue-approval promotion (approveUser / _promoteUser path in
 *            voice-queue.controller.js). The previous dead guard
 *            `if (!promotedIsMuted)` has been removed by WEB-01 so the call
 *            now fires unconditionally when a user is seated.
 *
 *   Test B — sfuRevokePublish(canPublish:true) is called after grabMic
 *            assigns a seat (open-mic path in voice.controller.js). This call
 *            was entirely missing before WEB-01; it has been added.
 */

// ─── Mocks ────────────────────────────────────────────────────────────────────

jest.mock("../utils/prisma", () => ({
  voiceRoom: { findUnique: jest.fn() },
  voiceParticipant: {
    findMany: jest.fn(),
    findUnique: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
  },
  voiceRoomMember: {
    findUnique: jest.fn(), create: jest.fn(), update: jest.fn(),
    count: jest.fn(), upsert: jest.fn(),
  },
  user: { findUnique: jest.fn() },
  auditLog: { create: jest.fn() },
  $queryRaw: jest.fn(),
  $executeRaw: jest.fn(),
  $transaction: jest.fn(),
}));

jest.mock("../utils/redis", () => ({
  setCache: jest.fn(),
  getCache: jest.fn().mockResolvedValue(null),
  deleteCache: jest.fn().mockResolvedValue(undefined),
  deleteCachePattern: jest.fn().mockResolvedValue(undefined),
  isRedisReady: jest.fn().mockReturnValue(false),
}));

jest.mock("../sockets", () => {
  const emitFn = jest.fn();
  const toFn = jest.fn().mockReturnValue({ emit: emitFn });
  return { getIo: jest.fn().mockReturnValue({ to: toFn, emit: emitFn }) };
});

jest.mock("../utils/livekitService", () => ({
  sfuRevokePublish: jest.fn().mockResolvedValue({ enforced: true, reason: "UPDATED" }),
  sfuEvict: jest.fn().mockResolvedValue(undefined),
  getLivekitRoomService: jest.fn().mockReturnValue(null),
}));

jest.mock("../utils/voiceRoomCache", () => ({
  invalidateRoomCache: jest.fn().mockResolvedValue(undefined),
  getNextStageVersion: jest.fn().mockResolvedValue(1),
}));

jest.mock("../utils/feedLive", () => ({
  broadcastLiveStart: jest.fn(),
  broadcastLiveEnd: jest.fn(),
  broadcastLiveUpdate: jest.fn(),
}));

jest.mock("../services/queue.service", () => ({
  queueBulkNotifications: jest.fn(),
  scheduleRoomReminder: jest.fn(),
  cancelRoomReminder: jest.fn(),
  scheduleRoomSleep: jest.fn().mockResolvedValue(undefined),
  cancelRoomSleep: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("../services/notification.service", () => ({
  notify: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("../utils/voiceQueue", () => ({
  clearQueue: jest.fn(),
  enqueue: jest.fn().mockResolvedValue(1),
  getQueue: jest.fn().mockResolvedValue([]),
  isInQueue: jest.fn().mockResolvedValue(true),
  dequeue: jest.fn().mockResolvedValue(undefined),
  peekNext: jest.fn().mockResolvedValue(null),
  requeue: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("../utils/autoPromote", () => ({
  autoPromoteNext: jest.fn().mockResolvedValue(null),
}));

jest.mock("../utils/logger", () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));

jest.mock("../utils/search", () => ({
  searchVoiceRooms: jest.fn().mockResolvedValue([]),
}));

jest.mock("../controllers/voice-stats.controller", () => ({
  upsertDailyStats: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("../utils/response", () => ({
  successResponse: (res, data, msg, code) => {
    res.statusCode = code || 200;
    res.body = { success: true, data, message: msg };
    return res;
  },
  errorResponse: (res, msg, code) => {
    res.statusCode = code || 400;
    res.body = { success: false, message: msg };
    return res;
  },
  paginatedResponse: jest.fn(),
  getPagination: jest.fn().mockReturnValue({ skip: 0, page: 1, limit: 20 }),
  buildPaginationMeta: jest.fn(),
}));

jest.mock("../utils/voiceSeat", () => ({
  findAvailableSeat: jest.fn().mockReturnValue(2),
  assignSeat: jest.fn().mockResolvedValue(undefined),
  countOnStage: jest.fn().mockResolvedValue(0),
}));

// ─── Imports ──────────────────────────────────────────────────────────────────
const voiceQueueCtrl = require("../controllers/voice-queue.controller");
const voiceCtrl = require("../controllers/voice.controller");
const prisma = require("../utils/prisma");
const { sfuRevokePublish } = require("../utils/livekitService");
const { getIo } = require("../sockets");

// ─── Helpers ──────────────────────────────────────────────────────────────────
function makeRes() {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (d) => { res.body = d; return res; };
  return res;
}
const next = jest.fn();

// ─── Shared stateful setup ────────────────────────────────────────────────────
// Sets up smart mocks that mirror the data model so the controller
// flows all the way to the SFU call without mock sequence fragility.
function setupPromotion({ roomId, approverId, userId }) {
  const room = {
    id: roomId, status: "LIVE", deletedAt: null, isOpenMic: true,
    micLocked: false, maxSpeakers: 12, hostId: approverId, allMuted: false,
    lockedSeats: null,
  };
  const participants = {
    [approverId]: {
      id: `p-${approverId}`, roomId, userId: approverId, role: "MODERATOR",
      isMuted: false, mutedByModerator: false, handRaised: false, handRaisedAt: null,
      seatNumber: 1, isActive: true, wasKicked: false,
      user: { id: approverId, firstName: "Mod", lastName: "User", avatarUrl: null },
    },
    [userId]: {
      id: `p-${userId}`, roomId, userId, role: "AUDIENCE",
      isMuted: true, mutedByModerator: false, handRaised: true,
      handRaisedAt: new Date(Date.now() - 5000), seatNumber: null, isActive: true, wasKicked: false,
      user: { id: userId, firstName: "Speaker", lastName: "One", avatarUrl: null },
    },
  };

  // voiceRoom.findUnique — always return the room
  prisma.voiceRoom.findUnique.mockResolvedValue({ ...room });

  // voiceParticipant.findUnique — resolve by roomId_userId.userId
  prisma.voiceParticipant.findUnique.mockImplementation(async ({ where }) => {
    const uid = where?.roomId_userId?.userId || where?.id;
    return participants[uid] ? { ...participants[uid] } : null;
  });

  // $queryRaw — handle all raw SQL patterns the controllers use
  prisma.$queryRaw.mockImplementation(async (strings, ...values) => {
    const text = Array.isArray(strings) ? strings.join("?") : String(strings);
    // Seated participant count
    if (/COUNT\(\*\)/i.test(text)) {
      return [{ cnt: 1 }]; // approver is seated at seat 1
    }
    // Occupied seat numbers
    if (/SELECT seatNumber FROM/i.test(text) && !/userId/.test(text)) {
      return [{ seatNumber: 1 }]; // seat 1 is occupied by approver
    }
    // Single participant by userId (seatRow check)
    if (/SELECT seatNumber FROM/i.test(text) && /userId/.test(text)) {
      const uid = values.find((v) => typeof v === "string" && participants[v]);
      return uid ? [{ seatNumber: participants[uid].seatNumber }] : [];
    }
    // stage_state broadcast
    if (/FROM voice_participants/i.test(text)) {
      return Object.values(participants).map((p) => ({
        ...p, ...p.user,
        isMuted: p.isMuted ? 1 : 0, handRaised: p.handRaised ? 1 : 0,
        mutedByModerator: p.mutedByModerator ? 1 : 0, isActive: p.isActive ? 1 : 0,
        wasKicked: p.wasKicked ? 1 : 0,
      }));
    }
    // participant lookup with isBanned join (grabMic)
    if (/COALESCE.*isBanned/i.test(text)) {
      const uid = values.find((v) => typeof v === "string" && participants[v]);
      if (!uid) return [];
      const p = participants[uid];
      return [{ ...p, isActive: 1, wasKicked: 0, isBanned: 0 }];
    }
    // in-tx current state re-read
    if (/SELECT role.*FROM voice_participants/i.test(text)) {
      const uid = values.find((v) => typeof v === "string" && participants[v]);
      if (!uid) return [];
      const p = participants[uid];
      return [{ role: p.role, isMuted: p.isMuted ? 1 : 0, seatNumber: p.seatNumber, isActive: 1 }];
    }
    // in-tx room re-read (grabMic inner tx)
    if (/SELECT micLocked.*FROM voice_rooms/i.test(text)) {
      return [{ micLocked: 0, isOpenMic: 1, maxSpeakers: 12, allMuted: 0, lockedSeats: null }];
    }
    // Default: return empty
    return [];
  });

  // $executeRaw — the UPDATE inside the tx succeeds (1 row affected)
  prisma.$executeRaw.mockResolvedValue(1);

  // $transaction — run callback with prisma itself
  prisma.$transaction.mockImplementation(async (fn) => {
    if (Array.isArray(fn)) return Promise.all(fn);
    return fn(prisma);
  });

  // mutedByModerator re-read after executeRaw in tx
  // We need findUnique to also return this for the post-update read inside the tx
  prisma.voiceParticipant.findUnique.mockImplementation(async ({ where, select }) => {
    const uid = where?.roomId_userId?.userId;
    if (!uid) return null;
    const p = participants[uid];
    if (!p) return null;
    // If only mutedByModerator is selected (the post-update read in _promoteUser)
    if (select && Object.keys(select).length === 1 && select.mutedByModerator) {
      return { mutedByModerator: false };
    }
    return { ...p };
  });
}

// ─── Tests ────────────────────────────────────────────────────────────────────
describe("WEB-01: SFU canPublish:true grant fires on speaker promotion", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    const emitFn = jest.fn();
    const toFn = jest.fn().mockReturnValue({ emit: emitFn });
    getIo.mockReturnValue({ to: toFn, emit: emitFn });
    sfuRevokePublish.mockResolvedValue({ enforced: true, reason: "UPDATED" });
  });

  // ── Test A: SFU grant fires on queue-approval promotion ──────────────────
  test("A. approveUser (queue approval): sfuRevokePublish called with canPublish:true", async () => {
    const roomId = "room-qa-1";
    const approverId = "mod-1";
    const userId = "speaker-1";

    setupPromotion({ roomId, approverId, userId });

    const req = {
      params: { id: roomId, userId },
      body: {},
      query: {},
      user: { id: approverId, firstName: "Mod", lastName: "User", avatarUrl: null, role: "USER" },
    };
    const res = makeRes();

    await voiceQueueCtrl.approveUser(req, res, next);

    expect(res.statusCode).toBe(200);

    // Allow fire-and-forget promise to settle
    await Promise.resolve();
    await Promise.resolve();

    // sfuRevokePublish must have been called with canPublish:true for the promoted user
    const grantCalls = sfuRevokePublish.mock.calls.filter(
      ([rId, uId, canPublish]) => rId === roomId && uId === userId && canPublish === true
    );
    expect(grantCalls).toHaveLength(1);
    expect(grantCalls[0][3]).toBe("[voice:promote]");
  });

  // ── Test B: SFU grant fires on grabMic (open-mic path) ───────────────────
  test("B. grabMic (open-mic): sfuRevokePublish called with canPublish:true", async () => {
    const roomId = "room-gm-1";
    const userId = "grabber-1";
    const hostId = "host-1";

    // grabMic uses voiceRoom.findUnique then $queryRaw for participant
    prisma.voiceRoom.findUnique.mockResolvedValue({
      id: roomId, status: "LIVE", deletedAt: null, isOpenMic: true,
      micLocked: false, maxSpeakers: 12, hostId, allMuted: false,
    });

    const participant = {
      id: "p-grabber", roomId, userId, role: "AUDIENCE",
      isMuted: true, mutedByModerator: false, handRaised: false, handRaisedAt: null,
      seatNumber: null, isActive: true, wasKicked: false,
    };

    prisma.$queryRaw.mockImplementation(async (strings, ...values) => {
      const text = Array.isArray(strings) ? strings.join("?") : String(strings);
      // Initial participant lookup (LEFT JOIN voice_room_members)
      if (/COALESCE.*isBanned/i.test(text)) {
        return [{ ...participant, isActive: 1, wasKicked: 0, isBanned: 0 }];
      }
      // in-tx current state re-read
      if (/SELECT role.*isMuted.*seatNumber.*isActive/i.test(text)) {
        return [{ role: "AUDIENCE", isMuted: 1, seatNumber: null, isActive: 1 }];
      }
      // in-tx room re-read
      if (/SELECT micLocked.*FROM voice_rooms/i.test(text)) {
        return [{ micLocked: 0, isOpenMic: 1, maxSpeakers: 12, allMuted: 0, lockedSeats: null }];
      }
      // in-tx occupied seats
      if (/SELECT seatNumber FROM/i.test(text)) {
        return []; // no seats taken
      }
      // stage_state broadcast
      if (/FROM voice_participants/i.test(text)) {
        return [];
      }
      return [];
    });

    prisma.$executeRaw.mockResolvedValue(1);
    prisma.$transaction.mockImplementation(async (fn) => {
      if (Array.isArray(fn)) return Promise.all(fn);
      return fn(prisma);
    });

    const req = {
      params: { id: roomId },
      body: {},
      query: {},
      user: { id: userId, firstName: "Grabber", lastName: "One", avatarUrl: null, role: "USER" },
    };
    const res = makeRes();

    await voiceCtrl.grabMic(req, res, next);

    expect(res.statusCode).toBe(200);

    // Allow fire-and-forget promise to settle
    await Promise.resolve();
    await Promise.resolve();

    // sfuRevokePublish must have been called with canPublish:true for the seated user
    const grantCalls = sfuRevokePublish.mock.calls.filter(
      ([rId, uId, canPublish]) => rId === roomId && uId === userId && canPublish === true
    );
    expect(grantCalls).toHaveLength(1);
    expect(grantCalls[0][3]).toBe("[voice:grab-mic]");
  });
});
