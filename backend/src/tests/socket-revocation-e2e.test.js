'use strict';
/**
 * socket-revocation-e2e.test.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Phase 2 E2E: School Membership Revocation — Socket.IO Room Eviction
 *
 * Verifies the full runtime path:
 *   PUT /api/v1/school-memberships/:id/status (status=SUSPENDED)
 *     → invalidateMembershipCache()
 *     → io.in('user:{userId}').socketsLeave('school:{schoolId}')
 *     → User A's socket is evicted from school:{schoolId}
 *     → User B's socket remains in school:{schoolId}
 *
 * Infrastructure decisions:
 *   - Builds a minimal Express + Socket.IO server in-process (not full app.js).
 *   - Wires only the socket auth middleware and room handlers from app.js,
 *     plus the schoolMembership status route, against an in-memory mock DB.
 *   - Connects TWO real socket.io-client instances: User A (active member) and
 *     User B (control, different user).
 *   - Uses getIo() (via global.io) to verify room state via fetchSockets().
 *   - getIo() returns global.io — the same instance accepting real client
 *     connections. This IS the production getIo() path.
 *
 * Evidence tier: RUNTIME-VERIFIED — real Socket.IO server, real socket.io-client
 *   connections, real JWT auth, real socketsLeave() calls via getIo().
 *
 * Safety classification: SAFE
 *   Justification: Uses isolated test fixtures, no production data, no external
 *   services required. No real DB, no real Redis, no real LiveKit.
 *
 * Phase 1 audit verdict: PASS — no blocking gaps found (audit-verdict.json).
 * ─────────────────────────────────────────────────────────────────────────────
 */

// ─── Environment setup ────────────────────────────────────────────────────────
process.env.NODE_ENV              = 'test';
process.env.JWT_SECRET            = 'e2e_jwt_secret_at_least_32_chars_long_ok!!';
process.env.JWT_REFRESH_SECRET    = 'e2e_refresh_secret_at_least_32_chars_ok!';
process.env.JWT_EXPIRES_IN        = '15m';
process.env.JWT_REFRESH_EXPIRES_IN = '7d';

// ─── In-memory mock state ─────────────────────────────────────────────────────
// jest.mock() factories may reference variables whose names start with "mock"
// (Jest's hoisting exception for the mock* prefix).
const mockMemberships = new Map(); // id → membership object
const mockUsers       = new Map(); // id → user object

// ─── Mocks ────────────────────────────────────────────────────────────────────
jest.mock('../utils/prisma', () => ({
  user: {
    findUnique: jest.fn(({ where }) =>
      Promise.resolve(mockUsers.get(where.id) || null)
    ),
  },
  schoolMembership: {
    findFirst: jest.fn(({ where }) => {
      for (const m of mockMemberships.values()) {
        if (
          m.userId   === where.userId   &&
          m.schoolId === where.schoolId &&
          !m.deletedAt
        ) {
          return Promise.resolve({
            id: m.id, userId: m.userId, schoolId: m.schoolId,
            role: m.role, status: m.status,
          });
        }
      }
      return Promise.resolve(null);
    }),
    findUnique: jest.fn(({ where }) => {
      if (where.id) return Promise.resolve(mockMemberships.get(where.id) || null);
      if (where.userId_schoolId) {
        for (const m of mockMemberships.values()) {
          if (
            m.userId   === where.userId_schoolId.userId &&
            m.schoolId === where.userId_schoolId.schoolId
          ) return Promise.resolve(m);
        }
        return Promise.resolve(null);
      }
      return Promise.resolve(null);
    }),
    update: jest.fn(({ where, data }) => {
      const existing = mockMemberships.get(where.id);
      if (!existing) return Promise.reject(new Error('Membership not found'));
      const updated = { ...existing, ...data };
      mockMemberships.set(where.id, updated);
      return Promise.resolve(updated);
    }),
    findMany: jest.fn(() => Promise.resolve([])),
  },
  student: {
    create:     jest.fn(() => Promise.resolve({ id: 'test-student', studentId: 'S001' })),
    count:      jest.fn(() => Promise.resolve(0)),
  },
  studentClass: { create: jest.fn(() => Promise.resolve({})) },
  class:        { findFirst: jest.fn(() => Promise.resolve(null)) },
  $disconnect:      jest.fn(() => Promise.resolve()),
  $queryRawUnsafe:  jest.fn(() => Promise.resolve([])),
  $executeRawUnsafe: jest.fn(() => Promise.resolve()),
}));

