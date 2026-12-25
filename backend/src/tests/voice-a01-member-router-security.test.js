'use strict';
/**
 * A-01 — Voice Club Member-Router Security Remediation — Regression Tests
 * ─────────────────────────────────────────────────────────────────────────────
 * Real-router supertest coverage (same mock pattern as super-admin-scope.test.js)
 * for the member router mounted at /api/v1/voice/:id/members:
 *
 *   H-1  SA-RM-JOIN-01 route guard — SUPER_ADMIN cannot POST /members/join
 *   H-2  INVITE_ONLY gate in requestJoin (PRIVATE knock + PUBLIC knock preserved)
 *   M-4  listMembers privacy gate (VRM ACTIVE, NOT VoiceParticipant)
 *   M-5  getPendingRequests authorizeRoomMemberAdmin prologue
 *   M-6  getRoomLevelStats privacy gate
 *   GAP-02 getMembershipStatus pendingCount authorization
 *   P2002 duplicate-knock race handling in requestJoin
 *   H-3  regression — SA-VOICE-JOIN-01 guard on voice.routes POST /:id/join
 *
 * SUPER_ADMIN fixtures are non-participant / non-member, exactly like
 * super-admin-scope.test.js. No INVITE_ONLY admin-invite tests (GAP-01 deferred).
 *
 * Run via: npm run test:unit (voice group)
 * ─────────────────────────────────────────────────────────────────────────────
 */

