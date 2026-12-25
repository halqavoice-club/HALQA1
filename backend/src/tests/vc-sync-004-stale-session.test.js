'use strict';
/**
 * VC-SYNC-004 — Stale-session worker: read-only observability contract
 * ─────────────────────────────────────────────────────────────────────────────
 * Verifies that voice-stale-session.worker.js is read-only: it performs no
 * participant lifecycle mutations, emits no socket events, and logs aggregate
 * counters only (no PII).
 *
 * All tests are pure unit tests — no real DB, Redis, network, or Socket.IO.
 * Prisma and the sockets module are fully mocked.
 *
 * Test matrix:
 *   T1. 89-min active participant → candidate SELECT runs, zero writes
 *   T2. 91-min active SPEAKER, socket absent → zero writes, zero emits
 *   T3. 91-min active participant, socket IN room → still zero writes
 *   T5. getIo() returns null → zero writes (conservative irrelevant — no eviction)
 *   T6. fetchSockets() throws → zero writes
 *   T7. Multiple participants same room → zero writes regardless of socket state
 *
 * T4 (force-stale suite) is intentionally absent — the force-stale code path
 * no longer exists in the worker.
 * ─────────────────────────────────────────────────────────────────────────────
 */

// ─── Mock BullMQ ─────────────────────────────────────────────────────────────
jest.mock('bullmq', () => ({
  Worker: jest.fn().mockImplementation((_name, fn) => {
    require('bullmq').Worker._lastProcessor = fn;
    return { on: jest.fn() };
  }),
}));

// ─── Mock logger ─────────────────────────────────────────────────────────────
jest.mock('../utils/logger', () => ({
  debug: jest.fn(),
  info:  jest.fn(),
  warn:  jest.fn(),
  error: jest.fn(),
}));

// ─── Mock Prisma ─────────────────────────────────────────────────────────────
jest.mock('../utils/prisma', () => ({
  voiceParticipant: {
    findMany:    jest.fn(),
    updateMany:  jest.fn(),
    update:      jest.fn(),
    create:      jest.fn(),
    createMany:  jest.fn(),
    upsert:      jest.fn(),
    delete:      jest.fn(),
    deleteMany:  jest.fn(),
    count:       jest.fn(),
  },
  voiceRoomMember: {
    update:      jest.fn(),
    updateMany:  jest.fn(),
    create:      jest.fn(),
  },
  voiceRoom: {
    update:      jest.fn(),
    updateMany:  jest.fn(),
  },
  $queryRaw:    jest.fn(),
  $executeRaw:  jest.fn(),
}));

// ─── Mock sockets (must not be required by worker after Change 1) ────────────
jest.mock('../sockets', () => ({
  getIo: jest.fn(),
}));

// ─── Resolve mocked modules ──────────────────────────────────────────────────
const { Worker: BullMQWorker } = require('bullmq');
const prisma                   = require('../utils/prisma');
const logger                   = require('../utils/logger');

// ─── Load and invoke the worker factory ──────────────────────────────────────
const { createVoiceStaleSessionWorker, runStaleSweep } = require('../workers/voice-stale-session.worker');
createVoiceStaleSessionWorker({ host: 'localhost', port: 6379 });

// ─── Helpers ─────────────────────────────────────────────────────────────────
function makeParticipant({
  userId     = 'user-1',
  roomId     = 'room-abc',
  joinedMsAgo,
  role       = 'AUDIENCE',
  seatNumber = null,
} = {}) {
  const joinedAt = new Date(Date.now() - joinedMsAgo);
  return {
    userId,
    role,
    seatNumber,
    joinedAt,
    room: { id: roomId, hostId: 'host-1', status: 'ACTIVE' },
    user: { id: userId },
  };
}

function makeIo(socketsInRoom = []) {
  const mockEmit = jest.fn();
  const mockTo   = jest.fn().mockReturnValue({ emit: mockEmit });
  return {
    in: jest.fn().mockReturnValue({
      fetchSockets: jest.fn().mockResolvedValue(socketsInRoom),
    }),
    to:        mockTo,
    emit:      mockEmit,
    _mockEmit: mockEmit,
    _mockTo:   mockTo,
  };
}