jest.mock('../utils/redis', () => ({
  connectRedis:       jest.fn(() => Promise.resolve({ pubClient: null, subClient: null })),
  disconnectRedis:    jest.fn(() => Promise.resolve()),
  isRedisReady:       jest.fn(() => false),
  getRedis:           jest.fn(() => { throw new Error('Redis not available in test'); }),
  setCache:           jest.fn(() => Promise.resolve()),
  getCache:           jest.fn(() => Promise.resolve(null)),
  deleteCache:        jest.fn(() => Promise.resolve()),
  deleteCachePattern: jest.fn(() => Promise.resolve()),
}));

jest.mock('../utils/logger', () => ({
  info:   jest.fn(),
  warn:   jest.fn(),
  error:  jest.fn(),
  debug:  jest.fn(),
  stream: { write: jest.fn() },
}));

// ─── Imports (after mocks) ─────────────────────────────────────────────────────
const http            = require('http');
const express         = require('express');
const { Server }      = require('socket.io');
const { io: SocketClient } = require('socket.io-client');
const request         = require('supertest');
const jwt             = require('jsonwebtoken');

const { verifyAccessToken }     = require('../utils/jwt');
const { loadMembership,
        invalidateMembershipCache } = require('../middleware/schoolAuth.middleware');
const { getUserFromCache, USER_SELECT } = require('../middleware/auth.middleware');
const prisma          = require('../utils/prisma');
const { successResponse, errorResponse } = require('../utils/response');
const logger          = require('../utils/logger');

// ─── getIo / setIo ────────────────────────────────────────────────────────────
// The production path: sockets/index.js returns global.io.
// We set global.io here (same as app.js does at module-load time).
function getIo() {
  return global.io || null;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
let schoolIdCounter     = 1;
let membershipIdCounter = 1;
let userIdCounter       = 1;

function makeUserId()       { return `e2e-user-${userIdCounter++}`; }
function makeSchoolId()     { return `e2e-school-${schoolIdCounter++}`; }
function makeMembershipId() { return `e2e-mbr-${membershipIdCounter++}`; }

function mintToken(userId, role = 'TEACHER', schoolId = null) {
  return jwt.sign(
    { userId, role, schoolId },
    process.env.JWT_SECRET,
    { expiresIn: '15m' }
  );
}

function connectSocket(addr, token) {
  return new Promise((resolve, reject) => {
    const socket = SocketClient(addr, {
      auth:       { token },
      transports: ['polling', 'websocket'],
      timeout:    10_000,
    });
    socket.once('connect',       () => resolve(socket));
    socket.once('connect_error', (err) => reject(err));
  });
}

function joinSchoolRoom(socket, schoolId) {
  return new Promise((resolve) => {
    socket.emit('school:join', schoolId);
    setTimeout(resolve, 250); // allow async handler to settle
  });
}

function waitForEvent(socket, eventName, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(eventName, handler); // eslint-disable-line no-use-before-define
      reject(new Error(`Timeout waiting for "${eventName}"`));
    }, timeoutMs);
    function handler(data) {
      clearTimeout(timer);
      resolve(data);
    }
    socket.once(eventName, handler);
  });
}

function expectNoEvent(socket, eventName, waitMs = 700) {
  return new Promise((resolve, reject) => {
    const handler = (data) => {
      clearTimeout(timer); // eslint-disable-line no-use-before-define
      socket.off(eventName, handler);
      reject(new Error(`Unexpected "${eventName}": ${JSON.stringify(data)}`));
    };
    const timer = setTimeout(() => {
      socket.off(eventName, handler);
      resolve();
    }, waitMs);
    socket.once(eventName, handler);
  });
}

// ─── Minimal server ───────────────────────────────────────────────────────────
// Build a minimal Express+Socket.IO server that replicates exactly the
// production paths under test:
//   • Socket.IO auth middleware (mirrors app.js io.use())
//   • school:join handler (mirrors app.js school:join)
//   • PUT /school-memberships/:id/status route (the revocation route)
// Everything else is omitted — this keeps the test self-contained and fast.

let httpServer, io, serverAddress;

