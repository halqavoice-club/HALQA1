'use strict';
/**
 * Voice Durable Membership Sweep — Design Matrix Items 1-4 + C4 Extended Zero-Write Proof
 * ─────────────────────────────────────────────────────────────────────────────
 * Proves that runStaleSweep() performs zero writes under all elapsed-time and
 * socket-state conditions. All Prisma and sockets dependencies are mocked.
 *
 * Design matrix items covered:
 *   Item 1 — Stage participant unchanged beyond 90 min
 *   Item 2 — Stage participant unchanged beyond 6 hours (former force-stale path)
 *   Item 3 — Stage participant unchanged beyond ANY elapsed duration
 *   Item 4 — Audience participant retains durable membership
 *   C4     — Extended zero-write proof (all mutation methods explicitly asserted)
 *
 * Source-contract assertions:
 *   Worker does NOT contain: hasActiveSocketConnection, require('../sockets'), getIo,
 *   voice:user_left emit pattern.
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

// ─── Mock Prisma — all mutation methods explicitly present ────────────────────
jest.mock('../utils/prisma', () => ({
  voiceParticipant: {
    findMany:    jest.fn(),
    create:      jest.fn(),
    createMany:  jest.fn(),
    update:      jest.fn(),
    updateMany:  jest.fn(),
    upsert:      jest.fn(),
    delete:      jest.fn(),
    deleteMany:  jest.fn(),
    count:       jest.fn(),
  },
  voiceRoomMember: {
    create:      jest.fn(),
    update:      jest.fn(),
    updateMany:  jest.fn(),
  },
  voiceRoom: {
    update:      jest.fn(),
    updateMany:  jest.fn(),
  },
  $queryRaw:   jest.fn(),
  $executeRaw: jest.fn(),
}));

// ─── Mock sockets ─────────────────────────────────────────────────────────────
jest.mock('../sockets', () => ({
  getIo: jest.fn(),
}));

const prisma  = require('../utils/prisma');
const logger  = require('../utils/logger');

const { createVoiceStaleSessionWorker, runStaleSweep } = require('../workers/voice-stale-session.worker');
createVoiceStaleSessionWorker({ host: 'localhost', port: 6379 });

// ─── Helpers ──────────────────────────────────────────────────────────────────
function makeParticipant({
  userId     = 'user-1',
  roomId     = 'room-abc',
  joinedMsAgo = 91 * 60 * 1000,
  role       = 'AUDIENCE',
  seatNumber = null,
} = {}) {
  return {
    userId,
    role,
    seatNumber,
    joinedAt: new Date(Date.now() - joinedMsAgo),
    room: { id: roomId, hostId: 'host-1', status: 'ACTIVE' },
    user: { id: userId },
  };
}

/** Assert every mutation method on every model was never called. */
function assertC4ZeroWrites() {
  expect(prisma.voiceParticipant.create).not.toHaveBeenCalled();
  expect(prisma.voiceParticipant.createMany).not.toHaveBeenCalled();
  expect(prisma.voiceParticipant.update).not.toHaveBeenCalled();
  expect(prisma.voiceParticipant.updateMany).not.toHaveBeenCalled();
  expect(prisma.voiceParticipant.upsert).not.toHaveBeenCalled();
  expect(prisma.voiceParticipant.delete).not.toHaveBeenCalled();
  expect(prisma.voiceParticipant.deleteMany).not.toHaveBeenCalled();
  expect(prisma.voiceRoomMember.create).not.toHaveBeenCalled();
  expect(prisma.voiceRoomMember.update).not.toHaveBeenCalled();
  expect(prisma.voiceRoomMember.updateMany).not.toHaveBeenCalled();
  expect(prisma.voiceRoom.update).not.toHaveBeenCalled();
  expect(prisma.voiceRoom.updateMany).not.toHaveBeenCalled();
  expect(prisma.$queryRaw).not.toHaveBeenCalled();
  expect(prisma.$executeRaw).not.toHaveBeenCalled();
}

beforeEach(() => {
  jest.clearAllMocks();
  prisma.voiceParticipant.findMany.mockResolvedValue([]);
});