jest.mock('../utils/prisma');
jest.mock('../utils/redis', () => ({
  isRedisReady: jest.fn(() => false),
  getCache:     jest.fn().mockResolvedValue(null),
  setCache:     jest.fn().mockResolvedValue(undefined),
  deleteCache:  jest.fn().mockResolvedValue(undefined),
  deleteCachePattern: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../utils/jwt',    () => ({ verifyAccessToken: jest.fn() }));
jest.mock('../middleware/ipAllowlist', () => (req, res, next) => next());
jest.mock('../sockets',      () => ({ getIo: jest.fn(() => null) }));
jest.mock('../utils/feedLive', () => ({
  broadcastLiveStart:  jest.fn(),
  broadcastLiveEnd:    jest.fn(),
  broadcastLiveUpdate: jest.fn(),
}));
jest.mock('../utils/storage', () => ({
  saveFile:   jest.fn().mockResolvedValue({ url: 'https://cdn.example.com/cover.jpg' }),
  deleteFile: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../services/queue.service', () => ({
  queueBulkNotifications: jest.fn().mockResolvedValue(undefined),
  scheduleRoomReminder:   jest.fn().mockResolvedValue(undefined),
  cancelRoomReminder:     jest.fn().mockResolvedValue(undefined),
}));
jest.mock('multer', () => {
  const m = () => ({ single: () => (req, res, next) => next() });
  m.memoryStorage = () => ({});
  return m;
});

const request      = require('supertest');
const express      = require('express');
const prisma       = require('../utils/prisma');
const { verifyAccessToken } = require('../utils/jwt');
const fs   = require('fs');
const path = require('path');

// ─── Helpers ──────────────────────────────────────────────────────────────────

function asUser(id, role, status, schoolId) {
  status   = status   || 'ACTIVE';
  schoolId = schoolId || null;
  const u = {
    id, role, status, schoolId,
    firstName: 'T', lastName: 'U', avatarUrl: null, deletedAt: null
  };
  verifyAccessToken.mockReturnValue({ userId: id, role, schoolId });
  prisma.user.findUnique.mockResolvedValue(u);
  return u;
}

function tok(id) { return `Bearer t-${id}`; }

const ROOM_ID  = 'room-a01-123';
const HOST_ID  = 'host-user-id';
const SA_ID    = 'super-admin-id';
const USER_ID  = 'regular-member-id';

const MOD_ID   = 'mod-member-id';

const BASE_ROOM = {
  id: ROOM_ID,
  hostId: HOST_ID,
  title: 'A-01 Test Room',
  status: 'LIVE',
  deletedAt: null,
  roomLevel: 2,
  privacy: 'PUBLIC',
};

const PRIVATE_ROOM = { ...BASE_ROOM, privacy: 'PRIVATE' };
const INVITE_ROOM  = { ...BASE_ROOM, privacy: 'INVITE_ONLY' };

function vrmRecord({ userId = USER_ID, role = 'MEMBER', status = 'PENDING', memberLevel = 1 }) {
  return {
    id: `vrm-${userId}`, roomId: ROOM_ID, userId,
    role, status, memberLevel,
    isBanned: false, isOnline: false,
    lastActiveAt: new Date(), joinedAt: new Date(), nickname: null,
    user: { id: userId, firstName: 'Reg', lastName: 'Ular', avatarUrl: null },
  };
}

function buildA01App() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/voice/:id/members', require('../routes/room-member.routes'));
  app.use('/api/v1/voice', require('../routes/voice.routes'));
  app.use((err, req, res, _next) => {
    res.status(err.status || err.statusCode || 500).json({ success: false, message: err.message });
  });
  return app;
}

let app;
beforeAll(() => { app = buildA01App(); });

beforeEach(() => {
  jest.clearAllMocks();
  require('../utils/redis').isRedisReady.mockReturnValue(false);
  require('../utils/redis').getCache.mockResolvedValue(null);
});

// ─────────────────────────────────────────────────────────────────────────────
// H-1: SA-RM-JOIN-01 — SUPER_ADMIN blocked on POST /members/join
// ─────────────────────────────────────────────────────────────────────────────
describe('A01-H1: SA guard on POST /members/join', () => {
  test('A01-H1-01: SUPER_ADMIN gets 403 on PUBLIC room join request', async () => {
    asUser(SA_ID, 'SUPER_ADMIN', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue(BASE_ROOM);
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .post(`/api/v1/voice/${ROOM_ID}/members/join`)
      .set('Authorization', tok(SA_ID));
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
    expect(res.body.message).toBe('Platform administrators cannot join voice rooms as participants.');
    expect(prisma.voiceRoomMember.create).not.toHaveBeenCalled();
  });

  test('A01-H1-02: SUPER_ADMIN gets 403 on PRIVATE room join request', async () => {
    asUser(SA_ID, 'SUPER_ADMIN', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue(PRIVATE_ROOM);
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .post(`/api/v1/voice/${ROOM_ID}/members/join`)
      .set('Authorization', tok(SA_ID));
    expect(res.status).toBe(403);
    expect(prisma.voiceRoomMember.create).not.toHaveBeenCalled();
  });

  test('A01-H1-03: regular MEMBER still knocks with 200/PENDING on PUBLIC room (no over-blocking)', async () => {
    asUser(USER_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue(BASE_ROOM);
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null);
    prisma.voiceRoomMember.count.mockResolvedValue(0);
    prisma.voiceRoomMember.create.mockResolvedValue(vrmRecord({ status: 'PENDING' }));
    const res = await request(app)
      .post(`/api/v1/voice/${ROOM_ID}/members/join`)
      .set('Authorization', tok(USER_ID));
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.status).toBe('PENDING');
    expect(res.body.data.role).toBe('MEMBER');
    expect(prisma.voiceRoomMember.create).toHaveBeenCalledTimes(1);
  });

  test('A01-H1-04: HOST auto-joins own room with 201/ACTIVE/OWNER (unchanged)', async () => {
    asUser(HOST_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue(BASE_ROOM);
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null);
    prisma.voiceRoomMember.count.mockResolvedValue(0);
    prisma.voiceRoomMember.create.mockResolvedValue(
      vrmRecord({ userId: HOST_ID, role: 'OWNER', status: 'ACTIVE' })
    );
    const res = await request(app)
      .post(`/api/v1/voice/${ROOM_ID}/members/join`)
      .set('Authorization', tok(HOST_ID));
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('ACTIVE');
    expect(res.body.data.role).toBe('OWNER');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// H-2: INVITE_ONLY gate in requestJoin — PRIVATE knock and PUBLIC open preserved
// ─────────────────────────────────────────────────────────────────────────────
describe('A01-H2: INVITE_ONLY privacy gate on POST /members/join', () => {
  test('A01-H2-01: INVITE_ONLY room — uninvited user gets 403 and no VRM create', async () => {
    asUser(USER_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue(INVITE_ROOM);
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .post(`/api/v1/voice/${ROOM_ID}/members/join`)
      .set('Authorization', tok(USER_ID));
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/invite-only/i);
    expect(prisma.voiceRoomMember.create).not.toHaveBeenCalled();
  });

  test('A01-H2-02: INVITE_ONLY room — pre-existing ACTIVE VRM gets 200 already-a-member', async () => {
    asUser(USER_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue(INVITE_ROOM);
    prisma.voiceRoomMember.findUnique.mockResolvedValue(
      vrmRecord({ status: 'ACTIVE' })
    );
    const res = await request(app)
      .post(`/api/v1/voice/${ROOM_ID}/members/join`)
      .set('Authorization', tok(USER_ID));
    expect(res.status).toBe(200);
    expect(res.body.message).toBe('Already a member');
    expect(res.body.data.status).toBe('ACTIVE');
    expect(prisma.voiceRoomMember.create).not.toHaveBeenCalled();
  });

  test('A01-H2-03: INVITE_ONLY room — host bypasses the gate with 201', async () => {
    asUser(HOST_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue(INVITE_ROOM);
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null);
    prisma.voiceRoomMember.count.mockResolvedValue(0);
    prisma.voiceRoomMember.create.mockResolvedValue(
      vrmRecord({ userId: HOST_ID, role: 'OWNER', status: 'ACTIVE' })
    );
    const res = await request(app)
      .post(`/api/v1/voice/${ROOM_ID}/members/join`)
      .set('Authorization', tok(HOST_ID));
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('ACTIVE');
  });

  test('A01-H2-04: PRIVATE room — uninvited knock still creates PENDING (Decision 1 preserved)', async () => {
    asUser(USER_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue(PRIVATE_ROOM);
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null);
    prisma.voiceRoomMember.count.mockResolvedValue(0);
    prisma.voiceRoomMember.create.mockResolvedValue(vrmRecord({ status: 'PENDING' }));
    const res = await request(app)
      .post(`/api/v1/voice/${ROOM_ID}/members/join`)
      .set('Authorization', tok(USER_ID));
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('PENDING');
    expect(prisma.voiceRoomMember.create).toHaveBeenCalledTimes(1);
  });

  test('A01-H2-05: PUBLIC room — uninvited knock unchanged (200/PENDING, Decision 3 preserved)', async () => {
    asUser(USER_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue(BASE_ROOM);
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null);
    prisma.voiceRoomMember.count.mockResolvedValue(0);
    prisma.voiceRoomMember.create.mockResolvedValue(vrmRecord({ status: 'PENDING' }));
    const res = await request(app)
      .post(`/api/v1/voice/${ROOM_ID}/members/join`)
      .set('Authorization', tok(USER_ID));
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('PENDING');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// M-4: listMembers privacy gate (GET /members)
// ─────────────────────────────────────────────────────────────────────────────
describe('A01-M4: privacy gate on GET /members (listMembers)', () => {
  beforeEach(() => {
    prisma.voiceRoomMember.findMany.mockResolvedValue([]);
    prisma.voiceRoomMember.count.mockResolvedValue(0);
  });

  test('A01-M4-01: PRIVATE room — non-member gets 403', async () => {
    asUser(USER_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue({ privacy: 'PRIVATE', hostId: HOST_ID });
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID}/members`)
      .set('Authorization', tok(USER_ID));
    expect(res.status).toBe(403);
    expect(res.body.message).toBe("You do not have access to this room's member list");
    expect(prisma.voiceRoomMember.findMany).not.toHaveBeenCalled();
  });

  test('A01-M4-02: PRIVATE room — PENDING member gets 403', async () => {
    asUser(USER_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue({ privacy: 'PRIVATE', hostId: HOST_ID });
    prisma.voiceRoomMember.findUnique.mockResolvedValue({ status: 'PENDING' });
    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID}/members`)
      .set('Authorization', tok(USER_ID));
    expect(res.status).toBe(403);
  });

  test('A01-M4-03: PRIVATE room — offline ACTIVE member (no active VoiceParticipant) gets 200', async () => {
    asUser(USER_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue({ privacy: 'PRIVATE', hostId: HOST_ID });
    prisma.voiceRoomMember.findUnique.mockResolvedValue({ status: 'ACTIVE' });
    // No active live participant — the gate must NOT depend on VoiceParticipant
    prisma.voiceParticipant.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID}/members`)
      .set('Authorization', tok(USER_ID));
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.data)).toBe(true);
  });

  test('A01-M4-04: PRIVATE room — host bypasses the gate (200)', async () => {
    asUser(HOST_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue({ privacy: 'PRIVATE', hostId: HOST_ID });
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID}/members`)
      .set('Authorization', tok(HOST_ID));
    expect(res.status).toBe(200);
  });

  test('A01-M4-05: PUBLIC room — non-member still gets 200 (unchanged)', async () => {
    asUser(USER_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue({ privacy: 'PUBLIC', hostId: HOST_ID });
    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID}/members`)
      .set('Authorization', tok(USER_ID));
    expect(res.status).toBe(200);
  });

  test('A01-M4-06: PRIVATE room — SUPER_ADMIN (non-member) gets 403', async () => {
    asUser(SA_ID, 'SUPER_ADMIN', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue({ privacy: 'PRIVATE', hostId: HOST_ID });
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID}/members`)
      .set('Authorization', tok(SA_ID));
    expect(res.status).toBe(403);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// M-5: getPendingRequests admin authorization (GET /members/pending)
// ─────────────────────────────────────────────────────────────────────────────
describe('A01-M5: authorization on GET /members/pending (getPendingRequests)', () => {
  beforeEach(() => {
    prisma.voiceRoom.findUnique.mockResolvedValue(PRIVATE_ROOM);
    prisma.voiceRoomMember.findMany.mockResolvedValue([]);
    prisma.voiceRoomMember.count.mockResolvedValue(0);
  });

  test('A01-M5-01: non-member gets 403', async () => {
    asUser(USER_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID}/members/pending`)
      .set('Authorization', tok(USER_ID));
    expect(res.status).toBe(403);
    expect(prisma.voiceRoomMember.findMany).not.toHaveBeenCalled();
  });

  test('A01-M5-02: plain ACTIVE MEMBER role gets 403', async () => {
    asUser(USER_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoomMember.findUnique.mockResolvedValue(
      vrmRecord({ status: 'ACTIVE', role: 'MEMBER' })
    );
    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID}/members/pending`)
      .set('Authorization', tok(USER_ID));
    expect(res.status).toBe(403);
  });

  test('A01-M5-03: PENDING member gets 403', async () => {
    asUser(USER_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoomMember.findUnique.mockResolvedValue(
      vrmRecord({ status: 'PENDING', role: 'MEMBER' })
    );
    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID}/members/pending`)
      .set('Authorization', tok(USER_ID));
    expect(res.status).toBe(403);
  });

  test('A01-M5-04: ACTIVE MODERATOR VRM gets 200', async () => {
    asUser(MOD_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoomMember.findUnique.mockResolvedValue(
      vrmRecord({ userId: MOD_ID, status: 'ACTIVE', role: 'MODERATOR' })
    );
    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID}/members/pending`)
      .set('Authorization', tok(MOD_ID));
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  test('A01-M5-05: room HOST (hostId bypass in authorizeRoomMemberAdmin) gets 200', async () => {
    asUser(HOST_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID}/members/pending`)
      .set('Authorization', tok(HOST_ID));
    expect(res.status).toBe(200);
  });

  test('A01-M5-06: SUPER_ADMIN gets 403 (implicit via authorizeRoomMemberAdmin)', async () => {
    asUser(SA_ID, 'SUPER_ADMIN', 'ACTIVE');
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID}/members/pending`)
      .set('Authorization', tok(SA_ID));
    expect(res.status).toBe(403);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// M-6: getRoomLevelStats privacy gate (GET /members/level-stats)
// ─────────────────────────────────────────────────────────────────────────────
describe('A01-M6: privacy gate on GET /members/level-stats (getRoomLevelStats)', () => {
  beforeEach(() => {
    prisma.voiceRoomMember.count.mockResolvedValue(0);
    prisma.voiceRoomMember.groupBy.mockResolvedValue([]);
  });

  test('A01-M6-01: PRIVATE room — non-member gets 403', async () => {
    asUser(USER_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue({
      roomLevel: 2, title: 'A-01 Test Room', hostId: HOST_ID, privacy: 'PRIVATE'
    });
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID}/members/level-stats`)
      .set('Authorization', tok(USER_ID));
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('Room statistics not available');
    expect(prisma.voiceRoomMember.groupBy).not.toHaveBeenCalled();
  });

  test('A01-M6-02: PRIVATE room — ACTIVE member gets 200', async () => {
    asUser(USER_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue({
      roomLevel: 2, title: 'A-01 Test Room', hostId: HOST_ID, privacy: 'PRIVATE'
    });
    prisma.voiceRoomMember.findUnique.mockResolvedValue({ status: 'ACTIVE' });
    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID}/members/level-stats`)
      .set('Authorization', tok(USER_ID));
    expect(res.status).toBe(200);
    expect(res.body.data.roomLevel).toBe(2);
    expect(typeof res.body.data.pendingCount).toBe('number');
  });

  test('A01-M6-03: PUBLIC room — non-member gets 200 (unchanged)', async () => {
    asUser(USER_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue({
      roomLevel: 2, title: 'A-01 Test Room', hostId: HOST_ID, privacy: 'PUBLIC'
    });
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID}/members/level-stats`)
      .set('Authorization', tok(USER_ID));
    expect(res.status).toBe(200);
  });

  test('A01-M6-04: PRIVATE room — SUPER_ADMIN gets 403', async () => {
    asUser(SA_ID, 'SUPER_ADMIN', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue({
      roomLevel: 2, title: 'A-01 Test Room', hostId: HOST_ID, privacy: 'PRIVATE'
    });
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID}/members/level-stats`)
      .set('Authorization', tok(SA_ID));
    expect(res.status).toBe(403);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// GAP-02: getMembershipStatus pendingCount authorization (GET /members/status)
// ─────────────────────────────────────────────────────────────────────────────
describe('A01-GAP02: pendingCount authorization on GET /members/status (getMembershipStatus)', () => {
  beforeEach(() => {
    // ACTIVE count = 4, PENDING count = 7
    prisma.voiceRoomMember.count.mockImplementation(({ where }) =>
      Promise.resolve(where && where.status === 'PENDING' ? 7 : 4));
  });

  test('A01-GAP02-01: PUBLIC room — non-member still receives pendingCount (unchanged)', async () => {
    asUser(USER_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue({
      roomLevel: 2, title: 'A-01 Test Room', hostId: HOST_ID, privacy: 'PUBLIC'
    });
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID}/members/status`)
      .set('Authorization', tok(USER_ID));
    expect(res.status).toBe(200);
    expect(res.body.data.pendingCount).toBe(7);
    // Per-user fields remain present and unchanged
    expect(res.body.data.isMember).toBe(false);
    expect(res.body.data.isPending).toBe(false);
    expect(res.body.data.isBlocked).toBe(false);
    expect(res.body.data.member).toBeNull();
    expect(res.body.data.roomLevel).toBe(2);
    expect(res.body.data.currentCount).toBe(4);
    expect(res.body.data.maxMembers).toBeDefined();
  });

  test('A01-GAP02-02: PRIVATE room — non-member gets pendingCount null', async () => {
    asUser(USER_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue({
      roomLevel: 2, title: 'A-01 Test Room', hostId: HOST_ID, privacy: 'PRIVATE'
    });
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID}/members/status`)
      .set('Authorization', tok(USER_ID));
    expect(res.status).toBe(200);
    expect(res.body.data.pendingCount).toBeNull();
    expect(res.body.data.currentCount).toBe(4);
  });

  test('A01-GAP02-03: PRIVATE room — PENDING member gets pendingCount null', async () => {
    asUser(USER_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue({
      roomLevel: 2, title: 'A-01 Test Room', hostId: HOST_ID, privacy: 'PRIVATE'
    });
    prisma.voiceRoomMember.findUnique.mockResolvedValue(
      vrmRecord({ status: 'PENDING', role: 'MEMBER' })
    );
    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID}/members/status`)
      .set('Authorization', tok(USER_ID));
    expect(res.status).toBe(200);
    expect(res.body.data.isPending).toBe(true);
    expect(res.body.data.pendingCount).toBeNull();
  });

  test('A01-GAP02-04: PRIVATE room — ACTIVE admin-role member receives pendingCount', async () => {
    asUser(MOD_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue({
      roomLevel: 2, title: 'A-01 Test Room', hostId: HOST_ID, privacy: 'PRIVATE'
    });
    prisma.voiceRoomMember.findUnique.mockResolvedValue(
      vrmRecord({ userId: MOD_ID, status: 'ACTIVE', role: 'ADMIN' })
    );
    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID}/members/status`)
      .set('Authorization', tok(MOD_ID));
    expect(res.status).toBe(200);
    expect(res.body.data.pendingCount).toBe(7);
  });

  test('A01-GAP02-05: PRIVATE room — host receives pendingCount', async () => {
    asUser(HOST_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue({
      roomLevel: 2, title: 'A-01 Test Room', hostId: HOST_ID, privacy: 'PRIVATE'
    });
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID}/members/status`)
      .set('Authorization', tok(HOST_ID));
    expect(res.status).toBe(200);
    expect(res.body.data.pendingCount).toBe(7);
  });

  test('A01-GAP02-06: PRIVATE room — SUPER_ADMIN gets pendingCount null', async () => {
    asUser(SA_ID, 'SUPER_ADMIN', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue({
      roomLevel: 2, title: 'A-01 Test Room', hostId: HOST_ID, privacy: 'PRIVATE'
    });
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID}/members/status`)
      .set('Authorization', tok(SA_ID));
    expect(res.status).toBe(200);
    expect(res.body.data.pendingCount).toBeNull();
  });

  test('A01-GAP02-07: nonexistent room — GET /members/status returns 404, consistent with listMembers/getRoomLevelStats', async () => {
    asUser(USER_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue(null);
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID}/members/status`)
      .set('Authorization', tok(USER_ID));
    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// P2002: duplicate-knock race in requestJoin
// ─────────────────────────────────────────────────────────────────────────────
describe('A01-P2002: requestJoin handles unique-constraint race on create', () => {
  test('A01-P2002-01: create rejecting with P2002 returns 200 already-pending with re-fetched record', async () => {
    asUser(USER_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue(BASE_ROOM);
    // First findUnique (existing check) → null; second (P2002 re-fetch) → record
    prisma.voiceRoomMember.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(vrmRecord({ status: 'PENDING' }));
    prisma.voiceRoomMember.count.mockResolvedValue(0);
    prisma.voiceRoomMember.create.mockRejectedValueOnce({ code: 'P2002' });
    const res = await request(app)
      .post(`/api/v1/voice/${ROOM_ID}/members/join`)
      .set('Authorization', tok(USER_ID));
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.message).toBe('Join request already pending');
    expect(res.body.data.status).toBe('PENDING');
    expect(prisma.voiceRoomMember.create).toHaveBeenCalledTimes(1);
  });

  test('A01-P2002-02: raced record flipped to ACTIVE returns 200 already-a-member (status-aware recovery)', async () => {
    asUser(USER_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue(BASE_ROOM);
    // First findUnique (existing check) → null; second (P2002 re-fetch) → ACTIVE record
    prisma.voiceRoomMember.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(vrmRecord({ status: 'ACTIVE', role: 'MEMBER' }));
    prisma.voiceRoomMember.count.mockResolvedValue(0);
    prisma.voiceRoomMember.create.mockRejectedValueOnce({ code: 'P2002' });
    const res = await request(app)
      .post(`/api/v1/voice/${ROOM_ID}/members/join`)
      .set('Authorization', tok(USER_ID));
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.message).toBe('Already a member');
    expect(res.body.data.status).toBe('ACTIVE');
  });

  test('A01-P2002-03: null re-fetch after P2002 propagates instead of fabricating a success payload', async () => {
    asUser(USER_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue(BASE_ROOM);
    // Existing check → null; P2002 re-fetch → also null (row vanished)
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null);
    prisma.voiceRoomMember.count.mockResolvedValue(0);
    prisma.voiceRoomMember.create.mockRejectedValueOnce({ code: 'P2002' });
    const res = await request(app)
      .post(`/api/v1/voice/${ROOM_ID}/members/join`)
      .set('Authorization', tok(USER_ID));
    expect(res.status).toBe(500);
    expect(res.body.success).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// H-3 regression: SA-VOICE-JOIN-01 guard on voice.routes POST /:id/join
// ─────────────────────────────────────────────────────────────────────────────
describe('A01-H3: regression — SA guard on POST /voice/:id/join (voice.routes.js)', () => {
  test('A01-H3-01: voice.routes.js still contains the SA-VOICE-JOIN-01 guard on POST /:id/join', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../routes/voice.routes.js'), 'utf8'
    );
    expect(src).toMatch(/SA-VOICE-JOIN-01/);
    const joinMatch = src.match(/router\.post\('\/:id\/join',[\s\S]*?\nrouter\.post\('\/:id\/leave'/);
    expect(joinMatch).not.toBeNull();
    const joinBlock = joinMatch[0];
    expect(joinBlock).toMatch(/req\.user\?\.role\s*===\s*['"]SUPER_ADMIN['"]/);
    expect(joinBlock).toMatch(/Platform administrators cannot join voice rooms as participants\./);
  });

  test('A01-H3-02: SUPER_ADMIN gets 403 on POST /api/v1/voice/:id/join', async () => {
    asUser(SA_ID, 'SUPER_ADMIN', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue(BASE_ROOM);
    prisma.voiceParticipant.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .post(`/api/v1/voice/${ROOM_ID}/join`)
      .set('Authorization', tok(SA_ID));
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/Platform administrators cannot join voice rooms as participants\./);
    expect(prisma.voiceRoomMember.create).not.toHaveBeenCalled();
    expect(prisma.voiceParticipant.create).not.toHaveBeenCalled();
    expect(prisma.voiceParticipant.upsert).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// GAP-01: inviteMember — POST /members/:userId/invite
// ─────────────────────────────────────────────────────────────────────────────
const INVITE_TARGET_ID = 'invite-target-user-id';

function inviteTarget(role) {
  return {
    id: INVITE_TARGET_ID, role: role || 'MEMBER', status: 'ACTIVE',
    firstName: 'Inv', lastName: 'Tee', avatarUrl: null, deletedAt: null
  };
}

function vrmInvited() {
  return {
    id: `vrm-${INVITE_TARGET_ID}`, roomId: ROOM_ID, userId: INVITE_TARGET_ID,
    role: 'MEMBER', status: 'ACTIVE', memberLevel: 1,
    isBanned: false, isOnline: false,
    lastActiveAt: new Date(), joinedAt: new Date(), nickname: null,
    user: { id: INVITE_TARGET_ID, firstName: 'Inv', lastName: 'Tee', avatarUrl: null },
  };
}

describe('GAP-01: POST /members/:userId/invite (inviteMember)', () => {
  beforeEach(() => {
    // Default: MOD_ID is an ACTIVE MODERATOR, INVITE_TARGET_ID is a regular MEMBER with no existing VRM
    prisma.voiceRoom.findUnique.mockResolvedValue(BASE_ROOM);
    prisma.voiceRoomMember.findUnique.mockImplementation(({ where }) => {
      if (where?.roomId_userId?.userId === MOD_ID) {
        return Promise.resolve({ id: 'vrm-mod', roomId: ROOM_ID, userId: MOD_ID, role: 'MODERATOR', status: 'ACTIVE', isBanned: false });
      }
      return Promise.resolve(null); // target has no existing VRM
    });
    prisma.user.findUnique.mockResolvedValue(inviteTarget());
    prisma.voiceRoomMember.count.mockResolvedValue(0);
    prisma.voiceRoomMember.create.mockResolvedValue(vrmInvited());
  });

  // ── Authorization ──────────────────────────────────────────────────────────
  test('GAP01-01: host can invite a user (201 ACTIVE record created)', async () => {
    asUser(HOST_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null); // no VRM for target
    const res = await request(app)
      .post(`/api/v1/voice/${ROOM_ID}/members/${INVITE_TARGET_ID}/invite`)
      .set('Authorization', tok(HOST_ID));
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.message).toBe('User invited successfully');
    expect(res.body.data.status).toBe('ACTIVE');
    expect(res.body.data.role).toBe('MEMBER');
    expect(prisma.voiceRoomMember.create).toHaveBeenCalledTimes(1);
  });

  test('GAP01-02: ACTIVE MODERATOR can invite (201)', async () => {
    asUser(MOD_ID, 'MEMBER', 'ACTIVE');
    const res = await request(app)
      .post(`/api/v1/voice/${ROOM_ID}/members/${INVITE_TARGET_ID}/invite`)
      .set('Authorization', tok(MOD_ID));
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('ACTIVE');
  });

  test('GAP01-03: non-member caller gets 403 (no admin role)', async () => {
    asUser(USER_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null); // USER_ID has no VRM
    const res = await request(app)
      .post(`/api/v1/voice/${ROOM_ID}/members/${INVITE_TARGET_ID}/invite`)
      .set('Authorization', tok(USER_ID));
    expect(res.status).toBe(403);
    expect(prisma.voiceRoomMember.create).not.toHaveBeenCalled();
  });

  test('GAP01-04: plain ACTIVE MEMBER caller gets 403 (insufficient role)', async () => {
    asUser(USER_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoomMember.findUnique.mockImplementation(({ where }) => {
      if (where?.roomId_userId?.userId === USER_ID) {
        return Promise.resolve({ id: 'vrm-user', roomId: ROOM_ID, userId: USER_ID, role: 'MEMBER', status: 'ACTIVE', isBanned: false });
      }
      return Promise.resolve(null);
    });
    const res = await request(app)
      .post(`/api/v1/voice/${ROOM_ID}/members/${INVITE_TARGET_ID}/invite`)
      .set('Authorization', tok(USER_ID));
    expect(res.status).toBe(403);
    expect(prisma.voiceRoomMember.create).not.toHaveBeenCalled();
  });

  // ── SA exclusion ───────────────────────────────────────────────────────────
  test('GAP01-05: cannot invite a SUPER_ADMIN (403 — SA symmetry)', async () => {
    asUser(HOST_ID, 'MEMBER', 'ACTIVE');
    // asUser sets user.findUnique → host; override for target lookup (second call)
    prisma.user.findUnique
      .mockResolvedValueOnce({ id: HOST_ID, role: 'MEMBER', status: 'ACTIVE', firstName: 'T', lastName: 'U', avatarUrl: null, deletedAt: null })
      .mockResolvedValueOnce(inviteTarget('SUPER_ADMIN'));
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .post(`/api/v1/voice/${ROOM_ID}/members/${INVITE_TARGET_ID}/invite`)
      .set('Authorization', tok(HOST_ID));
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/Platform administrators cannot be invited/);
    expect(prisma.voiceRoomMember.create).not.toHaveBeenCalled();
  });

  // ── Idempotency / conflict guards ──────────────────────────────────────────
  test('GAP01-06: target already ACTIVE → 409 (no duplicate)', async () => {
    asUser(HOST_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoomMember.findUnique.mockResolvedValue({ ...vrmInvited(), status: 'ACTIVE', isBanned: false });
    const res = await request(app)
      .post(`/api/v1/voice/${ROOM_ID}/members/${INVITE_TARGET_ID}/invite`)
      .set('Authorization', tok(HOST_ID));
    expect(res.status).toBe(409);
    expect(res.body.message).toBe('User is already a member');
    expect(prisma.voiceRoomMember.create).not.toHaveBeenCalled();
  });

  test('GAP01-07: target has PENDING request → 409 (use approve instead)', async () => {
    asUser(HOST_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoomMember.findUnique.mockResolvedValue({ ...vrmInvited(), status: 'PENDING', isBanned: false });
    const res = await request(app)
      .post(`/api/v1/voice/${ROOM_ID}/members/${INVITE_TARGET_ID}/invite`)
      .set('Authorization', tok(HOST_ID));
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/pending request/i);
    expect(prisma.voiceRoomMember.create).not.toHaveBeenCalled();
  });

  test('GAP01-08: target is blocked → 403 (cannot invite banned user)', async () => {
    asUser(HOST_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoomMember.findUnique.mockResolvedValue({ ...vrmInvited(), status: 'REMOVED', isBanned: true });
    const res = await request(app)
      .post(`/api/v1/voice/${ROOM_ID}/members/${INVITE_TARGET_ID}/invite`)
      .set('Authorization', tok(HOST_ID));
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('User is blocked from this room');
    expect(prisma.voiceRoomMember.create).not.toHaveBeenCalled();
  });

  test('GAP01-09: REMOVED member can be re-invited (201 — update path)', async () => {
    asUser(HOST_ID, 'MEMBER', 'ACTIVE');
    const removedVrm = { ...vrmInvited(), status: 'REMOVED', isBanned: false };
    prisma.voiceRoomMember.findUnique.mockResolvedValue(removedVrm);
    prisma.voiceRoomMember.update.mockResolvedValue(vrmInvited());
    const res = await request(app)
      .post(`/api/v1/voice/${ROOM_ID}/members/${INVITE_TARGET_ID}/invite`)
      .set('Authorization', tok(HOST_ID));
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('ACTIVE');
    expect(prisma.voiceRoomMember.update).toHaveBeenCalledTimes(1);
    expect(prisma.voiceRoomMember.create).not.toHaveBeenCalled();
  });

  // ── Capacity ───────────────────────────────────────────────────────────────
  test('GAP01-10: room at capacity returns 400', async () => {
    asUser(HOST_ID, 'MEMBER', 'ACTIVE');
    // asUser sets user.findUnique → host; second call in inviteMember is for target
    prisma.user.findUnique
      .mockResolvedValueOnce({ id: HOST_ID, role: 'MEMBER', status: 'ACTIVE', firstName: 'T', lastName: 'U', avatarUrl: null, deletedAt: null })
      .mockResolvedValueOnce(inviteTarget());
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null);
    // BASE_ROOM.roomLevel = 2 → capacity 1000; set count to 1000 to trigger capacity guard
    prisma.voiceRoomMember.count.mockResolvedValue(1000);
    const res = await request(app)
      .post(`/api/v1/voice/${ROOM_ID}/members/${INVITE_TARGET_ID}/invite`)
      .set('Authorization', tok(HOST_ID));
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/capacity/i);
    expect(prisma.voiceRoomMember.create).not.toHaveBeenCalled();
  });

  // ── INVITE_ONLY room — the primary use case ────────────────────────────────
  test('GAP01-11: host can invite into INVITE_ONLY room (201 — primary use case)', async () => {
    asUser(HOST_ID, 'MEMBER', 'ACTIVE');
    prisma.voiceRoom.findUnique.mockResolvedValue(INVITE_ROOM);
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .post(`/api/v1/voice/${ROOM_ID}/members/${INVITE_TARGET_ID}/invite`)
      .set('Authorization', tok(HOST_ID));
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('ACTIVE');
    expect(prisma.voiceRoomMember.create).toHaveBeenCalledTimes(1);
  });

  test('GAP01-12: target user not found returns 404', async () => {
    asUser(HOST_ID, 'MEMBER', 'ACTIVE');
    // asUser sets user.findUnique → host; second call in inviteMember is for target → null
    prisma.user.findUnique
      .mockResolvedValueOnce({ id: HOST_ID, role: 'MEMBER', status: 'ACTIVE', firstName: 'T', lastName: 'U', avatarUrl: null, deletedAt: null })
      .mockResolvedValueOnce(null);
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .post(`/api/v1/voice/${ROOM_ID}/members/${INVITE_TARGET_ID}/invite`)
      .set('Authorization', tok(HOST_ID));
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('User not found');
  });

  test('GAP01-13: SUPER_ADMIN caller (non-host, non-member) gets 403', async () => {
    asUser(SA_ID, 'SUPER_ADMIN', 'ACTIVE');
    prisma.voiceRoomMember.findUnique.mockResolvedValue(null); // SA has no VRM
    const res = await request(app)
      .post(`/api/v1/voice/${ROOM_ID}/members/${INVITE_TARGET_ID}/invite`)
      .set('Authorization', tok(SA_ID));
    expect(res.status).toBe(403);
    expect(prisma.voiceRoomMember.create).not.toHaveBeenCalled();
  });
});
