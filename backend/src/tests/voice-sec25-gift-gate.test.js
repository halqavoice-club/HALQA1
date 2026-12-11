'use strict';
/**
 * SEC-25: Gift Leaderboard / History / Top-Supporters Participation Gate
 * ─────────────────────────────────────────────────────────────────────────────
 * Verifies that the three gift-read endpoints are protected by
 * requireVoiceParticipant({ allowPublicRooms: true }):
 *
 *  - PRIVATE room: non-participant → 403, active participant → 200
 *  - PUBLIC  room: any authenticated user → 200 (no participation required)
 *  - Unauthenticated: → 401
 *  - Kicked/banned participant (isActive: false) → 403
 *
 * All DB calls are mocked; no live database needed.
 */

const request = require('supertest');
const express = require('express');

// ─── Mocks ────────────────────────────────────────────────────────────────────
jest.mock('../utils/prisma', () => ({
  voiceParticipant: { findUnique: jest.fn() },
  voiceRoom:        { findUnique: jest.fn() },
  $queryRawUnsafe:  jest.fn(),
}));

jest.mock('../utils/redis', () => ({
  isRedisReady: () => false,
  getCache:     jest.fn().mockResolvedValue(null),
  setCache:     jest.fn().mockResolvedValue(null),
  deleteCache:  jest.fn().mockResolvedValue(null),
}));

jest.mock('../sockets', () => ({
  getIo: jest.fn(() => ({ to: jest.fn().mockReturnThis(), emit: jest.fn() })),
}));

jest.mock('../utils/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));

// Silence ESM-only file-type import pulled in by voice routes
jest.mock('file-type', () => ({ fileTypeFromBuffer: jest.fn().mockResolvedValue(null) }), { virtual: true });

// Silence livekit-server-sdk
jest.mock('livekit-server-sdk', () => ({
  AccessToken: class {
    constructor() {}
    addGrant() {}
    async toJwt() { return 'mock.livekit.token'; }
  },
}));

// ─── Auth middleware mock — authenticate injects req.user; optionalAuth is a no-op ──
const AUTH_USER_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
jest.mock('../middleware/auth.middleware', () => ({
  authenticate: (req, _res, next) => {
    // Simulate JWT verification via Authorization header presence
    const hdr = req.headers && req.headers.authorization;
    if (!hdr || !hdr.startsWith('Bearer ')) {
      return _res.status(401).json({ success: false, message: 'No token provided' });
    }
    req.user = { id: AUTH_USER_ID, role: 'STUDENT', firstName: 'Test', lastName: 'User' };
    return next();
  },
  authorize:           (..._r) => (_q, _s, next) => next(),
  requireSchoolAccess: (_q, _s, next) => next(),
  optionalAuth:        (_q, _s, next) => next(),
  invalidateUserCache: jest.fn(),
  USER_SELECT:         {},
  VOICE_ROLES:         { HOST: 'HOST', MODERATOR: 'MODERATOR', SPEAKER: 'SPEAKER', AUDIENCE: 'AUDIENCE' },
}));

const prisma = require('../utils/prisma');

// ─── Fixtures ─────────────────────────────────────────────────────────────────
const ROOM_ID_PRIVATE = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
const ROOM_ID_PUBLIC  = 'cccccccc-cccc-4ccc-cccc-cccccccccccc';

const PRIVATE_ROOM = { id: ROOM_ID_PRIVATE, privacy: 'PRIVATE' };
const PUBLIC_ROOM  = { id: ROOM_ID_PUBLIC,  privacy: 'PUBLIC'  };

const ACTIVE_PARTICIPANT   = { userId: AUTH_USER_ID, roomId: ROOM_ID_PRIVATE, isActive: true,  role: 'AUDIENCE' };
const INACTIVE_PARTICIPANT = { userId: AUTH_USER_ID, roomId: ROOM_ID_PRIVATE, isActive: false, role: 'AUDIENCE' };

// Mock controller responses — the real controllers aren't what we're testing here
jest.mock('../controllers/gift.controller', () => ({
  sendGift:         jest.fn((_q, res) => res.status(201).json({ success: true })),
  sendGiftToAll:    jest.fn((_q, res) => res.status(201).json({ success: true })),
  getRoomLeaderboard: jest.fn((_q, res) => res.status(200).json({ success: true, data: [] })),
  getRoomGiftHistory: jest.fn((_q, res) => res.status(200).json({ success: true, data: [] })),
  getTopSupporters:   jest.fn((_q, res) => res.status(200).json({ success: true, data: [] })),
  getMyStats:         jest.fn((_q, res) => res.status(200).json({ success: true })),
  getLeaderboard:     jest.fn((_q, res) => res.status(200).json({ success: true })),
}));

// ─── App builder ──────────────────────────────────────────────────────────────
function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/voice', require('../routes/voice.routes'));
  // Minimal error handler
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ success: false, message: err.message || 'Internal error' });
  });
  return app;
}