// ─── Source-contract assertions ───────────────────────────────────────────────
describe('Source-contract — no eviction code present', () => {
  const fs   = require('fs');
  const path = require('path');
  const workerSrc = fs.readFileSync(
    path.resolve(__dirname, '../workers/voice-stale-session.worker.js'), 'utf8'
  );

  test('worker does NOT contain hasActiveSocketConnection', () => {
    expect(workerSrc).not.toMatch(/hasActiveSocketConnection/);
  });

  test("worker does NOT contain require('../sockets')", () => {
    expect(workerSrc).not.toMatch(/require\(['"]\.\.\/sockets['"]\)/);
  });

  test('worker does NOT contain getIo', () => {
    expect(workerSrc).not.toMatch(/getIo/);
  });

  test('worker does NOT contain voice:user_left emit pattern', () => {
    // Check for actual emit call, not just any occurrence of the string
    // (the header comment may reference it in documentation text)
    expect(workerSrc).not.toMatch(/\.emit\s*\(\s*['"]voice:user_left['"]/);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Item 1 — Stage participant unchanged beyond 90 min
// ═══════════════════════════════════════════════════════════════════════════════
describe('Item 1 — Stage participant unchanged beyond 90 min', () => {
  test('SPEAKER seatNumber=3, joinedAt 91 min ago, socket absent → zero writes', async () => {
    const candidate = makeParticipant({
      role: 'SPEAKER',
      seatNumber: 3,
      joinedMsAgo: 91 * 60 * 1000,
    });
    prisma.voiceParticipant.findMany.mockResolvedValue([candidate]);

    const { getIo } = require('../sockets');
    getIo.mockReturnValue(null);

    await runStaleSweep();

    assertC4ZeroWrites();
  });

  test('no io emit occurs', async () => {
    const candidate = makeParticipant({ role: 'SPEAKER', seatNumber: 3, joinedMsAgo: 91 * 60 * 1000 });
    prisma.voiceParticipant.findMany.mockResolvedValue([candidate]);

    const mockEmit = jest.fn();
    const { getIo } = require('../sockets');
    getIo.mockReturnValue({
      to: jest.fn().mockReturnValue({ emit: mockEmit }),
      in: jest.fn().mockReturnValue({ fetchSockets: jest.fn().mockResolvedValue([]) }),
    });

    await runStaleSweep();

    expect(mockEmit).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Item 2 — Stage participant unchanged beyond 6 hours (former force-stale path)
// ═══════════════════════════════════════════════════════════════════════════════
describe('Item 2 — Stage participant unchanged beyond 6 hours', () => {
  test('SPEAKER, 7h old, socket present → zero writes', async () => {
    const candidate = makeParticipant({
      role: 'SPEAKER',
      seatNumber: 3,
      joinedMsAgo: 7 * 60 * 60 * 1000,
    });
    prisma.voiceParticipant.findMany.mockResolvedValue([candidate]);

    const { getIo } = require('../sockets');
    getIo.mockReturnValue({
      in: jest.fn().mockReturnValue({
        fetchSockets: jest.fn().mockResolvedValue([{ data: { userId: candidate.userId } }]),
      }),
      to: jest.fn().mockReturnValue({ emit: jest.fn() }),
    });

    await runStaleSweep();

    assertC4ZeroWrites();
  });

  test('SPEAKER, 7h old, socket absent → zero writes', async () => {
    const candidate = makeParticipant({
      role: 'SPEAKER',
      seatNumber: 3,
      joinedMsAgo: 7 * 60 * 60 * 1000,
    });
    prisma.voiceParticipant.findMany.mockResolvedValue([candidate]);

    await runStaleSweep();

    assertC4ZeroWrites();
  });

  test('force-stale code path no longer exists (source-contract)', () => {
    const fs   = require('fs');
    const path = require('path');
    const workerSrc = fs.readFileSync(
      path.resolve(__dirname, '../workers/voice-stale-session.worker.js'), 'utf8'
    );
    expect(workerSrc).not.toMatch(/FORCE_STALE/);
    expect(workerSrc).not.toMatch(/isForceStale/);
    expect(workerSrc).not.toMatch(/forceThreshold/);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Item 3 — Stage participant unchanged beyond ANY elapsed duration
// ═══════════════════════════════════════════════════════════════════════════════
describe('Item 3 — Stage participant unchanged beyond ANY elapsed duration', () => {
  const durations = [
    24 * 60 * 60 * 1000,          // 24 hours
    30 * 24 * 60 * 60 * 1000,     // 30 days
    Number.MAX_SAFE_INTEGER,       // effectively infinite
  ];

  for (const joinedMsAgo of durations) {
    test(`joinedMsAgo=${joinedMsAgo}ms — zero writes, only logger.info report`, async () => {
      const candidate = makeParticipant({ role: 'SPEAKER', seatNumber: 2, joinedMsAgo });
      prisma.voiceParticipant.findMany.mockResolvedValue([candidate]);

      await runStaleSweep();

      assertC4ZeroWrites();
      expect(logger.info).toHaveBeenCalled();
      const logMsg = logger.info.mock.calls[0][0];
      expect(logMsg).toMatch(/Sweep report/);
      // Log must contain counter strings, not userId
      expect(logMsg).toMatch(/candidates=/);
      expect(logMsg).toMatch(/stage=/);
      expect(logMsg).not.toMatch(candidate.userId);
    });
  }

  test('HOST role, 24h old → zero writes', async () => {
    const candidate = makeParticipant({ role: 'HOST', joinedMsAgo: 24 * 60 * 60 * 1000 });
    prisma.voiceParticipant.findMany.mockResolvedValue([candidate]);

    await runStaleSweep();

    assertC4ZeroWrites();
  });

  test('MODERATOR role with seat, 30d old → zero writes', async () => {
    const candidate = makeParticipant({
      role: 'MODERATOR',
      seatNumber: 1,
      joinedMsAgo: 30 * 24 * 60 * 60 * 1000,
    });
    prisma.voiceParticipant.findMany.mockResolvedValue([candidate]);

    await runStaleSweep();

    assertC4ZeroWrites();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Item 4 — Audience participant retains durable membership
// ═══════════════════════════════════════════════════════════════════════════════
describe('Item 4 — Audience participant retains durable membership', () => {
  test('AUDIENCE, seatNumber=null, fetchSockets resolves [] → zero writes, zero emits', async () => {
    const candidate = makeParticipant({
      role: 'AUDIENCE',
      seatNumber: null,
      joinedMsAgo: 91 * 60 * 1000,
    });
    prisma.voiceParticipant.findMany.mockResolvedValue([candidate]);

    const mockEmit = jest.fn();
    const { getIo } = require('../sockets');
    getIo.mockReturnValue({
      in: jest.fn().mockReturnValue({ fetchSockets: jest.fn().mockResolvedValue([]) }),
      to: jest.fn().mockReturnValue({ emit: mockEmit }),
    });

    await runStaleSweep();

    assertC4ZeroWrites();
    expect(mockEmit).not.toHaveBeenCalled();
  });

  test('AUDIENCE, fetchSockets rejects → zero writes', async () => {
    const candidate = makeParticipant({ role: 'AUDIENCE', seatNumber: null, joinedMsAgo: 91 * 60 * 1000 });
    prisma.voiceParticipant.findMany.mockResolvedValue([candidate]);

    const { getIo } = require('../sockets');
    getIo.mockReturnValue({
      in: jest.fn().mockReturnValue({
        fetchSockets: jest.fn().mockRejectedValue(new Error('Redis down')),
      }),
      to: jest.fn().mockReturnValue({ emit: jest.fn() }),
    });

    await runStaleSweep();

    assertC4ZeroWrites();
  });

  test('AUDIENCE, getIo() null → zero writes', async () => {
    const candidate = makeParticipant({ role: 'AUDIENCE', seatNumber: null, joinedMsAgo: 91 * 60 * 1000 });
    prisma.voiceParticipant.findMany.mockResolvedValue([candidate]);

    const { getIo } = require('../sockets');
    getIo.mockReturnValue(null);

    await runStaleSweep();

    assertC4ZeroWrites();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// C4 — Extended zero-write proof: all mutation methods explicitly asserted
// ═══════════════════════════════════════════════════════════════════════════════
describe('C4 — Extended zero-write proof (all mutation methods)', () => {
  test('seated SPEAKER, 91 min — none of the 14 mutation methods called', async () => {
    const candidate = makeParticipant({ role: 'SPEAKER', seatNumber: 2, joinedMsAgo: 91 * 60 * 1000 });
    prisma.voiceParticipant.findMany.mockResolvedValue([candidate]);

    await runStaleSweep();

    // All 14 mutation methods explicitly verified:
    expect(prisma.voiceParticipant.create).not.toHaveBeenCalled();
    expect(prisma.voiceParticipant.createMany).not.toHaveBeenCalled();
    expect(prisma.voiceParticipant.update).not.toHaveBeenCalled();
    expect(prisma.voiceParticipant.updateMany).not.toHaveBeenCalled();
    expect(prisma.voiceParticipant.upsert).not.toHaveBeenCalled();
    expect(prisma.voiceParticipant.delete).not.toHaveBeenCalled();
    expect(prisma.voiceParticipant.deleteMany).not.toHaveBeenCalled();
    expect(prisma.voiceRoomMember.create).not.toHaveBeenCalled();
    expect(prisma.voiceRoomMember.update).not.toHaveBeenCalled();
    expect(prisma.voiceRoomMember.updateMany).not.toHaveBeenCalled();
    expect(prisma.voiceRoom.update).not.toHaveBeenCalled();
    expect(prisma.voiceRoom.updateMany).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  test('mixed roles in same room — all zero writes', async () => {
    const candidates = [
      makeParticipant({ userId: 'u1', role: 'HOST',      joinedMsAgo: 2 * 60 * 60 * 1000 }),
      makeParticipant({ userId: 'u2', role: 'MODERATOR', seatNumber: 1, joinedMsAgo: 91 * 60 * 1000 }),
      makeParticipant({ userId: 'u3', role: 'SPEAKER',   seatNumber: 2, joinedMsAgo: 91 * 60 * 1000 }),
      makeParticipant({ userId: 'u4', role: 'AUDIENCE',  joinedMsAgo: 91 * 60 * 1000 }),
    ];
    prisma.voiceParticipant.findMany.mockResolvedValue(candidates);

    await runStaleSweep();

    assertC4ZeroWrites();
  });
});
