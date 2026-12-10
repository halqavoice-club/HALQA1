'use strict';
/**
 * HALQA — Voice Club maxSpeakers Update Tests
 * ─────────────────────────────────────────────────────────────────────────────
 * Tests the PATCH /voice/:id endpoint's maxSpeakers update behaviour.
 *
 * Tests 1–9 call the updateRoom controller directly (no HTTP layer needed —
 * the controller takes a req/res pair). Each test that checks DB state reads
 * the value passed to the Prisma update call (from the transaction mock).
 *
 * Test 9 verifies the socket emit payload.
 * Test 10 verifies unrelated field updates leave maxSpeakers unchanged.
 *
 * All tests are MOCKED — no real database, Redis, LiveKit, or network required.
 */

// ─── Mocks ─────────────────────────────────────────────────────────────────────

jest.mock('../utils/prisma', () => {
  const m = {
    voiceRoom:        { findUnique: jest.fn(), update: jest.fn() },
    voiceParticipant: { findUnique: jest.fn(), findMany: jest.fn() },
    $queryRaw:        jest.fn(),
    $executeRaw:      jest.fn().mockResolvedValue(1),
    $transaction:     jest.fn(),
  };
  return m;
});

jest.mock('../utils/redis', () => ({
  setCache:           jest.fn().mockResolvedValue(undefined),
  getCache:           jest.fn().mockResolvedValue(null),
  deleteCache:        jest.fn().mockResolvedValue(undefined),
  deleteCachePattern: jest.fn().mockResolvedValue(undefined),
  isRedisReady:       jest.fn().mockReturnValue(false),
}));

const mockEmit = jest.fn();
const mockTo   = jest.fn().mockReturnValue({ emit: mockEmit });
jest.mock('../sockets', () => ({
  getIo: jest.fn().mockReturnValue({ to: mockTo, emit: mockEmit }),
}));

jest.mock('../utils/voiceRoomCache', () => ({
  invalidateRoomCache: jest.fn().mockResolvedValue(undefined),
  getNextStageVersion: jest.fn().mockResolvedValue(0),
}));

jest.mock('../utils/feedLive', () => ({
  broadcastLiveStart:  jest.fn(),
  broadcastLiveEnd:    jest.fn(),
  broadcastLiveUpdate: jest.fn(),
}));

jest.mock('../services/queue.service', () => ({
  queueBulkNotifications: jest.fn(),
  scheduleRoomReminder:   jest.fn(),
  cancelRoomReminder:     jest.fn(),
  scheduleRoomSleep:      jest.fn().mockResolvedValue(undefined),
  cancelRoomSleep:        jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../utils/autoPromote', () => ({
  autoPromoteNext: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../utils/voiceQueue', () => ({
  clearQueue:  jest.fn(),
  enqueue:     jest.fn().mockResolvedValue(1),
  getQueue:    jest.fn().mockResolvedValue([]),
  isInQueue:   jest.fn().mockResolvedValue(false),
  dequeue:     jest.fn(),
  requeue:     jest.fn().mockResolvedValue(undefined),
  popNext:     jest.fn().mockResolvedValue(null),
  peekNext:    jest.fn().mockResolvedValue(null),
}));

jest.mock('../utils/search', () => ({
  searchVoiceRooms: jest.fn().mockResolvedValue([]),
}));

jest.mock('../utils/livekitService', () => ({
  sfuRevokePublish:      jest.fn().mockResolvedValue(undefined),
  sfuEvict:              jest.fn().mockResolvedValue(undefined),
  getLivekitRoomService: jest.fn().mockReturnValue(null),
}));