// ─── Helper: set up prisma mocks for a given scenario ────────────────────────
function setupMocks({ roomPrivacy, participant }) {
  // voiceRoom.findUnique — called only when allowPublicRooms: true
  prisma.voiceRoom.findUnique.mockResolvedValue(
    roomPrivacy === 'PUBLIC' ? PUBLIC_ROOM : PRIVATE_ROOM
  );
  // voiceParticipant.findUnique — called when room is not PUBLIC
  prisma.voiceParticipant.findUnique.mockResolvedValue(participant || null);
}

// ─── Tests ────────────────────────────────────────────────────────────────────
describe('SEC-25: Gift endpoint participation gate', () => {
  let app;

  beforeAll(() => {
    app = buildApp();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  // ── PRIVATE room — non-participant ─────────────────────────────────────────

  test('T1: PRIVATE room — non-participant → GET /gifts/leaderboard → 403', async () => {
    setupMocks({ roomPrivacy: 'PRIVATE', participant: null });

    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID_PRIVATE}/gifts/leaderboard`)
      .set('Authorization', 'Bearer valid.token');

    expect(res.status).toBe(403);
  });

  test('T2: PRIVATE room — active participant → GET /gifts/leaderboard → 200', async () => {
    setupMocks({ roomPrivacy: 'PRIVATE', participant: ACTIVE_PARTICIPANT });

    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID_PRIVATE}/gifts/leaderboard`)
      .set('Authorization', 'Bearer valid.token');

    expect(res.status).toBe(200);
  });

  test('T3: PRIVATE room — non-participant → GET /gifts/history → 403', async () => {
    setupMocks({ roomPrivacy: 'PRIVATE', participant: null });

    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID_PRIVATE}/gifts/history`)
      .set('Authorization', 'Bearer valid.token');

    expect(res.status).toBe(403);
  });

  test('T4: PRIVATE room — active participant → GET /gifts/history → 200', async () => {
    setupMocks({ roomPrivacy: 'PRIVATE', participant: ACTIVE_PARTICIPANT });

    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID_PRIVATE}/gifts/history`)
      .set('Authorization', 'Bearer valid.token');

    expect(res.status).toBe(200);
  });

  test('T5: PRIVATE room — non-participant → GET /gifts/top-supporters → 403', async () => {
    setupMocks({ roomPrivacy: 'PRIVATE', participant: null });

    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID_PRIVATE}/gifts/top-supporters`)
      .set('Authorization', 'Bearer valid.token');

    expect(res.status).toBe(403);
  });

  test('T6: PRIVATE room — active participant → GET /gifts/top-supporters → 200', async () => {
    setupMocks({ roomPrivacy: 'PRIVATE', participant: ACTIVE_PARTICIPANT });

    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID_PRIVATE}/gifts/top-supporters`)
      .set('Authorization', 'Bearer valid.token');

    expect(res.status).toBe(200);
  });

  // ── PUBLIC room — any authenticated user ───────────────────────────────────

  test('T7: PUBLIC room — non-participant authenticated user → GET /gifts/leaderboard → 200', async () => {
    setupMocks({ roomPrivacy: 'PUBLIC', participant: null });

    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID_PUBLIC}/gifts/leaderboard`)
      .set('Authorization', 'Bearer valid.token');

    expect(res.status).toBe(200);
  });

  test('T8: PUBLIC room — non-participant → GET /gifts/history → 200', async () => {
    setupMocks({ roomPrivacy: 'PUBLIC', participant: null });

    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID_PUBLIC}/gifts/history`)
      .set('Authorization', 'Bearer valid.token');

    expect(res.status).toBe(200);
  });

  // ── Unauthenticated ────────────────────────────────────────────────────────

  test('T9: Unauthenticated user → GET /gifts/leaderboard → 401', async () => {
    // No Authorization header
    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID_PRIVATE}/gifts/leaderboard`);

    expect(res.status).toBe(401);
  });

  // ── Kicked / banned participant ────────────────────────────────────────────

  test('T10: PRIVATE room — kicked/banned participant (isActive: false) → GET /gifts/leaderboard → 403', async () => {
    setupMocks({ roomPrivacy: 'PRIVATE', participant: INACTIVE_PARTICIPANT });

    const res = await request(app)
      .get(`/api/v1/voice/${ROOM_ID_PRIVATE}/gifts/leaderboard`)
      .set('Authorization', 'Bearer valid.token');

    expect(res.status).toBe(403);
  });
});