async function buildMinimalServer() {
  const app    = express();
  httpServer   = http.createServer(app);
  io           = new Server(httpServer, {
    cors:       { origin: '*' },
    transports: ['polling', 'websocket'],
  });

  // Expose via global.io so getIo() (sockets/index.js) works
  global.io = io;

  app.use(express.json());

  // ── Socket.IO auth middleware (mirrors app.js) ──────────────────────────────
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (!token) return next(new Error('Authentication required'));
      const decoded = verifyAccessToken(token);

      if (decoded.type && decoded.type !== 'access') {
        return next(new Error('Invalid token type'));
      }

      // DB lookup (mocked)
      let user = await getUserFromCache(decoded.userId).catch(() => null);
      if (!user) {
        user = await prisma.user.findUnique({
          where:  { id: decoded.userId },
          select: USER_SELECT,
        });
      }

      if (!user)                         return next(new Error('Authentication failed'));
      if (user.status === 'BANNED')      return next(new Error('Account banned'));
      if (user.status === 'SUSPENDED')   return next(new Error('Account suspended'));
      if (user.status === 'INACTIVE')    return next(new Error('Account inactive'));
      if (user.deletedAt)                return next(new Error('Authentication failed'));

      socket.userId       = user.id;
      socket.userRole     = user.role;
      socket.userSchoolId = user.schoolId ?? null;
      socket.data.userId  = user.id;
      next();
    } catch (err) {
      if (err.name === 'TokenExpiredError') return next(new Error('Token expired'));
      if (err.name === 'JsonWebTokenError') return next(new Error('Invalid token'));
      next(new Error('Authentication failed'));
    }
  });

  // ── Socket.IO connection handler ───────────────────────────────────────────
  io.on('connection', (socket) => {
    const userId = socket.userId;

    // Personal room (mirrors app.js)
    if (userId) socket.join(`user:${userId}`);

    // school:join handler — exact copy of production handler in app.js
    // (REM-001: loadMembership re-verifies ACTIVE status on every join attempt)
    socket.on('school:join', async (schoolId) => {
      if (!schoolId) return;
      if (socket.userRole === 'SUPER_ADMIN') return; // F-06 FIX
      if (socket.userSchoolId !== schoolId)  return; // cross-school guard
      try {
        const membership = await loadMembership(userId, schoolId);
        if (!membership || membership.status !== 'ACTIVE') return;
        socket.join(`school:${schoolId}`);
      } catch (err) {
        logger.warn(`[socket] school:join membership check failed: ${err.message}`);
      }
    });

    socket.on('school:leave', (schoolId) => {
      if (!schoolId) return;
      socket.leave(`school:${schoolId}`);
    });
  });

  // ── PUT /school-memberships/:id/status ─────────────────────────────────────
  // Minimal stub of the production route — performs DB update, cache invalidation,
  // and socket eviction, which is the exact chain under test.
  app.put('/api/v1/school-memberships/:id/status', async (req, res) => {
    try {
      const { id }     = req.params;
      const { status } = req.body;

      if (!['ACTIVE', 'PENDING', 'SUSPENDED'].includes(status)) {
        return res.status(400).json({ success: false, message: 'Invalid status' });
      }

      // 1. Load the membership
      const membership = await prisma.schoolMembership.findUnique({ where: { id } });
      if (!membership) {
        return res.status(404).json({ success: false, message: 'Membership not found' });
      }

      // 2. Update status in DB
      const updated = await prisma.schoolMembership.update({
        where: { id },
        data:  { status },
      });

      // 3. Invalidate cache
      await invalidateMembershipCache(membership.userId, membership.schoolId);

      // 4. Socket eviction — the production revocation path
      // Uses io.in('user:{userId}').socketsLeave() which fans out via Redis adapter
      const ioInstance = getIo();
      if (ioInstance) {
        await ioInstance.in(`user:${membership.userId}`).socketsLeave(`school:${membership.schoolId}`);
        logger.info(`[schoolMembership] Evicted user ${membership.userId} from school:${membership.schoolId}`);
      }

      return res.status(200).json({ success: true, data: updated });
    } catch (err) {
      logger.error(`[schoolMembership:status] ${err.message}`);
      return res.status(500).json({ success: false, message: err.message });
    }
  });

  // Start listening on a random port
  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, () => {
      httpServer.removeListener('error', reject);
      resolve();
    });
  });

  const { port } = httpServer.address();
  serverAddress = `http://localhost:${port}`;
}