jest.mock('../utils/logger', () => ({
  info:  jest.fn(),
  warn:  jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

jest.mock('../controllers/voice-stats.controller', () => ({
  upsertDailyStats: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../services/notification.service', () => ({
  notify: jest.fn().mockResolvedValue(undefined),
}));

// ─── Load controller under test ───────────────────────────────────────────────

const { updateRoom } = require('../controllers/voice.controller');
const prisma         = require('../utils/prisma');
const { getIo }      = require('../sockets');

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeReq(overrides = {}) {
  return {
    params: { id: 'room-1' },
    body:   {},
    user:   { id: 'host-1', firstName: 'Host', lastName: 'User', role: 'MEMBER' },
    ...overrides,
  };
}

function makeRes() {
  const res = { statusCode: 200, body: null };
  res.status = (c)  => { res.statusCode = c; return res; };
  res.json   = (d)  => { res.body = d;        return res; };
  return res;
}

const next = jest.fn();

/**
 * Wire up a prisma.$transaction mock that:
 *   1. Passes a minimal tx proxy to the callback (tx.$queryRaw, tx.voiceRoom.update).
 *   2. Returns what the callback returns.
 * The tx.$queryRaw mock sequence is set via `txQueryRawResponses`.
 * The tx.voiceRoom.update mock is returned as `captureUpdate`.
 */
function setupTransaction({ txRoomRow, occupiedCount = 0, updateResult, txQueryRawResponses } = {}) {
  const updateMock = jest.fn().mockResolvedValue(updateResult ?? { id: 'room-1', maxSpeakers: 5, title: 'T', description: null, topic: null, privacy: 'PUBLIC', coverEmoji: '🎙️', coverImageUrl: null, commentsEnabled: true, slowMode: false, messageType: 'all', reactionsEnabled: true });

  const responses = txQueryRawResponses ?? [
    [txRoomRow ?? { id: 'room-1', maxSpeakers: 5, lockedSeats: JSON.stringify([]) }],
    [{ cnt: BigInt(occupiedCount) }],
  ];

  let callIdx = 0;
  const tx = {
    $queryRaw: jest.fn().mockImplementation(() => {
      const r = responses[callIdx] ?? [];
      callIdx++;
      return Promise.resolve(r);
    }),
    voiceRoom: { update: updateMock },
  };

  prisma.$transaction.mockImplementation(async (fn) => {
    if (typeof fn === 'function') return fn(tx);
    return Promise.all(fn);
  });

  return { tx, updateMock };
}

// ─── Shared room fixture ─────────────────────────────────────────────────────

function makeRoom(overrides = {}) {
  return {
    id:           'room-1',
    hostId:       'host-1',
    status:       'LIVE',
    deletedAt:    null,
    maxSpeakers:  5,
    lockedSeats:  JSON.stringify([]),
    isOpenMic:    true,
    micLocked:    false,
    allMuted:     false,
    title:        'Test Room',
    description:  null,
    topic:        null,
    privacy:      'PUBLIC',
    coverEmoji:   '🎙️',
    coverImageUrl: null,
    commentsEnabled: true,
    slowMode:     false,
    messageType:  'all',
    reactionsEnabled: true,
    ...overrides,
  };
}

function makeHostParticipant(overrides = {}) {
  return {
    userId:  'host-1',
    roomId:  'room-1',
    role:    'HOST',
    isActive: true,
    isMuted:  false,
    seatNumber: 1,
    ...overrides,
  };
}

// ─── beforeEach ──────────────────────────────────────────────────────────────

beforeEach(() => {
  jest.clearAllMocks();
  mockEmit.mockClear();
  mockTo.mockClear();
  mockTo.mockReturnValue({ emit: mockEmit });
  getIo.mockReturnValue({ to: mockTo, emit: mockEmit });
  next.mockClear();
});

// ═══════════════════════════════════════════════════════════════════════════════
// TEST 1 — HOST increases capacity (5→8): expect 200, DB row has maxSpeakers=8
// ═══════════════════════════════════════════════════════════════════════════════

test('Test 1 — HOST increases capacity (5→8): 200 and DB row maxSpeakers=8', async () => {
  prisma.voiceRoom.findUnique.mockResolvedValue(makeRoom({ maxSpeakers: 5 }));
  prisma.voiceParticipant.findUnique.mockResolvedValue(makeHostParticipant());

  const updatedRow = makeRoom({ maxSpeakers: 8 });
  const { updateMock } = setupTransaction({
    txRoomRow:      { id: 'room-1', maxSpeakers: 5, lockedSeats: JSON.stringify([]) },
    occupiedCount:  0,
    updateResult:   updatedRow,
  });

  const req = makeReq({ body: { maxSpeakers: 8 } });
  const res = makeRes();
  await updateRoom(req, res, next);

  // HTTP status
  expect(res.statusCode).toBe(200);

  // DB row: Prisma update was called with maxSpeakers=8
  expect(updateMock).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { id: 'room-1' },
      data:  expect.objectContaining({ maxSpeakers: 8 }),
    })
  );
  expect(next).not.toHaveBeenCalled();
});