// Assert every write method was never called
function assertZeroWrites() {
  expect(prisma.voiceParticipant.update).not.toHaveBeenCalled();
  expect(prisma.voiceParticipant.updateMany).not.toHaveBeenCalled();
  expect(prisma.voiceParticipant.create).not.toHaveBeenCalled();
  expect(prisma.voiceParticipant.createMany).not.toHaveBeenCalled();
  expect(prisma.voiceParticipant.upsert).not.toHaveBeenCalled();
  expect(prisma.voiceParticipant.delete).not.toHaveBeenCalled();
  expect(prisma.voiceParticipant.deleteMany).not.toHaveBeenCalled();
  expect(prisma.voiceRoomMember.update).not.toHaveBeenCalled();
  expect(prisma.voiceRoom.update).not.toHaveBeenCalled();
  expect(prisma.$queryRaw).not.toHaveBeenCalled();
  expect(prisma.$executeRaw).not.toHaveBeenCalled();
}

beforeEach(() => {
  jest.clearAllMocks();
  prisma.voiceParticipant.findMany.mockResolvedValue([]);
});

// ─── Source-contract assertions ───────────────────────────────────────────────
describe('Source-contract — worker has no eviction code', () => {
  const fs   = require('fs');
  const path = require('path');
  const workerSrc = fs.readFileSync(
    path.resolve(__dirname, '../workers/voice-stale-session.worker.js'), 'utf8'
  );

  test('worker does not contain hasActiveSocketConnection', () => {
    expect(workerSrc).not.toMatch(/hasActiveSocketConnection/);
  });

  test('worker does not require sockets module', () => {
    expect(workerSrc).not.toMatch(/require\(['"]\.\.\/sockets['"]\)/);
  });

  test('worker does not call getIo', () => {
    expect(workerSrc).not.toMatch(/getIo/);
  });

  test('worker does not emit voice:user_left', () => {
    // Match actual emit call, not documentation text in comments
    expect(workerSrc).not.toMatch(/\.emit\s*\(\s*['"]voice:user_left['"]/);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// T1 — 89-min participant: candidate SELECT may not run (below REPORT_THRESHOLD_MS),
//      but regardless, zero writes occur
// ═══════════════════════════════════════════════════════════════════════════════
describe('T1 — 89-min active participant: zero writes', () => {
  test('participant joined 89 minutes ago — zero writes', async () => {
    const participant = makeParticipant({ joinedMsAgo: 89 * 60 * 1000 });
    prisma.voiceParticipant.findMany.mockResolvedValue([participant]);

    await runStaleSweep();

    assertZeroWrites();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// T2 — 91-min SPEAKER, socket absent → zero writes, zero emits
// ═══════════════════════════════════════════════════════════════════════════════
describe('T2 — 91-min SPEAKER with no socket: zero writes and zero emits', () => {
  test('no DB writes regardless of socket absence', async () => {
    const participant = makeParticipant({
      joinedMsAgo: 91 * 60 * 1000,
      role: 'SPEAKER',
      seatNumber: 3,
    });
    prisma.voiceParticipant.findMany.mockResolvedValue([participant]);

    const io = makeIo([]); // empty room
    // sockets mock is imported but worker should not call it
    const { getIo } = require('../sockets');
    getIo.mockReturnValue(io);

    await runStaleSweep();

    assertZeroWrites();
    // No socket emit
    expect(io._mockEmit).not.toHaveBeenCalled();
    expect(io._mockTo).not.toHaveBeenCalled();
  });

  test('logger.info called with Sweep report (not userId)', async () => {
    const participant = makeParticipant({
      userId: 'secret-uid-999',
      joinedMsAgo: 91 * 60 * 1000,
      role: 'SPEAKER',
    });
    prisma.voiceParticipant.findMany.mockResolvedValue([participant]);

    await runStaleSweep();

    expect(logger.info).toHaveBeenCalled();
    const logMsg = logger.info.mock.calls[0][0];
    expect(logMsg).toMatch(/Sweep report/);
    expect(logMsg).not.toMatch(/secret-uid-999/);
    expect(logMsg).not.toMatch(/Test/); // no firstName/lastName
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// T3 — 91-min participant, socket IN room → still zero writes
// ═══════════════════════════════════════════════════════════════════════════════
describe('T3 — 91-min participant with active socket: still zero writes', () => {
  test('socket present does not change outcome — still no writes', async () => {
    const participant = makeParticipant({ userId: 'user-alive', joinedMsAgo: 91 * 60 * 1000 });
    prisma.voiceParticipant.findMany.mockResolvedValue([participant]);

    const io = makeIo([{ data: { userId: 'user-alive' } }]);
    const { getIo } = require('../sockets');
    getIo.mockReturnValue(io);

    await runStaleSweep();

    assertZeroWrites();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// T5 — getIo() returns null → zero writes (socket irrelevant now)
// ═══════════════════════════════════════════════════════════════════════════════
describe('T5 — getIo() returns null: zero writes', () => {
  test('io=null has no effect on outcome — zero writes', async () => {
    const participant = makeParticipant({ joinedMsAgo: 91 * 60 * 1000 });
    prisma.voiceParticipant.findMany.mockResolvedValue([participant]);

    const { getIo } = require('../sockets');
    getIo.mockReturnValue(null);

    await runStaleSweep();

    assertZeroWrites();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// T6 — fetchSockets() throws → zero writes
// ═══════════════════════════════════════════════════════════════════════════════
describe('T6 — fetchSockets() throws: zero writes', () => {
  test('socket error has no effect — zero writes', async () => {
    const participant = makeParticipant({ joinedMsAgo: 91 * 60 * 1000 });
    prisma.voiceParticipant.findMany.mockResolvedValue([participant]);

    const { getIo } = require('../sockets');
    getIo.mockReturnValue({
      in: jest.fn().mockReturnValue({
        fetchSockets: jest.fn().mockRejectedValue(new Error('Redis adapter timeout')),
      }),
      to: jest.fn().mockReturnValue({ emit: jest.fn() }),
    });

    await runStaleSweep();

    assertZeroWrites();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// T7 — Multiple participants same room: zero writes regardless of socket state
// ═══════════════════════════════════════════════════════════════════════════════
describe('T7 — Mixed room: zero writes for all participants', () => {
  test('connected and disconnected participants both untouched', async () => {
    const ROOM = 'room-mixed';
    const connected    = makeParticipant({ userId: 'user-conn', roomId: ROOM, joinedMsAgo: 91 * 60 * 1000 });
    const disconnected = makeParticipant({ userId: 'user-gone', roomId: ROOM, joinedMsAgo: 92 * 60 * 1000 });

    prisma.voiceParticipant.findMany.mockResolvedValue([connected, disconnected]);

    const io = makeIo([{ data: { userId: 'user-conn' } }]);
    const { getIo } = require('../sockets');
    getIo.mockReturnValue(io);

    await runStaleSweep();

    assertZeroWrites();
    // No voice:user_left for anyone
    expect(io._mockEmit).not.toHaveBeenCalled();
  });

  test('all participants disconnected → still zero writes', async () => {
    const ROOM = 'room-all-gone';
    const participants = ['ux', 'uy', 'uz'].map(uid =>
      makeParticipant({ userId: uid, roomId: ROOM, joinedMsAgo: 95 * 60 * 1000 })
    );
    prisma.voiceParticipant.findMany.mockResolvedValue(participants);

    const io = makeIo([]);
    const { getIo } = require('../sockets');
    getIo.mockReturnValue(io);

    await runStaleSweep();

    assertZeroWrites();
  });

  test('7-hour participants (former force-stale) → zero writes', async () => {
    const participant = makeParticipant({
      joinedMsAgo: 7 * 60 * 60 * 1000,
      role: 'SPEAKER',
      seatNumber: 2,
    });
    prisma.voiceParticipant.findMany.mockResolvedValue([participant]);

    await runStaleSweep();

    assertZeroWrites();
  });
});

// ─── Log-privacy assertion ────────────────────────────────────────────────────
describe('Log-privacy — no PII in sweep log output', () => {
  test('logger.info does not contain userId from fixture', async () => {
    const participant = makeParticipant({
      userId: 'pii-user-id-12345',
      joinedMsAgo: 91 * 60 * 1000,
    });
    prisma.voiceParticipant.findMany.mockResolvedValue([participant]);

    await runStaleSweep();

    const allInfoCalls = logger.info.mock.calls.map(c => c[0]).join('\n');
    expect(allInfoCalls).not.toMatch(/pii-user-id-12345/);
    expect(allInfoCalls).not.toMatch(/Test/); // no name strings from fixture
  });
});