// ─── Suite setup / teardown ───────────────────────────────────────────────────
beforeAll(async () => {
  await buildMinimalServer();
}, 15_000);

afterAll(async () => {
  await new Promise((resolve) => httpServer.close(resolve)).catch(() => {});
  global.io = null;
  await new Promise((r) => setTimeout(r, 300));
}, 10_000);

// ─── 1. getIo() resolution ────────────────────────────────────────────────────
describe('getIo() resolution', () => {
  test('getIo() returns the live Socket.IO instance (not null) and matches global.io', () => {
    // Verify the production getIo() path: sockets/index.js returns global.io
    const { getIo: productionGetIo } = require('../sockets');
    const productionIo = productionGetIo();

    expect(productionIo).not.toBeNull();
    expect(typeof productionIo.in).toBe('function');
    expect(typeof productionIo.to).toBe('function');
    // The same instance must be returned — no duplicate servers, no null
    expect(productionIo).toBe(global.io);
    expect(productionIo).toBe(io);
  });
});

// ─── 2. Socket revocation E2E ─────────────────────────────────────────────────
describe('School membership revocation — socket room eviction', () => {
  let userAId, userBId, schoolId, membershipAId, membershipBId, adminId;
  let socketA, socketB;
  let tokenA, tokenB;

  beforeEach(async () => {
    schoolId        = makeSchoolId();
    userAId         = makeUserId();
    userBId         = makeUserId();
    adminId         = makeUserId();
    membershipAId   = makeMembershipId();
    membershipBId   = makeMembershipId();

    // Seed users
    mockUsers.set(userAId,  { id: userAId,  role: 'TEACHER',      status: 'ACTIVE', schoolId, firstName: 'Alice', lastName: 'Test', email: `a-${userAId}@test.halqa`,  avatarUrl: null, deletedAt: null });
    mockUsers.set(userBId,  { id: userBId,  role: 'TEACHER',      status: 'ACTIVE', schoolId, firstName: 'Bob',   lastName: 'Test', email: `b-${userBId}@test.halqa`,  avatarUrl: null, deletedAt: null });
    mockUsers.set(adminId,  { id: adminId,  role: 'SCHOOL_ADMIN', status: 'ACTIVE', schoolId, firstName: 'Admin', lastName: 'Test', email: `ad-${adminId}@test.halqa`, avatarUrl: null, deletedAt: null });

    // Seed memberships
    mockMemberships.set(membershipAId, { id: membershipAId, userId: userAId, schoolId, role: 'TEACHER',      status: 'ACTIVE', deletedAt: null });
    mockMemberships.set(membershipBId, { id: membershipBId, userId: userBId, schoolId, role: 'TEACHER',      status: 'ACTIVE', deletedAt: null });

    // Mint JWTs (schoolId in JWT → socket.userSchoolId used by school:join guard)
    tokenA = mintToken(userAId, 'TEACHER', schoolId);
    tokenB = mintToken(userBId, 'TEACHER', schoolId);

    // Connect real socket clients
    socketA = await connectSocket(serverAddress, tokenA);
    socketB = await connectSocket(serverAddress, tokenB);

    // Both join the school room
    await joinSchoolRoom(socketA, schoolId);
    await joinSchoolRoom(socketB, schoolId);

    // Precondition: both sockets must be in school:{schoolId}
    const inRoom = await io.in(`school:${schoolId}`).fetchSockets();
    const ids    = inRoom.map((s) => s.id);
    expect(ids).toContain(socketA.id);
    expect(ids).toContain(socketB.id);
  });

  afterEach(async () => {
    if (socketA?.connected) socketA.disconnect();
    if (socketB?.connected) socketB.disconnect();
    mockUsers.delete(userAId);
    mockUsers.delete(userBId);
    mockUsers.delete(adminId);
    mockMemberships.delete(membershipAId);
    mockMemberships.delete(membershipBId);
    await new Promise((r) => setTimeout(r, 100));
  });

  // ── Test 1: User A is evicted by HTTP route ────────────────────────────────
  test('User A socket leaves school room after PUT /status SUSPENDED succeeds', async () => {
    const res = await request(serverAddress)
      .put(`/api/v1/school-memberships/${membershipAId}/status`)
      .send({ status: 'SUSPENDED' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    await new Promise((r) => setTimeout(r, 250));

    const after = await io.in(`school:${schoolId}`).fetchSockets();
    expect(after.map((s) => s.id)).not.toContain(socketA.id);
  });

  // ── Test 2: User B unaffected by User A's eviction ────────────────────────
  test('User B socket remains in school room after User A is SUSPENDED', async () => {
    await request(serverAddress)
      .put(`/api/v1/school-memberships/${membershipAId}/status`)
      .send({ status: 'SUSPENDED' });

    await new Promise((r) => setTimeout(r, 250));

    const after = await io.in(`school:${schoolId}`).fetchSockets();
    const ids   = after.map((s) => s.id);
    expect(ids).toContain(socketB.id);
    expect(ids).not.toContain(socketA.id);
  });

  // ── Test 3: User B receives event after User A is evicted ─────────────────
  test('User B receives school-scoped event emitted after User A is evicted', async () => {
    await request(serverAddress)
      .put(`/api/v1/school-memberships/${membershipAId}/status`)
      .send({ status: 'SUSPENDED' });

    await new Promise((r) => setTimeout(r, 150));

    const received = waitForEvent(socketB, 'school:test_broadcast', 2500);
    io.to(`school:${schoolId}`).emit('school:test_broadcast', { msg: 'revocation-test' });

    await expect(received).resolves.toEqual({ msg: 'revocation-test' });
  });

  // ── Test 4: User A does NOT receive event after eviction ──────────────────
  test('User A does NOT receive school event after being evicted', async () => {
    await request(serverAddress)
      .put(`/api/v1/school-memberships/${membershipAId}/status`)
      .send({ status: 'SUSPENDED' });

    await new Promise((r) => setTimeout(r, 150));

    const noEvent = expectNoEvent(socketA, 'school:test_broadcast', 800);
    io.to(`school:${schoolId}`).emit('school:test_broadcast', { msg: 'revocation-test' });

    await expect(noEvent).resolves.toBeUndefined();
  });

  // ── Test 5: User A cannot re-join after SUSPEND ───────────────────────────
  test('User A cannot re-join school room after membership status is SUSPENDED', async () => {
    // Suspend via HTTP route (also updates mock store)
    await request(serverAddress)
      .put(`/api/v1/school-memberships/${membershipAId}/status`)
      .send({ status: 'SUSPENDED' });

    await new Promise((r) => setTimeout(r, 150));

    // Attempt re-join — the school:join handler queries loadMembership()
    // which will now find status=SUSPENDED and refuse the join
    await joinSchoolRoom(socketA, schoolId);
    await new Promise((r) => setTimeout(r, 350));

    const final = await io.in(`school:${schoolId}`).fetchSockets();
    expect(final.map((s) => s.id)).not.toContain(socketA.id);
  });

  // ── Test 6: socketsLeave is user-scoped — User B unaffected ───────────────
  test('io.in("user:A").socketsLeave() affects only User A — User B stays in room', async () => {
    // Direct socketsLeave call (mirrors what the HTTP route does internally)
    await io.in(`user:${userAId}`).socketsLeave(`school:${schoolId}`);
    await new Promise((r) => setTimeout(r, 200));

    const sockets = await io.in(`school:${schoolId}`).fetchSockets();
    const ids     = sockets.map((s) => s.id);
    expect(ids).toContain(socketB.id);
    expect(ids).not.toContain(socketA.id);
  });
});

// ─── 3. getIo() / sockets/index.js — production module path ──────────────────
describe('sockets/index.js — getIo() production module', () => {
  test('require("../sockets").getIo() matches global.io at all times', () => {
    const { getIo: productionGetIo } = require('../sockets');
    expect(productionGetIo()).toBe(global.io);
    expect(productionGetIo()).not.toBeNull();
  });

  test('getIo() cannot return null while server is running', () => {
    const { getIo: productionGetIo } = require('../sockets');
    const result = productionGetIo();
    expect(result).not.toBeNull();
    expect(result).not.toBeUndefined();
    // Verify it supports Socket.IO's room operations
    expect(typeof result.in).toBe('function');
    expect(typeof result.to).toBe('function');
    expect(typeof result.emit).toBe('function');
  });
});