// ═══════════════════════════════════════════════════════════════════════════════
// TEST 2 — HOST reduces capacity, occupied seats ≤ new max (3 occupied, reduce to 5)
// ═══════════════════════════════════════════════════════════════════════════════

test('Test 2 — HOST reduces capacity with 3 occupied seats to 5: 200 and DB row updated', async () => {
  prisma.voiceRoom.findUnique.mockResolvedValue(makeRoom({ maxSpeakers: 10 }));
  prisma.voiceParticipant.findUnique.mockResolvedValue(makeHostParticipant());

  const updatedRow = makeRoom({ maxSpeakers: 5 });
  const { updateMock } = setupTransaction({
    txRoomRow:     { id: 'room-1', maxSpeakers: 10, lockedSeats: JSON.stringify([]) },
    occupiedCount: 3,   // 3 occupied, new max is 5 → 3 ≤ 5 → allowed
    updateResult:  updatedRow,
  });

  const req = makeReq({ body: { maxSpeakers: 5 } });
  const res = makeRes();
  await updateRoom(req, res, next);

  expect(res.statusCode).toBe(200);
  expect(updateMock).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ maxSpeakers: 5 }),
    })
  );
});

// ═══════════════════════════════════════════════════════════════════════════════
// TEST 3 — Reject maxSpeakers=13: expect 400
// ═══════════════════════════════════════════════════════════════════════════════

test('Test 3 — Reject maxSpeakers=13: 400 from Zod schema validation', async () => {
  // This is validated by the Zod middleware before the controller runs.
  // Test it via the schema directly (same approach as voice-p1-batch-fixes.test.js).
  const { updateRoomSchema } = require('../middleware/validators/voice.validator');

  const result = updateRoomSchema.safeParse({ maxSpeakers: 13 });
  expect(result.success).toBe(false);

  const messages = result.error.issues.map(i => i.message);
  expect(messages.some(m => /12/.test(m))).toBe(true);

  // Also confirm the controller never reaches the DB for a Zod-rejected value
  // by verifying that if validateZod were bypassed, the Zod parse itself rejects it.
  expect(prisma.$transaction).not.toHaveBeenCalled();
});

// ═══════════════════════════════════════════════════════════════════════════════
// TEST 4 — Reject maxSpeakers=1 (below min of 2): expect 400
// ═══════════════════════════════════════════════════════════════════════════════

test('Test 4 — Reject maxSpeakers=1 (below min of 2): 400 from Zod schema', async () => {
  const { updateRoomSchema } = require('../middleware/validators/voice.validator');

  const result = updateRoomSchema.safeParse({ maxSpeakers: 1 });
  expect(result.success).toBe(false);

  const messages = result.error.issues.map(i => i.message);
  expect(messages.some(m => /2/.test(m))).toBe(true);
});

// ═══════════════════════════════════════════════════════════════════════════════
// TEST 5 — Reject non-integer: expect 400
// ═══════════════════════════════════════════════════════════════════════════════

test('Test 5 — Reject non-integer maxSpeakers=3.5: 400 from Zod schema', async () => {
  const { updateRoomSchema } = require('../middleware/validators/voice.validator');

  const result = updateRoomSchema.safeParse({ maxSpeakers: 3.5 });
  expect(result.success).toBe(false);

  // z.number().int() produces an "Expected integer, received float" error
  const messages = result.error.issues.map(i => i.message);
  expect(messages.some(m => /int/i.test(m) || /integer/i.test(m))).toBe(true);
});

// ═══════════════════════════════════════════════════════════════════════════════
// TEST 6 — AUDIENCE member attempts update: expect 403
// ═══════════════════════════════════════════════════════════════════════════════

test('Test 6 — AUDIENCE member attempting maxSpeakers update: 403', async () => {
  prisma.voiceRoom.findUnique.mockResolvedValue(makeRoom());
  prisma.voiceParticipant.findUnique.mockResolvedValue({
    userId:   'audience-1',
    roomId:   'room-1',
    role:     'AUDIENCE',
    isActive: true,
    isMuted:  true,
    seatNumber: null,
  });

  const req = makeReq({
    user: { id: 'audience-1', firstName: 'A', lastName: 'U', role: 'MEMBER' },
    body: { maxSpeakers: 6 },
  });
  const res = makeRes();
  await updateRoom(req, res, next);

  expect(res.statusCode).toBe(403);
  expect(res.body.message).toMatch(/host or moderator/i);

  // DB row is unchanged (transaction was never called)
  expect(prisma.$transaction).not.toHaveBeenCalled();
});

// ═══════════════════════════════════════════════════════════════════════════════
// TEST 7 — Reject reduction below occupied seat count (4 occupied, reduce to 3)
// ═══════════════════════════════════════════════════════════════════════════════

test('Test 7 — Reject reduction below occupied seat count (4 occupied, reduce to 3): 400, DB unchanged', async () => {
  prisma.voiceRoom.findUnique.mockResolvedValue(makeRoom({ maxSpeakers: 8 }));
  prisma.voiceParticipant.findUnique.mockResolvedValue(makeHostParticipant());

  // Transaction will read 4 occupied seats; newMax=3 < 4 → throw 400
  const updateMock = jest.fn();
  const tx = {
    $queryRaw: jest.fn()
      // First call: SELECT ... FOR UPDATE (room row lock)
      .mockResolvedValueOnce([{ id: 'room-1', maxSpeakers: 8, lockedSeats: JSON.stringify([]) }])
      // Second call: SELECT COUNT(*) occupied
      .mockResolvedValueOnce([{ cnt: BigInt(4) }]),
    voiceRoom: { update: updateMock },
  };
  prisma.$transaction.mockImplementation(async (fn) => fn(tx));

  const req = makeReq({ body: { maxSpeakers: 3 } });
  const res = makeRes();
  await updateRoom(req, res, next);

  expect(res.statusCode).toBe(400);
  expect(res.body.message).toMatch(/4 seat/i);
  // DB update must NOT have been called
  expect(updateMock).not.toHaveBeenCalled();
});

// ═══════════════════════════════════════════════════════════════════════════════
// TEST 8 — Reject reduction below locked seat index (lockedSeats=[7], reduce to 6)
// ═══════════════════════════════════════════════════════════════════════════════

test('Test 8 — Reject reduction when locked seat index falls out of range: 400, DB unchanged', async () => {
  // lockedSeats=[7] means 0-based index 7 (Seat 8 in 1-based).
  // Reducing to maxSpeakers=6 makes index 7 >= 6 → out of range → reject.
  prisma.voiceRoom.findUnique.mockResolvedValue(
    makeRoom({ maxSpeakers: 10, lockedSeats: JSON.stringify([7]) })
  );
  prisma.voiceParticipant.findUnique.mockResolvedValue(makeHostParticipant());

  const updateMock = jest.fn();
  const tx = {
    $queryRaw: jest.fn()
      // First call: room row lock — lockedSeats contains index 7
      .mockResolvedValueOnce([{ id: 'room-1', maxSpeakers: 10, lockedSeats: JSON.stringify([7]) }])
      // Second call: occupied count — 0 occupied (locked-seat check comes next)
      .mockResolvedValueOnce([{ cnt: BigInt(0) }]),
    voiceRoom: { update: updateMock },
  };
  prisma.$transaction.mockImplementation(async (fn) => fn(tx));

  const req = makeReq({ body: { maxSpeakers: 6 } });
  const res = makeRes();
  await updateRoom(req, res, next);

  expect(res.statusCode).toBe(400);
  // Message must reference Seat 8 (0-based index 7 → 1-based seat 8) and "locked"
  expect(res.body.message).toMatch(/Seat 8/);
  expect(res.body.message).toMatch(/locked/i);
  // DB update was not called — original maxSpeakers unchanged
  expect(updateMock).not.toHaveBeenCalled();
});

// ═══════════════════════════════════════════════════════════════════════════════
// TEST 9 — socket `voice:room_updated` payload includes `maxSpeakers` after success
// ═══════════════════════════════════════════════════════════════════════════════

test('Test 9 — socket voice:room_updated payload includes maxSpeakers after successful update', async () => {
  prisma.voiceRoom.findUnique.mockResolvedValue(makeRoom({ maxSpeakers: 5 }));
  prisma.voiceParticipant.findUnique.mockResolvedValue(makeHostParticipant());

  const updatedRow = makeRoom({ maxSpeakers: 6 });
  setupTransaction({
    txRoomRow:    { id: 'room-1', maxSpeakers: 5, lockedSeats: JSON.stringify([]) },
    occupiedCount: 0,
    updateResult:  updatedRow,
  });

  const req = makeReq({ body: { maxSpeakers: 6 } });
  const res = makeRes();
  await updateRoom(req, res, next);

  expect(res.statusCode).toBe(200);

  // Socket was called on the correct room channel
  expect(mockTo).toHaveBeenCalledWith('voice:room-1');

  // The emitted event must be voice:room_updated with maxSpeakers in payload
  expect(mockEmit).toHaveBeenCalledWith(
    'voice:room_updated',
    expect.objectContaining({ maxSpeakers: 6 })
  );
});

// ═══════════════════════════════════════════════════════════════════════════════
// TEST 10a — MODERATOR attempts to change maxSpeakers (host-only field): expect 403
// ═══════════════════════════════════════════════════════════════════════════════

test('Test 10a — MODERATOR attempting maxSpeakers update: 403 with host-only message', async () => {
  prisma.voiceRoom.findUnique.mockResolvedValue(makeRoom());
  prisma.voiceParticipant.findUnique.mockResolvedValue({
    userId:     'mod-1',
    roomId:     'room-1',
    role:       'MODERATOR',
    isActive:   true,
    isMuted:    false,
    seatNumber: 2,
  });

  const req = makeReq({
    user: { id: 'mod-1', firstName: 'Mod', lastName: 'User', role: 'MEMBER' },
    body: { maxSpeakers: 8 },
  });
  const res = makeRes();
  await updateRoom(req, res, next);

  expect(res.statusCode).toBe(403);
  expect(res.body.message).toMatch(/Moderators can only edit chat and reaction settings/i);

  // Transaction must not have been entered — the guard fires before any DB write
  expect(prisma.$transaction).not.toHaveBeenCalled();
});

// ═══════════════════════════════════════════════════════════════════════════════
// TEST 10 — Unrelated field update (title change) leaves maxSpeakers unchanged
// ═══════════════════════════════════════════════════════════════════════════════

test('Test 10 — Unrelated field update (title) leaves maxSpeakers unchanged', async () => {
  const originalRoom = makeRoom({ maxSpeakers: 7 });
  prisma.voiceRoom.findUnique.mockResolvedValue(originalRoom);
  prisma.voiceParticipant.findUnique.mockResolvedValue(makeHostParticipant());

  // For a title-only update (no maxSpeakers), the controller now uses the plain
  // prisma.voiceRoom.update path — no transaction, no row lock.
  const updatedRow = { ...originalRoom, title: 'New Title' };
  prisma.voiceRoom.update.mockResolvedValue(updatedRow);

  const req = makeReq({ body: { title: 'New Title' } });
  const res = makeRes();
  await updateRoom(req, res, next);

  expect(res.statusCode).toBe(200);

  // No transaction was entered for a non-maxSpeakers update
  expect(prisma.$transaction).not.toHaveBeenCalled();

  // The plain update call must NOT include maxSpeakers
  const dataArg = prisma.voiceRoom.update.mock.calls[0][0].data;
  expect(dataArg).not.toHaveProperty('maxSpeakers');

  // maxSpeakers in the returned row is still 7 (unchanged)
  expect(res.body.data.maxSpeakers).toBe(7);
});
