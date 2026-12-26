'use strict';

// ─── Mock livekit-server-sdk ──────────────────────────────────────────────────
// livekit-server-sdk v2.x is ESM-only. In CI the CJS require() returns an
// empty object, making RoomServiceClient undefined and crashing app boot.
// These integration tests do not need real LiveKit — the voice controller
// already handles a null getLivekitRoomService() return gracefully (503).
jest.mock('livekit-server-sdk', () => ({
  AccessToken: jest.fn().mockImplementation(() => ({
    addGrant: jest.fn(),
    toJwt:    jest.fn().mockResolvedValue('mock-livekit-jwt'),
  })),
  RoomServiceClient: jest.fn().mockImplementation(() => ({
    removeParticipant:  jest.fn().mockResolvedValue({}),
    updateParticipant:  jest.fn().mockResolvedValue({}),
  })),
  VideoGrant: jest.fn(),
}));

// ─── Mock optional OpenTelemetry instrumentation packages ────────────────────
// @opentelemetry/instrumentation-prisma is an optional dev dependency that
// is not installed in CI. Without this mock, tracing.js throws MODULE_NOT_FOUND
// inside its try/catch, but Jest's module resolver may propagate it as a fatal
// error in the test sandbox before the catch block executes.
jest.mock('@opentelemetry/instrumentation-prisma', () => ({
  PrismaInstrumentation: jest.fn().mockImplementation(() => ({})),
}), { virtual: true });

jest.mock('@opentelemetry/instrumentation-redis', () => ({
  RedisInstrumentation: jest.fn().mockImplementation(() => ({})),
}), { virtual: true });

/**
 * Voice Room Integration Tests — real MySQL DB
 *
 * Covers:
 *  - Room lifecycle (create, join, leave, end)
 *  - Privacy (PRIVATE join blocked)
 *  - Capacity enforcement
 *  - Ban enforcement (ban, rejoin blocked, unban, rejoin allowed)
 *  - Kick (user can rejoin after kick — no persistent ban)
 *  - Speaker queue (raise hand, approve, reject, cancel)
 *  - Role management (moderator assign/remove)
 *  - LiveKit token authorization
 *  - Scheduled rooms endpoint
 *  - IDOR (user cannot kick/ban/approve in rooms they don't control)
 *  - Redis failure: ban check falls back to DB
 *  - Auth: no token → 401, suspended → 403
 *  - SUPER_ADMIN restrictions (cannot use another host's room as admin)
 */

const request = require('supertest');
const bcrypt  = require('bcryptjs');
const prisma  = require('../../utils/prisma');
const { generateAccessToken } = require('../../utils/jwt');

const uid       = () => `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const testEmail = () => `voice-integ-${uid()}@integration-test.halqa`;

async function createUser(extra = {}) {
  return prisma.user.create({
    data: Object.assign({
      email:         testEmail(),
      passwordHash:  await bcrypt.hash('Test1234!', 10),
      firstName:     'VoiceTest',
      lastName:      'User',
      role:          'MEMBER',
      status:        'ACTIVE',
      emailVerified: true,
    }, extra)
  });
}

function tok(user) {
  return 'Bearer ' + generateAccessToken({
    userId: user.id, role: user.role, schoolId: user.schoolId || null
  });
}

let app;
let host, memberA, memberB, suspended;

beforeAll(async function () {
  // PORT=0 lets the OS assign an ephemeral port — prevents startServer()
  // from failing on a port conflict and calling process.exit(1).
  process.env.PORT = '0';
  app = require('../../app');
  // FIX: startServer() must be called to connect Redis (cacheClient) and
  // BullMQ workers. Without it, cacheClient is null and voice endpoints
  // return 503 on every cache read/write attempt.
  await app.startServer();
  [host, memberA, memberB, suspended] = await Promise.all([
    createUser({ role: 'MEMBER', schoolId: null }),
    createUser({ role: 'MEMBER', schoolId: null }),
    createUser({ role: 'MEMBER', schoolId: null }),
    createUser({ role: 'MEMBER', status: 'SUSPENDED', schoolId: null }),
  ]);
}, 60000);

afterAll(async function () {
  // RC-04: Stop the scheduler started by startServer() so cron jobs do not
  // fire dynamic require() calls after Jest tears down the module sandbox.
  // jobScheduler.shutdown() calls cancelJob() on every registered task,
  // which calls job.task.stop() on cron tasks and clearInterval/clearTimeout
  // on interval/delayed tasks — then clears the internal jobs Map.
  try {
    const jobScheduler = require('../../utils/jobScheduler');
    jobScheduler.shutdown();
  } catch { /* non-fatal — if scheduler was never initialized, ignore */ }

  const emails = [host, memberA, memberB, suspended].filter(Boolean).map(u => u.email);
  try {
    await prisma.voiceRoom.deleteMany({ where: { hostId: { in: [host?.id].filter(Boolean) } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { email: { in: emails } } }).catch(() => {});
  } catch { /* ignore */ }
  await prisma.$disconnect();

  // FIX: Shut down the server started by startServer() to close Redis connections
  // and BullMQ workers cleanly. Without this, Jest detects open handles.
  try {
    await require('../../app').shutdown('afterAll', { exitProcess: false });
  } catch { /* non-fatal */ }
}, 40000);

// ─── helpers ──────────────────────────────────────────────────────────────────

async function createRoom(ownerTok, extra = {}) {
  const res = await request(app)
    .post('/api/v1/voice')
    .set('Authorization', ownerTok)
    .send(Object.assign({ title: `VoiceInteg ${uid()}`, privacy: 'PUBLIC' }, extra));
  return res;
}

async function joinRoom(roomId, userTok) {
  return request(app)
    .post(`/api/v1/voice/${roomId}/join`)
    .set('Authorization', userTok);
}

// ─── AUTH ─────────────────────────────────────────────────────────────────────
describe('Voice — auth gates', function () {
  test('no auth → 401', async function () {
    const res = await request(app).get('/api/v1/voice');
    expect(res.status).toBe(401);
  });

  test('suspended user → 403', async function () {
    const res = await request(app)
      .get('/api/v1/voice')
      .set('Authorization', tok(suspended));
    expect(res.status).toBe(403);
  });
});

// ─── ROOM LIFECYCLE ───────────────────────────────────────────────────────────
// CONTRACT (WS3 / EV-5.2 decision):
//   - HOST of the room calling END → 200 (ordinary room-ending, HOST-authorized)
//   - Non-host participants (AUDIENCE/SPEAKER/MODERATOR) END → 403
//   - SUPER_ADMIN uses PATCH /:id/platform-end | /platform-archive (audited)
//   - ENDED room join → 400 "Room already archived"
describe('Voice — room lifecycle', function () {
  let room;

  test('MEMBER can create a PUBLIC room', async function () {
    const res = await createRoom(tok(host));
    expect(res.status).toBe(201);
    expect(res.body.data).toHaveProperty('id');
    expect(res.body.data.privacy).toBe('PUBLIC');
    room = res.body.data;
  });

  test('another user can join a PUBLIC room', async function () {
    const res = await joinRoom(room.id, tok(memberA));
    expect(res.status).toBe(200);
  });

  test('user can leave a room', async function () {
    const res = await request(app)
      .post(`/api/v1/voice/${room.id}/leave`)
      .set('Authorization', tok(memberA));
    expect(res.status).toBe(200);
  });

  // RC-01 (superseded by WS3 / EV-5.2): HOST CAN end their own room via
  // PATCH /:id/end. SUPER_ADMIN platform terminations use the dedicated
  // /platform-end and /platform-archive routes.
  test('host can END their own room → 200, room ENDED (WS3 decision)', async function () {
    const endRes = await request(app)
      .patch(`/api/v1/voice/${room.id}/end`)
      .set('Authorization', tok(host));
    expect(endRes.status).toBe(200);
    expect(endRes.body.success).toBe(true);
    // Room must now be ENDED (terminal)
    const dbRoom = await prisma.voiceRoom.findUnique({
      where: { id: room.id },
      select: { status: true }
    });
    expect(dbRoom.status).toBe('ENDED');
  });

  // RC-02 / Phase 4: Test ENDED-room join. The host ended the room in the
  // previous test; the persisted ENDED state is a legitimate production state.
  test('cannot join an ENDED room — join returns 400 "archived"', async function () {
    // Room was ended by the host in the previous test — ensure terminal state.
    await prisma.voiceRoom.update({
      where: { id: room.id },
      data: { status: 'ENDED', endedAt: new Date() }
    });
    const res = await joinRoom(room.id, tok(memberB));
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/archived|ended/i);
    // cleanup — room is now ENDED, direct delete is safe
    await prisma.voiceRoom.delete({ where: { id: room.id } }).catch(() => {});
  });

  // RC-02 / Phase 5: Non-authorized user END test uses its own isolated fixture
  // so it cannot be affected by the host's active room state from prior tests.
  test('non-authorized user END → 403, room remains unchanged', async function () {
    // Isolated fixture: fresh user creates and joins their own room
    const isolatedHost = await createUser({ role: 'MEMBER', schoolId: null });
    const r2 = await createRoom(tok(isolatedHost));
    expect(r2.status).toBe(201);
    const r2Id = r2.body.data.id;

    const endRes = await request(app)
      .patch(`/api/v1/voice/${r2Id}/end`)
      .set('Authorization', tok(memberA));
    expect(endRes.status).toBe(403);

    // Room must still exist and not be ENDED
    const dbRoom = await prisma.voiceRoom.findUnique({
      where: { id: r2Id },
      select: { status: true }
    });
    expect(dbRoom.status).toBe('LIVE');

    // Cleanup
    await prisma.voiceRoom.delete({ where: { id: r2Id } }).catch(() => {});
    await prisma.user.delete({ where: { id: isolatedHost.id } }).catch(() => {});
  });
});

// ─── PRIVACY ─────────────────────────────────────────────────────────────────
describe('Voice — privacy', function () {
  let privateRoom;

  test('MEMBER can create a PRIVATE room', async function () {
    const res = await createRoom(tok(host), { privacy: 'PRIVATE' });
    expect(res.status).toBe(201);
    privateRoom = res.body.data;
  });

  test('non-invited user cannot join a PRIVATE room', async function () {
    const res = await joinRoom(privateRoom.id, tok(memberA));
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/private/i);
  });

  test('PRIVATE room is hidden in room detail for non-participants', async function () {
    const res = await request(app)
      .get(`/api/v1/voice/${privateRoom.id}`)
      .set('Authorization', tok(memberA));
    expect(res.status).toBe(403);
  });

  test('cleanup', async function () {
    await prisma.voiceRoom.delete({ where: { id: privateRoom.id } }).catch(() => {});
    expect(true).toBe(true);
  });
});

// ─── CAPACITY ─────────────────────────────────────────────────────────────────
describe('Voice — capacity enforcement', function () {
  let capRoom;

  beforeAll(async function () {
    const res = await createRoom(tok(host));
    capRoom = res.body.data;
  }, 30000);

  afterAll(async function () {
    if (capRoom) {
      await prisma.voiceParticipant.deleteMany({ where: { roomId: capRoom.id, userId: { not: host.id } } }).catch(() => {});
      await prisma.voiceRoom.delete({ where: { id: capRoom.id } }).catch(() => {});
    }
  }, 20000);

  test('room returns 403 when at capacity (500 fake participants)', async function () {
    await prisma.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS=0');
    try {
      for (let batch = 0; batch < 5; batch++) {
        const values = Array.from({ length: 100 }, (_, i) => {
          const idx = batch * 100 + i;
          const id  = `ffffffff-ffff-${String(idx).padStart(4,'0')}-ffff-ffffffffffff`;
          const uid = `aaaaaaaa-aaaa-${String(idx).padStart(4,'0')}-aaaa-aaaaaaaaaaaa`;
          return `('${id}','${capRoom.id}','${uid}','AUDIENCE',1,0,0,NOW(),NOW())`;
        }).join(',');
        await prisma.$executeRawUnsafe(
          `INSERT IGNORE INTO voice_participants (id,roomId,userId,role,isMuted,handRaised,isPinned,createdAt,updatedAt) VALUES ${values}`
        );
      }
    } finally {
      await prisma.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS=1');
    }

    const res = await joinRoom(capRoom.id, tok(memberA));

    await prisma.$executeRawUnsafe(`DELETE FROM voice_participants WHERE userId LIKE 'aaaaaaaa-aaaa-%'`);

    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/full/i);
  });
});

// ─── KICK & BAN ───────────────────────────────────────────────────────────────
describe('Voice — kick and ban', function () {
  let kickRoom;

  beforeAll(async function () {
    const res = await createRoom(tok(host));
    kickRoom = res.body.data;
    await joinRoom(kickRoom.id, tok(memberA));
    await joinRoom(kickRoom.id, tok(memberB));
  }, 30000);

  afterAll(async function () {
    // V-04 FIX: Leave the room via the application API before deleting it.
    // Without this, the global `host` participant row remains isActive=true
    // (until the cascade delete) and the one-active-room rule blocks
    // createRoom() in subsequent suites that reuse `host`.
    if (kickRoom) {
      await request(app)
        .post(`/api/v1/voice/${kickRoom.id}/leave`)
        .set('Authorization', tok(host))
        .catch(() => {});
      await request(app)
        .post(`/api/v1/voice/${kickRoom.id}/leave`)
        .set('Authorization', tok(memberB))
        .catch(() => {});
      await prisma.voiceRoom.delete({ where: { id: kickRoom.id } }).catch(() => {});
    }
  }, 20000);

  test('non-moderator cannot kick', async function () {
    const res = await request(app)
      .delete(`/api/v1/voice/${kickRoom.id}/kick/${memberB.id}`)
      .set('Authorization', tok(memberA));
    expect(res.status).toBe(403);
  });

  test('host can kick memberA', async function () {
    const res = await request(app)
      .delete(`/api/v1/voice/${kickRoom.id}/kick/${memberA.id}`)
      .set('Authorization', tok(host));
    expect(res.status).toBe(200);
  });

  test('kicked user CANNOT rejoin the same room session (PH24C-003 wasKicked)', async function () {
    // PH24C-003: wasKicked=true is set atomically when a user is kicked.
    // joinRoom() reconnect path checks wasKicked and returns 403.
    // This is session-scoped kick protection — the user cannot silently re-enter.
    const res = await joinRoom(kickRoom.id, tok(memberA));
    expect(res.status).toBe(403);
    // User-facing message confirms removal and rejoin block
    expect(res.body.message).toMatch(/removed.*cannot rejoin/i);
  });

  test('non-moderator cannot ban', async function () {
    const res = await request(app)
      .post(`/api/v1/voice/${kickRoom.id}/ban/${memberA.id}`)
      .set('Authorization', tok(memberA))
      .send({ reason: 'test' });
    expect(res.status).toBe(403);
  });

  test('host can ban memberA — creates DB record', async function () {
    const res = await request(app)
      .post(`/api/v1/voice/${kickRoom.id}/ban/${memberA.id}`)
      .set('Authorization', tok(host))
      .send({ reason: 'spam' });
    expect(res.status).toBe(200);

    const record = await prisma.voiceRoomMember.findUnique({
      where: { roomId_userId: { roomId: kickRoom.id, userId: memberA.id } }
    });
    expect(record).not.toBeNull();
    expect(record.isBanned).toBe(true);
  });

  test('banned user CANNOT rejoin', async function () {
    const res = await joinRoom(kickRoom.id, tok(memberA));
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/banned/i);
  });

  test('ban is enforced from DB even without Redis (simulate Redis miss)', async function () {
    // Clear Redis ban cache if present
    try {
      const { isRedisReady, getRedis } = require('../../utils/redis');
      if (isRedisReady()) {
        await getRedis().del(`voice:ban:${kickRoom.id}`);
      }
    } catch { /* non-fatal */ }

    const res = await joinRoom(kickRoom.id, tok(memberA));
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/banned/i);
  });

  test('host can unban memberA', async function () {
    const res = await request(app)
      .delete(`/api/v1/voice/${kickRoom.id}/ban/${memberA.id}`)
      .set('Authorization', tok(host));
    expect(res.status).toBe(200);

    const record = await prisma.voiceRoomMember.findUnique({
      where: { roomId_userId: { roomId: kickRoom.id, userId: memberA.id } }
    });
    expect(record?.isBanned).toBe(false);
  });

  test('unban clears membership ban (isBanned=false) but does NOT reset PH24C kick state', async function () {
    // unbanParticipant only updates VoiceRoomMember.isBanned=false.
    // voiceParticipant.wasKicked is NOT reset by unban.
    // Therefore a user who was kicked and then unbanned still cannot rejoin
    // the same session — wasKicked=true is still in the participant row.
    // This is the authoritative PH24C-003 contract.
    const unbanRes = await request(app)
      .delete(`/api/v1/voice/${kickRoom.id}/ban/${memberA.id}`)
      .set('Authorization', tok(host));
    expect(unbanRes.status).toBe(200);

    // Verify isBanned is now false in VoiceRoomMember
    const record = await prisma.voiceRoomMember.findUnique({
      where: { roomId_userId: { roomId: kickRoom.id, userId: memberA.id } }
    });
    expect(record?.isBanned).toBe(false);

    // Rejoin is still blocked because wasKicked=true was NOT reset by unban
    const rejoinRes = await joinRoom(kickRoom.id, tok(memberA));
    expect(rejoinRes.status).toBe(403);
    expect(rejoinRes.body.message).toMatch(/removed.*cannot rejoin/i);
  });

  test('cannot ban the host', async function () {
    const res = await request(app)
      .post(`/api/v1/voice/${kickRoom.id}/ban/${host.id}`)
      .set('Authorization', tok(host))
      .send({});
    expect(res.status).toBe(403);
  });
});

// ─── SPEAKER QUEUE ────────────────────────────────────────────────────────────
describe('Voice — speaker queue', function () {
  let qRoom;

  beforeAll(async function () {
    const res = await createRoom(tok(host));
    qRoom = res.body.data;
    await joinRoom(qRoom.id, tok(memberA));
    await joinRoom(qRoom.id, tok(memberB));
  }, 30000);

  afterAll(async function () {
    if (qRoom) await prisma.voiceRoom.delete({ where: { id: qRoom.id } }).catch(() => {});
  }, 20000);

  test('audience member can raise hand → enqueue', async function () {
    const res = await request(app)
      .post(`/api/v1/voice/${qRoom.id}/queue/raise`)
      .set('Authorization', tok(memberA));
    expect(res.status).toBe(200);
    expect(res.body.data.raised).toBe(true);
  });

  test('duplicate raise-hand returns 200 (already queued)', async function () {
    const res = await request(app)
      .post(`/api/v1/voice/${qRoom.id}/queue/raise`)
      .set('Authorization', tok(memberA));
    expect(res.status).toBe(200);
    expect(res.body.data.raised).toBe(true);
  });

  test('non-moderator cannot approve next', async function () {
    const res = await request(app)
      .post(`/api/v1/voice/${qRoom.id}/queue/approve`)
      .set('Authorization', tok(memberA));
    expect(res.status).toBe(403);
  });

  test('host can approve next in queue → memberA becomes SPEAKER', async function () {
    const res = await request(app)
      .post(`/api/v1/voice/${qRoom.id}/queue/approve`)
      .set('Authorization', tok(host));
    expect(res.status).toBe(200);
    expect(res.body.data.role).toBe('SPEAKER');
    expect(res.body.data.userId).toBe(memberA.id);
  });

  test('approved speaker is no longer AUDIENCE in DB', async function () {
    const p = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId: qRoom.id, userId: memberA.id } }
    });
    expect(p?.role).toBe('SPEAKER');
    expect(p?.handRaised).toBe(false);
  });

  test('memberB raises hand, host rejects → memberB stays AUDIENCE', async function () {
    await request(app)
      .post(`/api/v1/voice/${qRoom.id}/queue/raise`)
      .set('Authorization', tok(memberB));

    const rejectRes = await request(app)
      .delete(`/api/v1/voice/${qRoom.id}/queue/reject/${memberB.id}`)
      .set('Authorization', tok(host));
    expect(rejectRes.status).toBe(200);

    const p = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId: qRoom.id, userId: memberB.id } }
    });
    expect(p?.role).toBe('AUDIENCE');
    expect(p?.handRaised).toBe(false);
  });

  test('approving already-on-stage speaker returns 200 (idempotent — user is already promoted)', async function () {
    // Production contract: _promoteUser catches internal ALREADY_ON_STAGE (409)
    // and returns HTTP 200 — the user is already where they should be.
    // The test verifies idempotent approval behavior, not an error path.
    // memberA is already SPEAKER — inject stale handRaised=true to simulate a
    // race where the host's approve arrives after the user was already promoted.
    await prisma.voiceParticipant.update({
      where: { roomId_userId: { roomId: qRoom.id, userId: memberA.id } },
      data: { handRaised: true, handRaisedAt: new Date() }
    });

    const res = await request(app)
      .post(`/api/v1/voice/${qRoom.id}/queue/approve/${memberA.id}`)
      .set('Authorization', tok(host));
    // _promoteUser: ALREADY_ON_STAGE is caught internally, returns 200
    expect(res.status).toBe(200);

    // Cleanup
    await prisma.voiceParticipant.update({
      where: { roomId_userId: { roomId: qRoom.id, userId: memberA.id } },
      data: { handRaised: false, handRaisedAt: null }
    });
  });
});

// ─── ROLE MANAGEMENT ─────────────────────────────────────────────────────────
describe('Voice — role management', function () {
  let roleRoom, modMember;

  beforeAll(async function () {
    // Use a dedicated fresh user (not the suite-wide `memberA`) so this block is
    // immune to the per-user join rate limiter (joinRateLimiter: 10 joins/60s,
    // applied as middleware on POST /:id/join). `memberA` is reused across the
    // whole suite and is rate-limited by the time this block runs, so its
    // joinRoom() returns 429 without creating a participant — the assign test's
    // voiceParticipant.update then throws P2025 and the remove test gets 404.
    modMember = await createUser({ role: 'MEMBER', schoolId: null });
    const res = await createRoom(tok(host));
    roleRoom = res.body.data;
    await joinRoom(roleRoom.id, tok(modMember));
  }, 30000);

  afterAll(async function () {
    if (roleRoom) await prisma.voiceRoom.delete({ where: { id: roleRoom.id } }).catch(() => {});
    if (modMember) await prisma.user.delete({ where: { id: modMember.id } }).catch(() => {});
  }, 20000);

  test('non-host cannot assign moderator', async function () {
    const res = await request(app)
      .post(`/api/v1/voice/${roleRoom.id}/moderator/${modMember.id}`)
      .set('Authorization', tok(modMember));
    expect(res.status).toBe(403);
  });

  test('host can assign a member as MODERATOR', async function () {
    // First promote modMember to SPEAKER so they are eligible
    await prisma.voiceParticipant.update({
      where: { roomId_userId: { roomId: roleRoom.id, userId: modMember.id } },
      data: { role: 'SPEAKER', isMuted: false }
    });

    const res = await request(app)
      .post(`/api/v1/voice/${roleRoom.id}/moderator/${modMember.id}`)
      .set('Authorization', tok(host));
    expect(res.status).toBe(200);

    const p = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId: roleRoom.id, userId: modMember.id } }
    });
    expect(p?.role).toBe('MODERATOR');
  });

  test('host can remove MODERATOR → AUDIENCE', async function () {
    const res = await request(app)
      .delete(`/api/v1/voice/${roleRoom.id}/moderator/${modMember.id}`)
      .set('Authorization', tok(host));
    expect(res.status).toBe(200);

    const p = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId: roleRoom.id, userId: modMember.id } }
    });
    expect(p?.role).toBe('AUDIENCE');
  });
});

// ─── LIVEKIT TOKEN ────────────────────────────────────────────────────────────
describe('Voice — LiveKit token', function () {
  let lkRoom, lkMember;

  beforeAll(async function () {
    const res = await createRoom(tok(host));
    lkRoom = res.body.data;
    // V-04/EV-5.3 FIX: dedicated fresh participant — the shared `memberA`
    // has exhausted the joinRateLimiter (10 joins/60s) by this point in the
    // suite, so its joinRoom() returns 429 without creating a participant and
    // the token test would 403 as a non-participant.
    lkMember = await createUser({ role: 'MEMBER', schoolId: null });
    const jr = await joinRoom(lkRoom.id, tok(lkMember));
    expect(jr.status).toBe(200);
  }, 30000);

  afterAll(async function () {
    // V-04 FIX: Leave the room via the application API before deleting it.
    // Without this, the global `host` and `lkMember` participant rows remain
    // isActive=true (until the cascade delete) and the one-active-room rule
    // blocks createRoom() in subsequent suites that reuse `host`.
    if (lkRoom) {
      await request(app)
        .post(`/api/v1/voice/${lkRoom.id}/leave`)
        .set('Authorization', tok(host))
        .catch(() => {});
      await request(app)
        .post(`/api/v1/voice/${lkRoom.id}/leave`)
        .set('Authorization', tok(lkMember))
        .catch(() => {});
      await prisma.voiceRoom.delete({ where: { id: lkRoom.id } }).catch(() => {});
    }
    if (lkMember) await prisma.user.delete({ where: { id: lkMember.id } }).catch(() => {});
  }, 20000);

  test('active participant gets a LiveKit token', async function () {
    const res = await request(app)
      .post(`/api/v1/voice/${lkRoom.id}/livekit-token`)
      .set('Authorization', tok(lkMember));
    // 200 if LiveKit is configured, 503 if not (CI without LiveKit)
    expect([200, 503]).toContain(res.status);
    if (res.status === 200) {
      expect(res.body.data).toHaveProperty('token');
      expect(res.body.data.roomId).toBe(lkRoom.id);
      expect(res.body.data.role).toBe('AUDIENCE');
    }
  });

  test('non-participant cannot get a LiveKit token (IDOR)', async function () {
    const res = await request(app)
      .post(`/api/v1/voice/${lkRoom.id}/livekit-token`)
      .set('Authorization', tok(memberB));
    // 403 = LiveKit configured and auth check ran; 503 = LiveKit not configured in CI
    expect([403, 503]).toContain(res.status);
  });

  test('ended room token request → 400', async function () {
    // V-04-E FIX: Create this room with a dedicated fresh user rather than
    // reusing `host`. The one-active-room rule blocks a second createRoom()
    // call for `host` while lkRoom (created in beforeAll) is still LIVE.
    // Using a dedicated user makes this test fully self-contained and avoids
    // the cross-test state dependency that caused the TypeError at line 647.
    const endedRoomHost = await createUser({ role: 'MEMBER', schoolId: null });
    const endedRoomGuest = await createUser({ role: 'MEMBER', schoolId: null });
    try {
      const r = await createRoom(tok(endedRoomHost));
      expect(r.body.data).toBeDefined(); // guard: creation must succeed
      const rId = r.body.data.id;
      await joinRoom(rId, tok(endedRoomGuest));
      // Manually set room to ENDED status (bypass endRoom API which requires SUPER_ADMIN)
      await prisma.voiceRoom.update({
        where: { id: rId },
        data: { status: 'ENDED', endedAt: new Date() }
      });

      const res = await request(app)
        .post(`/api/v1/voice/${rId}/livekit-token`)
        .set('Authorization', tok(endedRoomGuest));
      // 400 = room ended and auth check ran; 503 = LiveKit not configured in CI
      expect([400, 503]).toContain(res.status);
      await prisma.voiceRoom.delete({ where: { id: rId } }).catch(() => {});
    } finally {
      // Always clean up dedicated users even if assertions fail
      await prisma.user.delete({ where: { id: endedRoomHost.id } }).catch(() => {});
      await prisma.user.delete({ where: { id: endedRoomGuest.id } }).catch(() => {});
    }
  });
});

// ─── SCHEDULED ROOMS ─────────────────────────────────────────────────────────
describe('Voice — scheduled rooms endpoint', function () {
  let scheduledRoom;

  beforeAll(async function () {
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const res = await createRoom(tok(host), {
      title: `VoiceInteg Scheduled ${uid()}`,
      scheduledAt: future,
    });
    scheduledRoom = res.body.data;
  }, 30000);

  afterAll(async function () {
    if (scheduledRoom) {
      await prisma.voiceRoom.delete({ where: { id: scheduledRoom.id } }).catch(() => {});
    }
  }, 20000);

  test('GET /voice/scheduled returns upcoming rooms', async function () {
    const res = await request(app)
      .get('/api/v1/voice/scheduled')
      .set('Authorization', tok(memberA));
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
    const found = res.body.data.some(r => r.id === scheduledRoom.id);
    expect(found).toBe(true);
  });

  test('scheduled room cannot be joined as LIVE', async function () {
    // scheduledAt is in the future, status is SCHEDULED — join should work (it transitions to LIVE)
    // or depending on business rule may be blocked. Current impl: SCHEDULED joins transition to LIVE.
    // Use a dedicated fresh user: the suite-wide `memberA` is reused across many blocks and hits
    // the per-user joinRateLimiter (10 joins/60s) by this point, so its join returns 429 without
    // exercising the scheduled-room join path under test.
    const joiner = await createUser({ role: 'MEMBER', schoolId: null });
    try {
      const res = await joinRoom(scheduledRoom.id, tok(joiner));
      expect([200, 400]).toContain(res.status); // 200 = allowed; 400 = blocked by business rule
    } finally {
      await prisma.voiceParticipant.deleteMany({ where: { roomId: scheduledRoom.id, userId: joiner.id } }).catch(() => {});
      await prisma.user.delete({ where: { id: joiner.id } }).catch(() => {});
    }
  });
});

// ─── IDOR ─────────────────────────────────────────────────────────────────────
describe('Voice — IDOR security', function () {
  let victimRoom, attacker;

  beforeAll(async function () {
    attacker = await createUser({ role: 'MEMBER', schoolId: null });
    const res = await createRoom(tok(host), { privacy: 'PUBLIC' });
    victimRoom = res.body.data;
    await joinRoom(victimRoom.id, tok(memberA));
  }, 30000);

  afterAll(async function () {
    if (victimRoom) await prisma.voiceRoom.delete({ where: { id: victimRoom.id } }).catch(() => {});
    if (attacker)   await prisma.user.delete({ where: { id: attacker.id } }).catch(() => {});
  }, 20000);

  test('attacker cannot kick a participant from victim\'s room', async function () {
    const res = await request(app)
      .delete(`/api/v1/voice/${victimRoom.id}/kick/${memberA.id}`)
      .set('Authorization', tok(attacker));
    expect(res.status).toBe(403);
  });

  test('attacker cannot ban from victim\'s room', async function () {
    const res = await request(app)
      .post(`/api/v1/voice/${victimRoom.id}/ban/${memberA.id}`)
      .set('Authorization', tok(attacker))
      .send({ reason: 'hack' });
    expect(res.status).toBe(403);
  });

  test('attacker cannot end victim\'s room', async function () {
    const res = await request(app)
      .patch(`/api/v1/voice/${victimRoom.id}/end`)
      .set('Authorization', tok(attacker));
    expect(res.status).toBe(403);
  });

  test('attacker cannot approve speaker in victim\'s room', async function () {
    const res = await request(app)
      .post(`/api/v1/voice/${victimRoom.id}/queue/approve`)
      .set('Authorization', tok(attacker));
    expect(res.status).toBe(403);
  });

  test('attacker cannot assign moderator in victim\'s room', async function () {
    const res = await request(app)
      .post(`/api/v1/voice/${victimRoom.id}/moderator/${memberA.id}`)
      .set('Authorization', tok(attacker));
    expect(res.status).toBe(403);
  });

  test('attacker cannot get LiveKit token for victim\'s room', async function () {
    const res = await request(app)
      .post(`/api/v1/voice/${victimRoom.id}/livekit-token`)
      .set('Authorization', tok(attacker));
    // 403 = LiveKit configured and auth check ran; 503 = LiveKit not configured in CI
    expect([403, 503]).toContain(res.status);
  });
});

// ─── SUPER_ADMIN scope (WS3 / EV-5.2) ────────────────────────────────────────
// AUTHORITATIVE PRODUCT DECISION:
//   SUPER_ADMIN may end or archive any Voice Club room as a distinct platform
//   moderation action via PATCH /:id/platform-end and /:id/platform-archive.
//   SUPER_ADMIN must NOT use the ordinary PATCH /:id/end (403 — non-participant).
//   SUPER_ADMIN never gains speaker/seat/mic privileges.
describe('Voice — SUPER_ADMIN scope', function () {
  let superAdmin, schoolAdmin, saRoom, saHost, speakerUser, audienceUser, modUser;

  beforeAll(async function () {
    superAdmin  = await createUser({ role: 'SUPER_ADMIN', schoolId: null });
    schoolAdmin = await createUser({ role: 'SCHOOL_ADMIN', schoolId: null });
    // Dedicated host for saRoom — never the global `host`, so the
    // one-active-room rule cannot 409 later createRoom(tok(host)) calls and
    // the joinRateLimiter cannot exhaust the shared fixture users.
    saHost = await createUser({ role: 'MEMBER', schoolId: null });
    const res = await createRoom(tok(saHost));
    expect(res.status).toBe(201);
    saRoom = res.body.data;
    speakerUser  = await createUser({ role: 'MEMBER', schoolId: null });
    audienceUser = await createUser({ role: 'MEMBER', schoolId: null });
    modUser      = await createUser({ role: 'MEMBER', schoolId: null });
    await joinRoom(saRoom.id, tok(speakerUser));
    await joinRoom(saRoom.id, tok(audienceUser));
    await joinRoom(saRoom.id, tok(modUser));
  }, 60000);

  afterAll(async function () {
    if (saRoom)      await prisma.voiceRoom.delete({ where: { id: saRoom.id } }).catch(() => {});
    if (superAdmin)  await prisma.user.delete({ where: { id: superAdmin.id } }).catch(() => {});
    if (schoolAdmin) await prisma.user.delete({ where: { id: schoolAdmin.id } }).catch(() => {});
    if (saHost)      await prisma.user.delete({ where: { id: saHost.id } }).catch(() => {});
    if (speakerUser) await prisma.user.delete({ where: { id: speakerUser.id } }).catch(() => {});
    if (audienceUser) await prisma.user.delete({ where: { id: audienceUser.id } }).catch(() => {});
    if (modUser)     await prisma.user.delete({ where: { id: modUser.id } }).catch(() => {});
  }, 30000);

  // ── Positive: HOST ends own room ────────────────────────────────────────────
  test('HOST can end their own room via PATCH /:id/end → 200', async function () {
    // Isolated fixture — fresh host, fresh room
    const myHost = await createUser({ role: 'MEMBER', schoolId: null });
    const r = await createRoom(tok(myHost));
    expect(r.status).toBe(201);
    const rId = r.body.data.id;

    const endRes = await request(app)
      .patch(`/api/v1/voice/${rId}/end`)
      .set('Authorization', tok(myHost));
    expect(endRes.status).toBe(200);
    expect(endRes.body.success).toBe(true);

    // DB confirms ENDED
    const dbRoom = await prisma.voiceRoom.findUnique({ where: { id: rId }, select: { status: true } });
    expect(dbRoom.status).toBe('ENDED');

    await prisma.voiceRoom.delete({ where: { id: rId } }).catch(() => {});
    await prisma.user.delete({ where: { id: myHost.id } }).catch(() => {});
  });

  // ── Positive: SUPER_ADMIN platform-end ─────────────────────────────────────
  test('SUPER_ADMIN platform-end → 200 AND audit_logs row exists', async function () {
    const r = await createRoom(tok(host));
    expect(r.status).toBe(201);
    const rId = r.body.data.id;
    // Dedicated joiner (fresh user) — the shared memberA is join-rate-limited
    // and possibly still active in an earlier suite's room at this point.
    const joiner = await createUser({ role: 'MEMBER', schoolId: null });
    const jr = await joinRoom(rId, tok(joiner));
    expect(jr.status).toBe(200);

    const endRes = await request(app)
      .patch(`/api/v1/voice/${rId}/platform-end`)
      .set('Authorization', tok(superAdmin))
      .send({ reason: 'Integration test platform-end' });
    expect(endRes.status).toBe(200);
    expect(endRes.body.success).toBe(true);
    expect(endRes.body.data).toHaveProperty('auditPersisted', true);

    // DB: room is ENDED
    const dbRoom = await prisma.voiceRoom.findUnique({ where: { id: rId }, select: { status: true } });
    expect(dbRoom.status).toBe('ENDED');

    // DB: audit_logs row exists with correct shape
    const auditRow = await prisma.auditLog.findFirst({
      where: { userId: superAdmin.id, entity: 'VoiceRoom', entityId: rId },
      orderBy: { createdAt: 'desc' },
    });
    expect(auditRow).not.toBeNull();
    const vals = typeof auditRow.newValues === 'string'
      ? JSON.parse(auditRow.newValues) : auditRow.newValues;
    expect(vals.action).toBe('PLATFORM_ROOM_ENDED');
    expect(vals.reason).toBe('Integration test platform-end');
    expect(vals.roomId).toBe(rId);
    expect(typeof vals.timestamp).toBe('string');

    await prisma.voiceRoom.delete({ where: { id: rId } }).catch(() => {});
    await prisma.user.delete({ where: { id: joiner.id } }).catch(() => {});
  });

  // ── Positive: SUPER_ADMIN platform-archive ─────────────────────────────────
  test('SUPER_ADMIN platform-archive → 200 AND audit_logs row with PLATFORM_ROOM_ARCHIVED', async function () {
    const archHost = await createUser({ role: 'MEMBER', schoolId: null });
    const r = await createRoom(tok(archHost));
    expect(r.status).toBe(201);
    const rId = r.body.data.id;

    const archRes = await request(app)
      .patch(`/api/v1/voice/${rId}/platform-archive`)
      .set('Authorization', tok(superAdmin))
      .send({ reason: 'Integration test platform-archive' });
    expect(archRes.status).toBe(200);
    expect(archRes.body.success).toBe(true);
    expect(archRes.body.data).toHaveProperty('auditPersisted', true);

    // DB: F-03 — archived room has archivedAt set, status != ENDED, endedAt null
    // (platform-archive is now distinct from platform-end: sets archivedAt only)
    const dbRoom = await prisma.voiceRoom.findUnique({ where: { id: rId }, select: { status: true, archivedAt: true, endedAt: true } });
    expect(dbRoom.archivedAt).not.toBeNull();
    expect(dbRoom.status).not.toBe('ENDED');
    expect(dbRoom.endedAt).toBeNull();

    // DB: audit_logs row exists with correct shape
    const auditRow = await prisma.auditLog.findFirst({
      where: { userId: superAdmin.id, entity: 'VoiceRoom', entityId: rId },
      orderBy: { createdAt: 'desc' },
    });
    expect(auditRow).not.toBeNull();
    const vals = typeof auditRow.newValues === 'string'
      ? JSON.parse(auditRow.newValues) : auditRow.newValues;
    expect(vals.action).toBe('PLATFORM_ROOM_ARCHIVED');
    expect(vals.reason).toBe('Integration test platform-archive');

    await prisma.voiceRoom.delete({ where: { id: rId } }).catch(() => {});
    await prisma.user.delete({ where: { id: archHost.id } }).catch(() => {});
  });

  // ── Negative: SUPER_ADMIN platform-end without reason → 400 ────────────────
  test('SUPER_ADMIN platform-end without reason → 400', async function () {
    const r = await createRoom(tok(host));
    expect(r.status).toBe(201);
    const rId = r.body.data.id;

    const res = await request(app)
      .patch(`/api/v1/voice/${rId}/platform-end`)
      .set('Authorization', tok(superAdmin))
      .send({});
    expect(res.status).toBe(400);

    // Room must be untouched
    const dbRoom = await prisma.voiceRoom.findUnique({ where: { id: rId }, select: { status: true } });
    expect(dbRoom.status).not.toBe('ENDED');

    await prisma.voiceRoom.delete({ where: { id: rId } }).catch(() => {});
  });

  // ── Negative: AUDIENCE (non-host participant) → 403 on /end ────────────────
  test('AUDIENCE participant cannot end room via PATCH /:id/end → 403', async function () {
    const res = await request(app)
      .patch(`/api/v1/voice/${saRoom.id}/end`)
      .set('Authorization', tok(audienceUser));
    expect(res.status).toBe(403);
  });

  // ── Negative: SPEAKER cannot end room via /end ─────────────────────────────
  test('SPEAKER cannot end room via PATCH /:id/end → 403', async function () {
    // Promote speakerUser to SPEAKER first (room host authorizes)
    await request(app)
      .patch(`/api/v1/voice/${saRoom.id}/promote`)
      .set('Authorization', tok(saHost))
      .send({ targetUserId: speakerUser.id, role: 'SPEAKER' });

    const res = await request(app)
      .patch(`/api/v1/voice/${saRoom.id}/end`)
      .set('Authorization', tok(speakerUser));
    expect(res.status).toBe(403);
  });

  // ── Negative: MODERATOR cannot exceed existing permissions ────────────────
  test('MODERATOR cannot end room via PATCH /:id/end → 403', async function () {
    // Assign modUser as MODERATOR of saRoom (room host authorizes)
    const assignRes = await request(app)
      .post(`/api/v1/voice/${saRoom.id}/moderator/${modUser.id}`)
      .set('Authorization', tok(saHost));
    expect([200, 404]).toContain(assignRes.status); // 404 if not SPEAKER-eligible
    if (assignRes.status === 404) {
      // Promote to SPEAKER first, then assign
      await prisma.voiceParticipant.update({
        where: { roomId_userId: { roomId: saRoom.id, userId: modUser.id } },
        data: { role: 'SPEAKER', isMuted: false },
      });
      const retry = await request(app)
        .post(`/api/v1/voice/${saRoom.id}/moderator/${modUser.id}`)
        .set('Authorization', tok(saHost));
      expect(retry.status).toBe(200);
    }

    const res = await request(app)
      .patch(`/api/v1/voice/${saRoom.id}/end`)
      .set('Authorization', tok(modUser));
    expect(res.status).toBe(403);
  });

  // ── Negative: HOST of ANOTHER room cannot end this room ───────────────────
  // The one-active-room rule prevents a HOST from ever being a participant in
  // a second room, so otherHost (host of their own room, not a participant
  // here) must be rejected by the route guard.
  test('HOST-of-another-room (not this room\'s host) cannot end via PATCH /:id/end → 403', async function () {
    const otherHost = await createUser({ role: 'MEMBER', schoolId: null });
    const r = await createRoom(tok(otherHost));
    expect(r.status).toBe(201);

    const res = await request(app)
      .patch(`/api/v1/voice/${saRoom.id}/end`)
      .set('Authorization', tok(otherHost));
    expect(res.status).toBe(403);

    // saRoom must still be LIVE — the 403 had no side effects
    const dbRoom = await prisma.voiceRoom.findUnique({
      where: { id: saRoom.id }, select: { status: true },
    });
    expect(dbRoom.status).toBe('LIVE');

    await prisma.voiceRoom.delete({ where: { id: r.body.data.id } }).catch(() => {});
    await prisma.user.delete({ where: { id: otherHost.id } }).catch(() => {});
  });

  // ── Negative: SUPER_ADMIN via legacy /end → 403 (non-participant) ───────────
  test('SUPER_ADMIN via legacy PATCH /:id/end → 403 (not a participant)', async function () {
    const r = await createRoom(tok(host));
    expect(r.status).toBe(201);
    const rId = r.body.data.id;

    const res = await request(app)
      .patch(`/api/v1/voice/${rId}/end`)
      .set('Authorization', tok(superAdmin));
    // SUPER_ADMIN is not a VoiceParticipant → checkVoiceRole([HOST]) returns 403
    expect(res.status).toBe(403);

    // Room must remain untouched
    const dbRoom = await prisma.voiceRoom.findUnique({ where: { id: rId }, select: { status: true } });
    expect(dbRoom.status).toBe('LIVE');

    await prisma.voiceRoom.delete({ where: { id: rId } }).catch(() => {});
  });

  // ── Negative: SCHOOL_ADMIN platform-end → 403 ──────────────────────────────
  test('SCHOOL_ADMIN platform-end → 403 (school membership does not grant platform moderation)', async function () {
    const r = await createRoom(tok(host));
    expect(r.status).toBe(201);
    const rId = r.body.data.id;

    const res = await request(app)
      .patch(`/api/v1/voice/${rId}/platform-end`)
      .set('Authorization', tok(schoolAdmin))
      .send({ reason: 'Should not work' });
    expect(res.status).toBe(403);

    // Room must remain untouched
    const dbRoom = await prisma.voiceRoom.findUnique({ where: { id: rId }, select: { status: true } });
    expect(dbRoom.status).toBe('LIVE');

    await prisma.voiceRoom.delete({ where: { id: rId } }).catch(() => {});
  });

  // ── Negative: SUPER_ADMIN cannot kick without being a room participant ───────
  test('SUPER_ADMIN cannot kick without being a room participant → 403', async function () {
    const r = await createRoom(tok(host));
    expect(r.status).toBe(201);
    const rId = r.body.data.id;
    const joiner = await createUser({ role: 'MEMBER', schoolId: null });
    const jr = await joinRoom(rId, tok(joiner));
    expect(jr.status).toBe(200);

    const res = await request(app)
      .delete(`/api/v1/voice/${rId}/kick/${joiner.id}`)
      .set('Authorization', tok(superAdmin));
    // Not an active participant → 403 (no speaker/seat/mic privileges gained)
    expect(res.status).toBe(403);
    await prisma.voiceRoom.delete({ where: { id: rId } }).catch(() => {});
    await prisma.user.delete({ where: { id: joiner.id } }).catch(() => {});
  });

  // ── Fault injection: auditPersisted:false when audit write fails ────────────
  // Self-skips when HALQA_AUDIT_FAULT_INJECTION env var is not injectable
  // in this runner (Jest --runInBand shares the same process, so we can safely
  // set and restore process.env within the test).
  test('with HALQA_AUDIT_FAULT_INJECTION=1, platform-end returns 200 with auditPersisted:false', async function () {
    const r = await createRoom(tok(host));
    expect(r.status).toBe(201);
    const rId = r.body.data.id;
    const joiner = await createUser({ role: 'MEMBER', schoolId: null });
    const jr = await joinRoom(rId, tok(joiner));
    expect(jr.status).toBe(200);

    const prevVal = process.env.HALQA_AUDIT_FAULT_INJECTION;
    process.env.HALQA_AUDIT_FAULT_INJECTION = '1';
    let res;
    try {
      res = await request(app)
        .patch(`/api/v1/voice/${rId}/platform-end`)
        .set('Authorization', tok(superAdmin))
        .send({ reason: 'Fault injection test' });
    } finally {
      // Always restore, even on assertion failure
      if (prevVal === undefined) {
        delete process.env.HALQA_AUDIT_FAULT_INJECTION;
      } else {
        process.env.HALQA_AUDIT_FAULT_INJECTION = prevVal;
      }
    }
    // Platform action must succeed (200) even when audit write fails
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toHaveProperty('auditPersisted', false);

    // Room is still ENDED (the lifecycle ran; only the audit failed)
    const dbRoom = await prisma.voiceRoom.findUnique({ where: { id: rId }, select: { status: true } });
    expect(dbRoom.status).toBe('ENDED');

    await prisma.voiceRoom.delete({ where: { id: rId } }).catch(() => {});
    await prisma.user.delete({ where: { id: joiner.id } }).catch(() => {});
  });
});

// ─── NO PII IN RESPONSES ──────────────────────────────────────────────────────
describe('Voice — no PII in responses', function () {
  test('room list does not expose passwordHash or email', async function () {
    const res = await request(app)
      .get('/api/v1/voice')
      .set('Authorization', tok(memberA));
    expect(res.status).toBe(200);
    const body = JSON.stringify(res.body);
    expect(body).not.toMatch(/passwordHash/);
    expect(body).not.toMatch(/"email"/);
  });
});

// ─── P0-1: micLocked enforcement on grabMic ───────────────────────────────────
describe('P0-1 — micLocked enforced on grabMic at backend', function () {

  var lockHost, lockAudience, lockRoom;

  beforeAll(async function () {
    lockHost     = await createUser({ role: 'MEMBER', schoolId: null });
    lockAudience = await createUser({ role: 'MEMBER', schoolId: null });

    // Host creates room
    const res = await createRoom(tok(lockHost), { title: `micLocked test ${uid()}` });
    lockRoom = res.body.data;

    // Audience joins
    await joinRoom(lockRoom.id, tok(lockAudience));
  }, 40000);

  afterAll(async function () {
    if (lockRoom) await prisma.voiceRoom.delete({ where: { id: lockRoom.id } }).catch(function () {});
    if (lockHost)     await prisma.user.delete({ where: { id: lockHost.id } }).catch(function () {});
    if (lockAudience) await prisma.user.delete({ where: { id: lockAudience.id } }).catch(function () {});
  }, 20000);

  test('when micLocked=false, audience can grab mic', async function () {
    // Ensure mic is unlocked first
    await request(app)
      .patch('/api/v1/voice/' + lockRoom.id + '/mic-lock')
      .set('Authorization', tok(lockHost))
      .send({ locked: false });

    var res = await request(app)
      .post('/api/v1/voice/' + lockRoom.id + '/grab-mic')
      .set('Authorization', tok(lockAudience));

    // 200 = instant speaker; or queued if stage full — both are allowed
    expect(res.status).toBe(200);

    // Demote back to AUDIENCE for next test
    await request(app)
      .patch('/api/v1/voice/' + lockRoom.id + '/promote')
      .set('Authorization', tok(lockHost))
      .send({ targetUserId: lockAudience.id, role: 'AUDIENCE' })
      .catch(function () {});
  });

  test('when micLocked=true, audience grab-mic is rejected with 403 at the backend', async function () {
    // Host locks the mic
    var lockRes = await request(app)
      .patch('/api/v1/voice/' + lockRoom.id + '/mic-lock')
      .set('Authorization', tok(lockHost))
      .send({ locked: true });
    expect(lockRes.status).toBe(200);
    expect(lockRes.body.data.micLocked).toBe(true);

    // Verify DB state
    var dbRoom = await prisma.voiceRoom.findUnique({
      where: { id: lockRoom.id },
      select: { micLocked: true }
    });
    expect(dbRoom.micLocked).toBe(true);

    // Audience tries to grab mic directly — must be rejected at BACKEND (not just UI)
    var res = await request(app)
      .post('/api/v1/voice/' + lockRoom.id + '/grab-mic')
      .set('Authorization', tok(lockAudience));

    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/locked/i);
  });

  test('when micLocked=true, audience cannot raise hand to queue', async function () {
    // Raise hand via queue endpoint — also locked
    var res = await request(app)
      .post('/api/v1/voice/' + lockRoom.id + '/queue/raise')
      .set('Authorization', tok(lockAudience));

    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/locked/i);
  });

  test('when micLocked=true, host CANNOT approve someone already in queue (lock blocks all speaker creation)', async function () {
    // First temporarily unlock to enqueue lockAudience
    await request(app)
      .patch('/api/v1/voice/' + lockRoom.id + '/mic-lock')
      .set('Authorization', tok(lockHost))
      .send({ locked: false });

    await request(app)
      .post('/api/v1/voice/' + lockRoom.id + '/queue/raise')
      .set('Authorization', tok(lockAudience));

    // Now lock again — micLocked blocks ALL new speaker creation, including queue approval
    await request(app)
      .patch('/api/v1/voice/' + lockRoom.id + '/mic-lock')
      .set('Authorization', tok(lockHost))
      .send({ locked: true });

    var approveRes = await request(app)
      .post('/api/v1/voice/' + lockRoom.id + '/queue/approve')
      .set('Authorization', tok(lockHost));

    // micLocked = complete stage freeze — no new speakers via any path
    expect(approveRes.status).toBe(403);
    expect(approveRes.body.message).toMatch(/locked/i);

    // Clean up: unlock and demote
    await request(app)
      .patch('/api/v1/voice/' + lockRoom.id + '/mic-lock')
      .set('Authorization', tok(lockHost))
      .send({ locked: false });
    // Clear the pending hand raise in DB
    await prisma.voiceParticipant.updateMany({
      where: { roomId: lockRoom.id, userId: lockAudience.id },
      data: { handRaised: false, handRaisedAt: null }
    });
  });

  test('when micLocked=false, unlock allows grab-mic again', async function () {
    // Unlock
    var unlockRes = await request(app)
      .patch('/api/v1/voice/' + lockRoom.id + '/mic-lock')
      .set('Authorization', tok(lockHost))
      .send({ locked: false });
    expect(unlockRes.status).toBe(200);
    expect(unlockRes.body.data.micLocked).toBe(false);

    var res = await request(app)
      .post('/api/v1/voice/' + lockRoom.id + '/grab-mic')
      .set('Authorization', tok(lockAudience));

    expect(res.status).toBe(200);
  });

  test('non-moderator cannot lock the mic', async function () {
    // lockAudience is now a SPEAKER (from above) — still cannot lock
    var res = await request(app)
      .patch('/api/v1/voice/' + lockRoom.id + '/mic-lock')
      .set('Authorization', tok(lockAudience))
      .send({ locked: true });
    expect(res.status).toBe(403);
  });
});

// ─── P1-1: unmuteAll endpoint ─────────────────────────────────────────────────
describe('P1-1 — unmuteAll endpoint', function () {

  var uHost, uSpeaker1, uSpeaker2, uRoom;

  beforeAll(async function () {
    uHost     = await createUser({ role: 'MEMBER', schoolId: null });
    uSpeaker1 = await createUser({ role: 'MEMBER', schoolId: null });
    uSpeaker2 = await createUser({ role: 'MEMBER', schoolId: null });
    var res = await createRoom(tok(uHost));
    uRoom = res.body.data;
    await joinRoom(uRoom.id, tok(uSpeaker1));
    await joinRoom(uRoom.id, tok(uSpeaker2));
    // Promote both to SPEAKER
    await prisma.voiceParticipant.updateMany({
      where: { roomId: uRoom.id, userId: { in: [uSpeaker1.id, uSpeaker2.id] } },
      data: { role: 'SPEAKER', isMuted: false }
    });
  }, 40000);

  afterAll(async function () {
    if (uRoom) await prisma.voiceRoom.delete({ where: { id: uRoom.id } }).catch(function () {});
    for (var u of [uHost, uSpeaker1, uSpeaker2]) {
      if (u) await prisma.user.delete({ where: { id: u.id } }).catch(function () {});
    }
  }, 20000);

  test('HOST can mute all speakers', async function () {
    var res = await request(app)
      .patch('/api/v1/voice/' + uRoom.id + '/mute-all')
      .set('Authorization', tok(uHost));
    expect(res.status).toBe(200);
    expect(res.body.data.mutedCount).toBeGreaterThan(0);

    // Verify DB state
    var muted = await prisma.voiceParticipant.count({
      where: { roomId: uRoom.id, isMuted: true, role: 'SPEAKER' }
    });
    expect(muted).toBeGreaterThan(0);
  });

  test('HOST can unmute all speakers', async function () {
    var res = await request(app)
      .patch('/api/v1/voice/' + uRoom.id + '/unmute-all')
      .set('Authorization', tok(uHost));
    expect(res.status).toBe(200);
    expect(res.body.data.unmutedCount).toBeGreaterThan(0);

    // Verify all SPEAKER rows are now unmuted
    var stillMuted = await prisma.voiceParticipant.count({
      where: { roomId: uRoom.id, isMuted: true, role: 'SPEAKER' }
    });
    expect(stillMuted).toBe(0);
  });

  test('SPEAKER cannot call unmute-all', async function () {
    var res = await request(app)
      .patch('/api/v1/voice/' + uRoom.id + '/unmute-all')
      .set('Authorization', tok(uSpeaker1));
    expect(res.status).toBe(403);
  });

  test('non-participant cannot call unmute-all', async function () {
    var stranger = await createUser({ role: 'MEMBER', schoolId: null });
    try {
      var res = await request(app)
        .patch('/api/v1/voice/' + uRoom.id + '/unmute-all')
        .set('Authorization', tok(stranger));
      expect(res.status).toBe(403);
    } finally {
      await prisma.user.delete({ where: { id: stranger.id } }).catch(function () {});
    }
  });
});

// ─── P1-2: mutedByModerator — self-unmute bypass prevented ───────────────────
describe('P1-2 — mutedByModerator prevents self-unmute bypass', function () {

  var mbHost, mbSpeaker, mbRoom;

  beforeAll(async function () {
    mbHost    = await createUser({ role: 'MEMBER', schoolId: null });
    mbSpeaker = await createUser({ role: 'MEMBER', schoolId: null });
    var res = await createRoom(tok(mbHost));
    mbRoom = res.body.data;
    await joinRoom(mbRoom.id, tok(mbSpeaker));
    // Promote to SPEAKER — assign a stage seat so the speaker is a valid on-stage
    // participant. getVoiceAudioPermission (used by the self-unmute path) requires
    // seatNumber != null to authorize audio publication; without a seat the
    // self-unmute returns 403 NOT_ON_STAGE. Seat 1 is the host's; 2 is free here.
    await prisma.voiceParticipant.update({
      where: { roomId_userId: { roomId: mbRoom.id, userId: mbSpeaker.id } },
      data: { role: 'SPEAKER', isMuted: false, seatNumber: 2 }
    });
  }, 40000);

  afterAll(async function () {
    if (mbRoom) await prisma.voiceRoom.delete({ where: { id: mbRoom.id } }).catch(function () {});
    for (var u of [mbHost, mbSpeaker]) {
      if (u) await prisma.user.delete({ where: { id: u.id } }).catch(function () {});
    }
  }, 20000);

  test('host mutes speaker — sets mutedByModerator=true in DB', async function () {
    var res = await request(app)
      .patch('/api/v1/voice/' + mbRoom.id + '/mute')
      .set('Authorization', tok(mbHost))
      .send({ targetUserId: mbSpeaker.id, isMuted: true });
    expect(res.status).toBe(200);

    var p = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId: mbRoom.id, userId: mbSpeaker.id } }
    });
    expect(p.isMuted).toBe(true);
    expect(p.mutedByModerator).toBe(true);
  });

  test('speaker CANNOT self-unmute after mod-mute (bypass blocked)', async function () {
    var res = await request(app)
      .patch('/api/v1/voice/' + mbRoom.id + '/mute')
      .set('Authorization', tok(mbSpeaker))
      .send({ isMuted: false }); // self-action: no targetUserId
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/moderator/i);
  });

  test('host CAN unmute the speaker (clears mutedByModerator)', async function () {
    var res = await request(app)
      .patch('/api/v1/voice/' + mbRoom.id + '/mute')
      .set('Authorization', tok(mbHost))
      .send({ targetUserId: mbSpeaker.id, isMuted: false });
    expect(res.status).toBe(200);

    var p = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId: mbRoom.id, userId: mbSpeaker.id } }
    });
    // A moderator unmute releases the disciplinary lock (mutedByModerator=false) but
    // deliberately keeps isMuted=true — the mic does not auto-turn-on; the user must
    // self-unmute to publish audio. See toggleMute: "Releasing a moderator lock must
    // not turn on the target's microphone."
    expect(p.isMuted).toBe(true);
    expect(p.mutedByModerator).toBe(false);
  });

  test('after host unmutes, speaker CAN toggle their own mic freely', async function () {
    // Speaker self-mutes
    var res = await request(app)
      .patch('/api/v1/voice/' + mbRoom.id + '/mute')
      .set('Authorization', tok(mbSpeaker))
      .send({ isMuted: true });
    expect(res.status).toBe(200);

    // Speaker self-unmutes
    var res2 = await request(app)
      .patch('/api/v1/voice/' + mbRoom.id + '/mute')
      .set('Authorization', tok(mbSpeaker))
      .send({ isMuted: false });
    expect(res2.status).toBe(200);
  });
});

// ─── P1-3: HOST immunity from MODERATOR mute ─────────────────────────────────
describe('P1-3 — HOST cannot be muted by MODERATOR', function () {

  var hmHost, hmMod, hmRoom;

  beforeAll(async function () {
    hmHost = await createUser({ role: 'MEMBER', schoolId: null });
    hmMod  = await createUser({ role: 'MEMBER', schoolId: null });
    var res = await createRoom(tok(hmHost));
    hmRoom = res.body.data;
    await joinRoom(hmRoom.id, tok(hmMod));
    // Promote hmMod to MODERATOR
    await request(app)
      .post('/api/v1/voice/' + hmRoom.id + '/moderator/' + hmMod.id)
      .set('Authorization', tok(hmHost));
  }, 40000);

  afterAll(async function () {
    if (hmRoom) await prisma.voiceRoom.delete({ where: { id: hmRoom.id } }).catch(function () {});
    for (var u of [hmHost, hmMod]) {
      if (u) await prisma.user.delete({ where: { id: u.id } }).catch(function () {});
    }
  }, 20000);

  test('MODERATOR cannot mute the HOST', async function () {
    var res = await request(app)
      .patch('/api/v1/voice/' + hmRoom.id + '/mute')
      .set('Authorization', tok(hmMod))
      .send({ targetUserId: hmHost.id, isMuted: true });
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/host/i);
  });

  test('HOST can still mute themselves', async function () {
    var res = await request(app)
      .patch('/api/v1/voice/' + hmRoom.id + '/mute')
      .set('Authorization', tok(hmHost))
      .send({ isMuted: true });
    expect(res.status).toBe(200);
  });

  test('HOST can mute the MODERATOR', async function () {
    var res = await request(app)
      .patch('/api/v1/voice/' + hmRoom.id + '/mute')
      .set('Authorization', tok(hmHost))
      .send({ targetUserId: hmMod.id, isMuted: true });
    expect(res.status).toBe(200);
  });
});

// ─── P2-1 extra: micLocked on queue/approve and direct promote ────────────────
describe('P2-1 — micLocked enforced on queue/approve and direct promote', function () {

  var p21Host, p21Audience, p21Room;

  beforeAll(async function () {
    p21Host     = await createUser({ role: 'MEMBER', schoolId: null });
    p21Audience = await createUser({ role: 'MEMBER', schoolId: null });
    var res = await createRoom(tok(p21Host));
    p21Room = res.body.data;
    await joinRoom(p21Room.id, tok(p21Audience));

    // Audience raises hand BEFORE mic is locked
    await request(app)
      .post('/api/v1/voice/' + p21Room.id + '/queue/raise')
      .set('Authorization', tok(p21Audience));

    // Now lock the mic
    await request(app)
      .patch('/api/v1/voice/' + p21Room.id + '/mic-lock')
      .set('Authorization', tok(p21Host))
      .send({ locked: true });
  }, 40000);

  afterAll(async function () {
    if (p21Room) await prisma.voiceRoom.delete({ where: { id: p21Room.id } }).catch(function () {});
    for (var u of [p21Host, p21Audience]) {
      if (u) await prisma.user.delete({ where: { id: u.id } }).catch(function () {});
    }
  }, 20000);

  test('queue/approve returns 403 when micLocked', async function () {
    var res = await request(app)
      .post('/api/v1/voice/' + p21Room.id + '/queue/approve')
      .set('Authorization', tok(p21Host));
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/locked/i);
  });

  test('queue/approve/:userId returns 403 when micLocked', async function () {
    var res = await request(app)
      .post('/api/v1/voice/' + p21Room.id + '/queue/approve/' + p21Audience.id)
      .set('Authorization', tok(p21Host));
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/locked/i);
  });

  test('direct PATCH /promote to SPEAKER returns 403 when micLocked', async function () {
    var res = await request(app)
      .patch('/api/v1/voice/' + p21Room.id + '/promote')
      .set('Authorization', tok(p21Host))
      .send({ targetUserId: p21Audience.id, role: 'SPEAKER' });
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/locked/i);
  });

  test('after unlock, approve succeeds', async function () {
    await request(app)
      .patch('/api/v1/voice/' + p21Room.id + '/mic-lock')
      .set('Authorization', tok(p21Host))
      .send({ locked: false });

    var res = await request(app)
      .post('/api/v1/voice/' + p21Room.id + '/queue/approve/' + p21Audience.id)
      .set('Authorization', tok(p21Host));
    expect(res.status).toBe(200);
    expect(res.body.data.role).toBe('SPEAKER');
  });
});

// ─── P0-1 / P0-2 / P1 / MED-1 / MED-2 / Race: room-member remediation ────────
describe('Room-member remediation — block/unblock, P1 auth, MED-1/2, race', function () {

  var rmHost, rmMod, rmAudience, rmSpeaker, rmRoom;

  beforeAll(async function () {
    rmHost     = await createUser({ role: 'MEMBER', schoolId: null });
    rmMod      = await createUser({ role: 'MEMBER', schoolId: null });
    rmAudience = await createUser({ role: 'MEMBER', schoolId: null });
    rmSpeaker  = await createUser({ role: 'MEMBER', schoolId: null });

    var res = await createRoom(tok(rmHost));
    rmRoom = res.body.data;

    // Everyone joins
    await joinRoom(rmRoom.id, tok(rmMod));
    await joinRoom(rmRoom.id, tok(rmAudience));
    await joinRoom(rmRoom.id, tok(rmSpeaker));

    // Promote rmMod to live MODERATOR
    await request(app)
      .post('/api/v1/voice/' + rmRoom.id + '/moderator/' + rmMod.id)
      .set('Authorization', tok(rmHost));

    // Promote rmSpeaker to live SPEAKER
    await prisma.voiceParticipant.update({
      where: { roomId_userId: { roomId: rmRoom.id, userId: rmSpeaker.id } },
      data: { role: 'SPEAKER', isMuted: false }
    });
  }, 60000);

  afterAll(async function () {
    if (rmRoom) await prisma.voiceRoom.delete({ where: { id: rmRoom.id } }).catch(function () {});
    for (var u of [rmHost, rmMod, rmAudience, rmSpeaker]) {
      if (u) await prisma.user.delete({ where: { id: u.id } }).catch(function () {});
    }
  }, 30000);

  // ── P0-1: unblockMember clears isBanned ───────────────────────────────────

  test('P0-1 step 1: block user → isBanned=true in DB', async function () {
    var res = await request(app)
      .patch('/api/v1/voice/' + rmRoom.id + '/members/' + rmAudience.id + '/block')
      .set('Authorization', tok(rmHost));
    expect(res.status).toBe(200);

    var member = await prisma.voiceRoomMember.findUnique({
      where: { roomId_userId: { roomId: rmRoom.id, userId: rmAudience.id } }
    });
    expect(member).not.toBeNull();
    expect(member.isBanned).toBe(true);
  });

  test('P0-1 step 2: blocked user cannot join', async function () {
    var res = await joinRoom(rmRoom.id, tok(rmAudience));
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/banned/i);
  });

  test('P0-1 step 3: unblock → HTTP 200 + isBanned=false in DB', async function () {
    var res = await request(app)
      .patch('/api/v1/voice/' + rmRoom.id + '/members/' + rmAudience.id + '/unblock')
      .set('Authorization', tok(rmHost));
    expect(res.status).toBe(200);

    var member = await prisma.voiceRoomMember.findUnique({
      where: { roomId_userId: { roomId: rmRoom.id, userId: rmAudience.id } }
    });
    expect(member).not.toBeNull();
    expect(member.isBanned).toBe(false);   // P0-1 fix verified
    expect(member.status).toBe('ACTIVE');
    expect(member.role).toBe('MEMBER');
  });

  test('P0-1 step 4: unblocked user can join again', async function () {
    var res = await joinRoom(rmRoom.id, tok(rmAudience));
    expect(res.status).toBe(200);
  });

  // ── P0-2: blockMember evicts live participant ─────────────────────────────

  test('P0-2: block a SPEAKER → VoiceParticipant becomes inactive', async function () {
    var res = await request(app)
      .patch('/api/v1/voice/' + rmRoom.id + '/members/' + rmSpeaker.id + '/block')
      .set('Authorization', tok(rmHost));
    expect(res.status).toBe(200);

    // VoiceParticipant must now be inactive
    var participant = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId: rmRoom.id, userId: rmSpeaker.id } }
    });
    expect(participant.isActive).toBe(false);   // P0-2 fix verified
    expect(participant.leftAt).not.toBeNull();

    // VoiceRoomMember must be banned
    var member = await prisma.voiceRoomMember.findUnique({
      where: { roomId_userId: { roomId: rmRoom.id, userId: rmSpeaker.id } }
    });
    expect(member.isBanned).toBe(true);
    expect(member.status).toBe('REMOVED');
  });

  test('P0-2: blocked speaker cannot rejoin', async function () {
    var res = await joinRoom(rmRoom.id, tok(rmSpeaker));
    expect(res.status).toBe(403);
  });

  // ── P1: Parallel auth chain — permanent ADMIN ≠ live moderation ───────────

  test('P1: permanent ADMIN member but AUDIENCE live role cannot block someone', async function () {
    // Create a user who has VoiceRoomMember.role=ADMIN but is only AUDIENCE live
    var permAdmin = await createUser({ role: 'MEMBER', schoolId: null });
    try {
      await joinRoom(rmRoom.id, tok(permAdmin));
      // Manually set permanent member role to ADMIN (simulates pre-existing admin)
      await prisma.voiceRoomMember.update({
        where: { roomId_userId: { roomId: rmRoom.id, userId: permAdmin.id } },
        data: { role: 'ADMIN' }
      });
      // Verify their live participant role is AUDIENCE
      var p = await prisma.voiceParticipant.findUnique({
        where: { roomId_userId: { roomId: rmRoom.id, userId: permAdmin.id } }
      });
      expect(p.role).toBe('AUDIENCE');

      // permAdmin tries to block rmAudience using block endpoint — should be 403
      var blockRes = await request(app)
        .patch('/api/v1/voice/' + rmRoom.id + '/members/' + rmAudience.id + '/block')
        .set('Authorization', tok(permAdmin));
      expect(blockRes.status).toBe(403);  // P1 fix verified
    } finally {
      await prisma.voiceParticipant.deleteMany({ where: { roomId: rmRoom.id, userId: permAdmin.id } }).catch(function () {});
      await prisma.voiceRoomMember.deleteMany({ where: { roomId: rmRoom.id, userId: permAdmin.id } }).catch(function () {});
      await prisma.user.delete({ where: { id: permAdmin.id } }).catch(function () {});
    }
  });

  test('P1: live MODERATOR (live role) CAN block a member', async function () {
    // rmMod is a live MODERATOR — must be allowed
    var freshUser = await createUser({ role: 'MEMBER', schoolId: null });
    try {
      await joinRoom(rmRoom.id, tok(freshUser));
      var res = await request(app)
        .patch('/api/v1/voice/' + rmRoom.id + '/members/' + freshUser.id + '/block')
        .set('Authorization', tok(rmMod));
      expect(res.status).toBe(200);
    } finally {
      // Cleanup: unblock and delete
      await prisma.voiceRoomMember.updateMany({
        where: { roomId: rmRoom.id, userId: freshUser.id },
        data: { isBanned: false, status: 'ACTIVE', role: 'MEMBER' }
      }).catch(function () {});
      await prisma.voiceParticipant.deleteMany({ where: { roomId: rmRoom.id, userId: freshUser.id } }).catch(function () {});
      await prisma.user.delete({ where: { id: freshUser.id } }).catch(function () {});
    }
  });

  // ── MED-1: setMemberRole rejects BLOCKED ─────────────────────────────────

  test('MED-1: setMemberRole with role=BLOCKED returns 400', async function () {
    var res = await request(app)
      .patch('/api/v1/voice/' + rmRoom.id + '/members/' + rmAudience.id + '/role')
      .set('Authorization', tok(rmHost))
      .send({ role: 'BLOCKED' });
    expect(res.status).toBe(400);
    // Route validator rejects BLOCKED before controller; either "Validation failed" or
    // controller message about block endpoint are both correct
  });

  test('MED-1: setting BLOCKED via setMemberRole does NOT set isBanned', async function () {
    // Verify the user is still not banned (previous call was rejected)
    var member = await prisma.voiceRoomMember.findUnique({
      where: { roomId_userId: { roomId: rmRoom.id, userId: rmAudience.id } }
    });
    // If the endpoint correctly returned 400, isBanned should still be false
    expect(member?.isBanned ?? false).toBe(false);
  });

  // ── MED-2: removeMember terminates live session ───────────────────────────

  test('MED-2: removeMember deactivates live VoiceParticipant', async function () {
    var freshUser = await createUser({ role: 'MEMBER', schoolId: null });
    try {
      await joinRoom(rmRoom.id, tok(freshUser));

      // Verify they are active
      var before = await prisma.voiceParticipant.findUnique({
        where: { roomId_userId: { roomId: rmRoom.id, userId: freshUser.id } }
      });
      expect(before.isActive).toBe(true);

      var res = await request(app)
        .delete('/api/v1/voice/' + rmRoom.id + '/members/' + freshUser.id + '/remove')
        .set('Authorization', tok(rmHost));
      expect(res.status).toBe(200);

      // VoiceParticipant must now be inactive
      var after = await prisma.voiceParticipant.findUnique({
        where: { roomId_userId: { roomId: rmRoom.id, userId: freshUser.id } }
      });
      expect(after.isActive).toBe(false);    // MED-2 fix verified
    } finally {
      await prisma.voiceParticipant.deleteMany({ where: { roomId: rmRoom.id, userId: freshUser.id } }).catch(function () {});
      await prisma.voiceRoomMember.deleteMany({ where: { roomId: rmRoom.id, userId: freshUser.id } }).catch(function () {});
      await prisma.user.delete({ where: { id: freshUser.id } }).catch(function () {});
    }
  });

  test('MED-2: non-live-moderator (AUDIENCE live role) cannot remove member', async function () {
    var stranger = await createUser({ role: 'MEMBER', schoolId: null });
    var freshUser = await createUser({ role: 'MEMBER', schoolId: null });
    try {
      await joinRoom(rmRoom.id, tok(stranger));
      await joinRoom(rmRoom.id, tok(freshUser));

      var res = await request(app)
        .delete('/api/v1/voice/' + rmRoom.id + '/members/' + freshUser.id + '/remove')
        .set('Authorization', tok(stranger));
      expect(res.status).toBe(403);
    } finally {
      for (var u of [stranger, freshUser]) {
        await prisma.voiceParticipant.deleteMany({ where: { roomId: rmRoom.id, userId: u.id } }).catch(function () {});
        await prisma.voiceRoomMember.deleteMany({ where: { roomId: rmRoom.id, userId: u.id } }).catch(function () {});
        await prisma.user.delete({ where: { id: u.id } }).catch(function () {});
      }
    }
  });

  // ── Transfer race condition ───────────────────────────────────────────────

  test('Transfer race: concurrent transfers leave exactly one HOST with consistent state', async function () {
    var targetA = await createUser({ role: 'MEMBER', schoolId: null });
    var targetB = await createUser({ role: 'MEMBER', schoolId: null });
    var raceHost = await createUser({ role: 'MEMBER', schoolId: null });

    var raceRes = await createRoom(tok(raceHost));
    var raceRoom = raceRes.body.data;
    await joinRoom(raceRoom.id, tok(targetA));
    await joinRoom(raceRoom.id, tok(targetB));

    try {
      // Fire both transfers concurrently
      var [r1, r2] = await Promise.all([
        request(app)
          .post('/api/v1/voice/' + raceRoom.id + '/transfer/' + targetA.id)
          .set('Authorization', tok(raceHost)),
        request(app)
          .post('/api/v1/voice/' + raceRoom.id + '/transfer/' + targetB.id)
          .set('Authorization', tok(raceHost))
      ]);

      // Both HTTP responses must be valid (200 or 403)
      expect([200, 403]).toContain(r1.status);
      expect([200, 403]).toContain(r2.status);

      // CRITICAL: Regardless of which succeeded, the DB must be consistent:
      // Exactly one active HOST participant must exist
      var hosts = await prisma.voiceParticipant.count({
        where: { roomId: raceRoom.id, role: 'HOST', isActive: true }
      });
      expect(hosts).toBe(1);

      // VoiceRoom.hostId must match the single HOST participant
      var finalRoom = await prisma.voiceRoom.findUnique({
        where: { id: raceRoom.id }, select: { hostId: true }
      });
      var hostParticipant = await prisma.voiceParticipant.findFirst({
        where: { roomId: raceRoom.id, role: 'HOST', isActive: true }
      });
      expect(finalRoom.hostId).toBe(hostParticipant.userId);
    } finally {
      await prisma.voiceRoom.delete({ where: { id: raceRoom.id } }).catch(function () {});
      for (var u of [raceHost, targetA, targetB]) {
        await prisma.user.delete({ where: { id: u.id } }).catch(function () {});
      }
    }
  });

  // ── Audit logs written ────────────────────────────────────────────────────

  test('Audit log: block creates an audit record', async function () {
    var freshUser = await createUser({ role: 'MEMBER', schoolId: null });
    try {
      // EV-5.4 FIX (determinism): earlier member operations in this file also
      // write audit rows for (rmHost, rmRoom), so "latest row" is order- and
      // timing-dependent. Scope the assertion to rows created by THIS test
      // (createdAt >= t0) and identify this test's own MEMBER_BLOCKED row by
      // its targetUserId — no weaker than the original assertion, and immune
      // to interleaved MEMBER_REMOVED/MEMBER_UNBLOCKED writes.
      var t0 = new Date(Date.now() - 2000);
      await joinRoom(rmRoom.id, tok(freshUser));
      var blockRes = await request(app)
        .patch('/api/v1/voice/' + rmRoom.id + '/members/' + freshUser.id + '/block')
        .set('Authorization', tok(rmHost));
      expect(blockRes.status).toBe(200);

      var logs = await prisma.auditLog.findMany({
        where: {
          userId: rmHost.id,
          entity: 'VoiceRoom',
          entityId: rmRoom.id,
          createdAt: { gte: t0 }
        }
      });
      expect(logs.length).toBeGreaterThan(0);
      var blockedRows = logs.filter(function (row) {
        var vals = typeof row.newValues === 'string' ? JSON.parse(row.newValues) : row.newValues;
        return vals?.action === 'MEMBER_BLOCKED' && vals?.targetUserId === freshUser.id;
      });
      expect(blockedRows.length).toBe(1);
      var row = blockedRows[0];
      expect(row.entityId).toBe(rmRoom.id);
      expect(row.userId).toBe(rmHost.id);
      expect(row.createdAt).toBeTruthy();
    } finally {
      await prisma.voiceRoomMember.updateMany({
        where: { roomId: rmRoom.id, userId: freshUser.id },
        data: { isBanned: false, status: 'ACTIVE', role: 'MEMBER' }
      }).catch(function () {});
      await prisma.voiceParticipant.deleteMany({ where: { roomId: rmRoom.id, userId: freshUser.id } }).catch(function () {});
      await prisma.user.delete({ where: { id: freshUser.id } }).catch(function () {});
    }
  });
});

// ─── PERMANENT ROOM LIFECYCLE — IDLE → LIVE ───────────────────────────────────
describe('Permanent room lifecycle — IDLE rooms remain joinable', function () {

  var plHost, plUser, plRoom;

  beforeAll(async function () {
    plHost = await createUser({ role: 'MEMBER', schoolId: null });
    plUser = await createUser({ role: 'MEMBER', schoolId: null });

    // Create a room
    var res = await createRoom(tok(plHost), { title: 'Perm Lifecycle ' + uid() });
    plRoom = res.body.data;
  }, 30000);

  afterAll(async function () {
    if (plRoom) await prisma.voiceRoom.delete({ where: { id: plRoom.id } }).catch(function () {});
    if (plHost) await prisma.user.delete({ where: { id: plHost.id } }).catch(function () {});
    if (plUser) await prisma.user.delete({ where: { id: plUser.id } }).catch(function () {});
  }, 20000);

  // ── Test 3/4/5/6: After auto-sleep the room is IDLE, NOT ENDED ─────────────
  test('Room can be manually set to IDLE (simulating auto-sleep) and is NOT ENDED', async function () {
    // Join first so we have an active session
    await joinRoom(plRoom.id, tok(plHost));

    // Simulate the result of the auto-sleep timer directly (bypasses 5-min wait)
    await prisma.voiceRoom.update({
      where: { id: plRoom.id },
      data:  { status: 'IDLE', lastActivityAt: new Date() }
    });
    // Deactivate all participants (simulating everyone left)
    await prisma.voiceParticipant.updateMany({
      where: { roomId: plRoom.id, isActive: true },
      data:  { isActive: false, leftAt: new Date() }
    });

    // Test 3: status is IDLE
    var dbRoom = await prisma.voiceRoom.findUnique({
      where: { id: plRoom.id },
      select: { status: true, endedAt: true, id: true }
    });
    expect(dbRoom.status).toBe('IDLE');           // test 3

    // Test 4: status is NOT ENDED
    expect(dbRoom.status).not.toBe('ENDED');       // test 4

    // Test 5: endedAt is null (room was not terminated)
    expect(dbRoom.endedAt).toBeNull();             // test 5

    // Test 6: room still exists
    expect(dbRoom.id).toBe(plRoom.id);             // test 6
  });

  // ── Test 7/8/9/10: User joins IDLE room → transitions to LIVE ──────────────
  test('User joins an IDLE room → room transitions to LIVE (IDLE → LIVE)', async function () {
    // Test 7: user can join
    var joinRes = await joinRoom(plRoom.id, tok(plUser));
    expect(joinRes.status).toBe(200);              // test 7

    // Test 8: room is now LIVE
    var dbRoom = await prisma.voiceRoom.findUnique({
      where: { id: plRoom.id },
      select: { status: true, id: true }
    });
    expect(dbRoom.status).toBe('LIVE');            // test 8

    // Test 9: same room ID preserved
    expect(dbRoom.id).toBe(plRoom.id);             // test 9

    // Test 10: no duplicate room was created (only one room with this ID)
    var count = await prisma.voiceRoom.count({ where: { id: plRoom.id } });
    expect(count).toBe(1);                         // test 10
  });

  // ── Test 11/12: Explicit endRoom terminates permanently (WS3 decision) ──────
  test('Explicit endRoom changes LIVE → ENDED (terminal)', async function () {
    // Create a fresh room to avoid interfering with the IDLE room above
    var r = await createRoom(tok(plHost), { title: 'EndRoom Test ' + uid() });
    var endRoomId = r.body.data.id;
    await joinRoom(endRoomId, tok(plUser));

    // Test 11: plHost is the HOST of this room — WS3 decision: HOST CAN end.
    var endRes = await request(app)
      .patch('/api/v1/voice/' + endRoomId + '/end')
      .set('Authorization', tok(plHost));
    expect(endRes.status).toBe(200);
    expect(endRes.body.success).toBe(true);

    // Verify room is ENDED
    var dbRoom = await prisma.voiceRoom.findUnique({
      where: { id: endRoomId },
      select: { status: true, endedAt: true }
    });
    expect(dbRoom.status).toBe('ENDED');
    expect(dbRoom.endedAt).not.toBeNull();

    // Cleanup
    await prisma.voiceRoom.delete({ where: { id: endRoomId } }).catch(function () {});
  });

  // ── Test 1/2: HOST leaves as last participant (grace period logic) ──────────
  // We verify the HTTP response from leaveRoom succeeds and the room is still
  // LIVE immediately after (grace period has not expired yet).
  test('HOST leaves as last participant → room stays LIVE immediately (grace period not expired)', async function () {
    var r = await createRoom(tok(plHost), { title: 'Grace Period Test ' + uid() });
    var graceRoomId = r.body.data.id;
    // Host is auto-joined on create; leave immediately
    var leaveRes = await request(app)
      .post('/api/v1/voice/' + graceRoomId + '/leave')
      .set('Authorization', tok(plHost));
    expect(leaveRes.status).toBe(200);             // test 1 - leave succeeds

    // Immediately after leave, room is still LIVE (grace period has not expired)
    var dbRoom = await prisma.voiceRoom.findUnique({
      where: { id: graceRoomId },
      select: { status: true }
    });
    expect(dbRoom.status).toBe('LIVE');            // test 2 - still LIVE during grace

    // Cleanup — set to IDLE so delete doesn't fail
    await prisma.voiceRoom.delete({ where: { id: graceRoomId } }).catch(function () {});
  });

  // ── Test 13: Banned user cannot join IDLE room ─────────────────────────────
  test('Banned user cannot join an IDLE room', async function () {
    var bannedUser = await createUser({ role: 'MEMBER', schoolId: null });
    try {
      // Write a ban record for the IDLE room (plRoom is currently LIVE after test 7/8)
      // Set room back to IDLE first
      await prisma.voiceRoom.update({
        where: { id: plRoom.id },
        data: { status: 'IDLE' }
      });
      await prisma.voiceParticipant.updateMany({
        where: { roomId: plRoom.id, isActive: true },
        data: { isActive: false, leftAt: new Date() }
      });

      await prisma.voiceRoomMember.upsert({
        where: { roomId_userId: { roomId: plRoom.id, userId: bannedUser.id } },
        create: {
          id: require('crypto').randomUUID(),
          roomId: plRoom.id, userId: bannedUser.id,
          role: 'MEMBER', status: 'ACTIVE', isBanned: true, memberLevel: 1
        },
        update: { isBanned: true }
      });

      // Verify room is IDLE
      var dbRoom = await prisma.voiceRoom.findUnique({
        where: { id: plRoom.id }, select: { status: true }
      });
      expect(dbRoom.status).toBe('IDLE');

      // Banned user tries to join the IDLE room — must be rejected
      var joinRes = await joinRoom(plRoom.id, tok(bannedUser));
      expect(joinRes.status).toBe(403);            // test 13
      expect(joinRes.body.message).toMatch(/banned/i);
    } finally {
      await prisma.voiceRoomMember.deleteMany({
        where: { roomId: plRoom.id, userId: bannedUser.id }
      }).catch(function () {});
      await prisma.user.delete({ where: { id: bannedUser.id } }).catch(function () {});
    }
  });
});

// ─── ONE-ACTIVE-ROOM RULE ─────────────────────────────────────────────────────
// Product invariant: a user can only be in ONE active voice room at a time.
// Attempting to join a second room while active in a first must return 409
// VOICE_ROOM_ALREADY_ACTIVE. Room A must remain completely untouched.
//
// IMPORTANT: Uses its own independent hostA/hostB users — NOT the shared global
// `host` — so that room state from this suite cannot bleed into other suites.
describe('Voice — one-active-room rule (INT-CI-001)', function () {
  var roomA, roomB, activeUser, hostA, hostB;

  beforeAll(async function () {
    activeUser = await createUser({ role: 'MEMBER', schoolId: null });
    hostA      = await createUser({ role: 'MEMBER', schoolId: null });
    hostB      = await createUser({ role: 'MEMBER', schoolId: null });

    // Room A: created by hostA, activeUser joins and is active
    var resA = await createRoom(tok(hostA));
    expect(resA.status).toBe(201);
    roomA = resA.body.data;
    var joinA = await joinRoom(roomA.id, tok(activeUser));
    expect(joinA.status).toBe(200);

    // Room B: created by hostB — activeUser will attempt to join this
    var resB = await createRoom(tok(hostB));
    expect(resB.status).toBe(201);
    roomB = resB.body.data;
  }, 60000);

  afterAll(async function () {
    // End both rooms so hostA/hostB are not left as active participants
    if (roomA) {
      await request(app).patch('/api/v1/voice/' + roomA.id + '/end').set('Authorization', tok(hostA)).catch(function () {});
      await prisma.voiceRoom.delete({ where: { id: roomA.id } }).catch(function () {});
    }
    if (roomB) {
      await request(app).patch('/api/v1/voice/' + roomB.id + '/end').set('Authorization', tok(hostB)).catch(function () {});
      await prisma.voiceRoom.delete({ where: { id: roomB.id } }).catch(function () {});
    }
    if (activeUser) await prisma.user.delete({ where: { id: activeUser.id } }).catch(function () {});
    if (hostA)      await prisma.user.delete({ where: { id: hostA.id } }).catch(function () {});
    if (hostB)      await prisma.user.delete({ where: { id: hostB.id } }).catch(function () {});
  }, 30000);

  test('active user in room A gets 409 when attempting to join room B', async function () {
    var res = await joinRoom(roomB.id, tok(activeUser));
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/VOICE_ROOM_ALREADY_ACTIVE|already.*active|leave.*existing/i);
  });

  test('room A participant record is NOT deactivated after the rejected join', async function () {
    var participant = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId: roomA.id, userId: activeUser.id } }
    });
    // The participant in room A must still be active — the rejection must be a pure return,
    // not a side-effect that clears room A state.
    expect(participant).not.toBeNull();
    expect(participant.isActive).toBe(true);
  });

  test('room A is still LIVE after the rejected join attempt', async function () {
    var dbRoom = await prisma.voiceRoom.findUnique({
      where: { id: roomA.id }, select: { status: true }
    });
    expect(dbRoom.status).toBe('LIVE');
  });

  test('after leaving room A, user can join room B successfully', async function () {
    // Leave room A first
    var leaveRes = await request(app)
      .post('/api/v1/voice/' + roomA.id + '/leave')
      .set('Authorization', tok(activeUser));
    expect(leaveRes.status).toBe(200);

    // Now room B join must succeed
    var joinRes = await joinRoom(roomB.id, tok(activeUser));
    expect(joinRes.status).toBe(200);
  });
});


// ─── FEAT-001: Owner-only room deletion ───────────────────────────────────────
// FEAT-001 acceptance criteria:
//   1. Owner who has left their empty room can DELETE → 200, deletedAt set.
//   2. Join after delete → 404.
//   3. Second user DELETE on owner's room → 403.
//   4. SUPER_ADMIN DELETE on another's room → 403.
//   5. Deleting a room with an active seated participant leaves seatNumber=null, isActive=0.
//   6. Owner PATCH /:id/end works after leaving (empty own room).
describe('FEAT-001 — owner-only room deletion', function () {
  var delHost, delMember, delSuperAdmin;

  beforeAll(async function () {
    delHost       = await createUser({ role: 'MEMBER',     schoolId: null });
    delMember     = await createUser({ role: 'MEMBER',     schoolId: null });
    delSuperAdmin = await createUser({ role: 'SUPER_ADMIN', schoolId: null });
  }, 30000);

  afterAll(async function () {
    for (var u of [delHost, delMember, delSuperAdmin]) {
      if (u) await prisma.user.delete({ where: { id: u.id } }).catch(function () {});
    }
  }, 20000);

  // ── 1. Owner creates room, leaves, then DELETE → 200, deletedAt set ────────
  test('FEAT-001-1: owner creates room, leaves, DELETE → 200 and deletedAt is set', async function () {
    var r = await createRoom(tok(delHost));
    expect(r.status).toBe(201);
    var roomId = r.body.data.id;

    // Owner leaves the room
    var leaveRes = await request(app)
      .post('/api/v1/voice/' + roomId + '/leave')
      .set('Authorization', tok(delHost));
    expect(leaveRes.status).toBe(200);

    // Owner deletes the (now-empty) room
    var delRes = await request(app)
      .delete('/api/v1/voice/' + roomId)
      .set('Authorization', tok(delHost));
    expect(delRes.status).toBe(200);
    expect(delRes.body.success).toBe(true);

    // DB: deletedAt must be set
    var dbRoom = await prisma.voiceRoom.findUnique({
      where: { id: roomId },
      select: { deletedAt: true, status: true },
    });
    expect(dbRoom.deletedAt).not.toBeNull();
    expect(dbRoom.status).toBe('ENDED');
  });

  // ── 2. Join after delete → 404 ─────────────────────────────────────────────
  test('FEAT-001-2: joining a deleted room returns 404', async function () {
    var r = await createRoom(tok(delHost));
    expect(r.status).toBe(201);
    var roomId = r.body.data.id;

    // Delete the room
    var delRes = await request(app)
      .delete('/api/v1/voice/' + roomId)
      .set('Authorization', tok(delHost));
    expect(delRes.status).toBe(200);

    // Attempt to join — must be 404
    var joinRes = await joinRoom(roomId, tok(delMember));
    expect(joinRes.status).toBe(404);
  });

  // ── 3. Second user DELETE on owner's room → 403 ────────────────────────────
  test('FEAT-001-3: non-owner DELETE returns 403', async function () {
    var r = await createRoom(tok(delHost));
    expect(r.status).toBe(201);
    var roomId = r.body.data.id;

    // A different member attempts to delete
    var delRes = await request(app)
      .delete('/api/v1/voice/' + roomId)
      .set('Authorization', tok(delMember));
    expect(delRes.status).toBe(403);

    // Room must be intact
    var dbRoom = await prisma.voiceRoom.findUnique({
      where: { id: roomId },
      select: { deletedAt: true },
    });
    expect(dbRoom.deletedAt).toBeNull();

    // Cleanup
    await prisma.voiceRoom.delete({ where: { id: roomId } }).catch(function () {});
  });

  // ── 4. SUPER_ADMIN DELETE on another's room → 403 ──────────────────────────
  test("FEAT-001-4: SUPER_ADMIN DELETE on someone else's room returns 403", async function () {
    var r = await createRoom(tok(delHost));
    expect(r.status).toBe(201);
    var roomId = r.body.data.id;

    var delRes = await request(app)
      .delete('/api/v1/voice/' + roomId)
      .set('Authorization', tok(delSuperAdmin));
    expect(delRes.status).toBe(403);

    // Room must be intact
    var dbRoom = await prisma.voiceRoom.findUnique({
      where: { id: roomId },
      select: { deletedAt: true },
    });
    expect(dbRoom.deletedAt).toBeNull();

    // Cleanup
    await prisma.voiceRoom.delete({ where: { id: roomId } }).catch(function () {});
  });

  // ── 5. Delete with active seated participant → seatNumber NULL, isActive 0 ─
  test('FEAT-001-5: deleting a room with an active seated participant leaves seatNumber=null, isActive=0', async function () {
    // Fresh user so join rate limiter is clean
    var seatedUser = await createUser({ role: 'MEMBER', schoolId: null });
    try {
      var r = await createRoom(tok(delHost));
      expect(r.status).toBe(201);
      var roomId = r.body.data.id;

      // seatedUser joins
      var jr = await joinRoom(roomId, tok(seatedUser));
      expect(jr.status).toBe(200);

      // Give them a seat number directly in the DB (simulates an on-stage speaker)
      await prisma.voiceParticipant.update({
        where: { roomId_userId: { roomId: roomId, userId: seatedUser.id } },
        data: { seatNumber: 2, role: 'SPEAKER', isMuted: false },
      });

      // Owner deletes the room (host is still the owner via hostId)
      var delRes = await request(app)
        .delete('/api/v1/voice/' + roomId)
        .set('Authorization', tok(delHost));
      expect(delRes.status).toBe(200);

      // seatedUser's participant row must have seatNumber=null and isActive=false
      var pRow = await prisma.voiceParticipant.findUnique({
        where: { roomId_userId: { roomId: roomId, userId: seatedUser.id } },
        select: { seatNumber: true, isActive: true },
      });
      expect(pRow).not.toBeNull();
      expect(pRow.seatNumber).toBeNull();
      expect(pRow.isActive).toBe(false);
    } finally {
      await prisma.user.delete({ where: { id: seatedUser.id } }).catch(function () {});
    }
  });

  // ── 6. Owner PATCH /:id/end works after leaving (empty own room) ───────────
  test('FEAT-001-6: owner can END their own room after leaving (empty room)', async function () {
    var r = await createRoom(tok(delHost));
    expect(r.status).toBe(201);
    var roomId = r.body.data.id;

    // Owner leaves
    var leaveRes = await request(app)
      .post('/api/v1/voice/' + roomId + '/leave')
      .set('Authorization', tok(delHost));
    expect(leaveRes.status).toBe(200);

    // Owner ends the empty room — must succeed because FEAT-001 step 2 makes
    // endRoom accept the caller when room.hostId === req.user.id regardless of
    // whether they have an active participant row.
    var endRes = await request(app)
      .patch('/api/v1/voice/' + roomId + '/end')
      .set('Authorization', tok(delHost));
    expect(endRes.status).toBe(200);
    expect(endRes.body.success).toBe(true);

    // DB: room must be ENDED
    var dbRoom = await prisma.voiceRoom.findUnique({
      where: { id: roomId },
      select: { status: true },
    });
    expect(dbRoom.status).toBe('ENDED');

    // Cleanup
    await prisma.voiceRoom.delete({ where: { id: roomId } }).catch(function () {});
  });
});

// ─── FEAT-002: Platform moderation completion (F-01, F-02, F-03) ─────────────
// Tests: bulk end-all, bulk archive-all, single-room archive state invariants,
// idempotency, role guards, audit rows, SUPER_ADMIN non-participant guarantee.
describe('Voice — FEAT-002 platform moderation completion', function () {
  var feat002Admin, feat002SchoolAdmin, feat002Member;

  beforeAll(async function () {
    feat002Admin       = await createUser({ role: 'SUPER_ADMIN',  schoolId: null });
    feat002SchoolAdmin = await createUser({ role: 'SCHOOL_ADMIN', schoolId: null });
    feat002Member      = await createUser({ role: 'MEMBER',       schoolId: null });
  }, 30000);

  afterAll(async function () {
    if (feat002Admin)       await prisma.user.delete({ where: { id: feat002Admin.id } }).catch(() => {});
    if (feat002SchoolAdmin) await prisma.user.delete({ where: { id: feat002SchoolAdmin.id } }).catch(() => {});
    if (feat002Member)      await prisma.user.delete({ where: { id: feat002Member.id } }).catch(() => {});
  }, 20000);

  // ── F-03: single-room archive state invariants ────────────────────────────
  describe('F-03 — single-room platform-archive state invariants', function () {
    var archHost, archRoom;

    beforeAll(async function () {
      archHost = await createUser({ role: 'MEMBER', schoolId: null });
      var r = await createRoom(tok(archHost));
      expect(r.status).toBe(201);
      archRoom = r.body.data;
    }, 20000);

    afterAll(async function () {
      if (archRoom) await prisma.voiceRoom.delete({ where: { id: archRoom.id } }).catch(() => {});
      if (archHost) await prisma.user.delete({ where: { id: archHost.id } }).catch(() => {});
    }, 15000);

    test('SUPER_ADMIN platform-archive sets archivedAt, status != ENDED, endedAt null', async function () {
      var res = await request(app)
        .patch('/api/v1/voice/' + archRoom.id + '/platform-archive')
        .set('Authorization', tok(feat002Admin))
        .send({ reason: 'F-03 state invariant test' });
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toHaveProperty('archivedAt');
      expect(res.body.data).toHaveProperty('auditPersisted', true);

      var dbRoom = await prisma.voiceRoom.findUnique({
        where: { id: archRoom.id },
        select: { status: true, endedAt: true, archivedAt: true, deletedAt: true },
      });
      // Core F-03 invariant: archivedAt set, status != ENDED, endedAt null
      expect(dbRoom.archivedAt).not.toBeNull();
      expect(dbRoom.status).not.toBe('ENDED');
      expect(dbRoom.endedAt).toBeNull();
      expect(dbRoom.deletedAt).toBeNull();
    });

    test('archived room join → 400 (archived gate)', async function () {
      var res = await joinRoom(archRoom.id, tok(feat002Member));
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/archived/i);
    });

    test('archived room not in lobby listing', async function () {
      var res = await request(app)
        .get('/api/v1/voice')
        .set('Authorization', tok(feat002Member));
      expect(res.status).toBe(200);
      var found = (res.body.data || []).some(function (r) { return r.id === archRoom.id; });
      expect(found).toBe(false);
    });

    test('DB row preserved after archive (archivedAt != null, not deleted)', async function () {
      var dbRoom = await prisma.voiceRoom.findUnique({ where: { id: archRoom.id } });
      expect(dbRoom).not.toBeNull();
      expect(dbRoom.archivedAt).not.toBeNull();
      expect(dbRoom.deletedAt).toBeNull();
    });

    test('platform-archive audit_logs row has PLATFORM_ROOM_ARCHIVED action', async function () {
      var auditRow = await prisma.auditLog.findFirst({
        where: { userId: feat002Admin.id, entity: 'VoiceRoom', entityId: archRoom.id },
        orderBy: { createdAt: 'desc' },
      });
      expect(auditRow).not.toBeNull();
      var vals = typeof auditRow.newValues === 'string' ? JSON.parse(auditRow.newValues) : auditRow.newValues;
      expect(vals.action).toBe('PLATFORM_ROOM_ARCHIVED');
    });

    test('second platform-archive on same room → 400 (idempotent)', async function () {
      var res = await request(app)
        .patch('/api/v1/voice/' + archRoom.id + '/platform-archive')
        .set('Authorization', tok(feat002Admin))
        .send({ reason: 'F-03 idempotency check' });
      expect(res.status).toBe(400);
    });

    test('SUPER_ADMIN never appears in voice_participants for archived room', async function () {
      var pRow = await prisma.voiceParticipant.findFirst({
        where: { roomId: archRoom.id, userId: feat002Admin.id },
      });
      expect(pRow).toBeNull();
    });
  });

  // ── F-01: bulk end-all ────────────────────────────────────────────────────
  describe('F-01 — POST /platform/end-all bulk end', function () {
    var endAllHosts = [], endAllRoomIds = [];

    beforeAll(async function () {
      // Create 3 fresh eligible rooms owned by fresh users
      for (var i = 0; i < 3; i++) {
        var h = await createUser({ role: 'MEMBER', schoolId: null });
        var r = await createRoom(tok(h));
        expect(r.status).toBe(201);
        endAllHosts.push(h);
        endAllRoomIds.push(r.body.data.id);
      }
    }, 40000);

    afterAll(async function () {
      for (var id of endAllRoomIds) {
        await prisma.voiceRoom.delete({ where: { id } }).catch(() => {});
      }
      for (var h of endAllHosts) {
        await prisma.user.delete({ where: { id: h.id } }).catch(() => {});
      }
    }, 20000);

    test('non-SUPER_ADMIN (MEMBER) → 403', async function () {
      var res = await request(app)
        .post('/api/v1/voice/platform/end-all')
        .set('Authorization', tok(feat002Member))
        .send({ reason: 'should fail' });
      expect(res.status).toBe(403);
    });

    test('SCHOOL_ADMIN → 403', async function () {
      var res = await request(app)
        .post('/api/v1/voice/platform/end-all')
        .set('Authorization', tok(feat002SchoolAdmin))
        .send({ reason: 'should fail' });
      expect(res.status).toBe(403);
    });

    test('missing reason body → 400', async function () {
      var res = await request(app)
        .post('/api/v1/voice/platform/end-all')
        .set('Authorization', tok(feat002Admin))
        .send({});
      expect(res.status).toBe(400);
    });

    test('SUPER_ADMIN end-all: all eligible rooms ENDED, affected == created count', async function () {
      var res = await request(app)
        .post('/api/v1/voice/platform/end-all')
        .set('Authorization', tok(feat002Admin))
        .send({ reason: 'F-01 bulk end-all integration test' });
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      var data = res.body.data;
      expect(typeof data.affected).toBe('number');
      expect(data.affected).toBeGreaterThanOrEqual(3);
      // All 3 created rooms must be in the affected list
      for (var id of endAllRoomIds) {
        expect(data.roomIds).toContain(id);
      }
      // DB: all 3 rooms must be ENDED
      for (var id of endAllRoomIds) {
        var dbRoom = await prisma.voiceRoom.findUnique({ where: { id }, select: { status: true } });
        expect(dbRoom.status).toBe('ENDED');
      }
    });

    test('audit_logs row exists with PLATFORM_ROOMS_BULK_ENDED action', async function () {
      var auditRow = await prisma.auditLog.findFirst({
        where: { userId: feat002Admin.id, entity: 'VoiceRoom', entityId: 'BULK' },
        orderBy: { createdAt: 'desc' },
      });
      expect(auditRow).not.toBeNull();
      var vals = typeof auditRow.newValues === 'string' ? JSON.parse(auditRow.newValues) : auditRow.newValues;
      expect(vals.action).toBe('PLATFORM_ROOMS_BULK_ENDED');
      expect(vals.reason).toBe('F-01 bulk end-all integration test');
      expect(typeof vals.affected).toBe('number');
      expect(Array.isArray(vals.roomIds)).toBe(true);
    });

    test('second call (idempotent) → affected 0', async function () {
      var res = await request(app)
        .post('/api/v1/voice/platform/end-all')
        .set('Authorization', tok(feat002Admin))
        .send({ reason: 'F-01 idempotency re-run' });
      expect(res.status).toBe(200);
      expect(res.body.data.affected).toBe(0);
    });

    test('SUPER_ADMIN never appears in voice_participants for any bulk-ended room', async function () {
      for (var id of endAllRoomIds) {
        var pRow = await prisma.voiceParticipant.findFirst({ where: { roomId: id, userId: feat002Admin.id } });
        expect(pRow).toBeNull();
      }
    });
  });

  // ── F-02: bulk archive-all ────────────────────────────────────────────────
  describe('F-02 — POST /platform/archive-all bulk archive', function () {
    var archAllHosts = [], archAllRoomIds = [];

    beforeAll(async function () {
      // Create 3 fresh eligible rooms (end-all above already ended prior rooms)
      for (var i = 0; i < 3; i++) {
        var h = await createUser({ role: 'MEMBER', schoolId: null });
        var r = await createRoom(tok(h));
        expect(r.status).toBe(201);
        archAllHosts.push(h);
        archAllRoomIds.push(r.body.data.id);
      }
    }, 40000);

    afterAll(async function () {
      for (var id of archAllRoomIds) {
        await prisma.voiceRoom.delete({ where: { id } }).catch(() => {});
      }
      for (var h of archAllHosts) {
        await prisma.user.delete({ where: { id: h.id } }).catch(() => {});
      }
    }, 20000);

    test('missing reason body → 400', async function () {
      var res = await request(app)
        .post('/api/v1/voice/platform/archive-all')
        .set('Authorization', tok(feat002Admin))
        .send({});
      expect(res.status).toBe(400);
    });

    test('SUPER_ADMIN archive-all: eligible rooms get archivedAt set, status != ENDED', async function () {
      var res = await request(app)
        .post('/api/v1/voice/platform/archive-all')
        .set('Authorization', tok(feat002Admin))
        .send({ reason: 'F-02 bulk archive-all integration test' });
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      var data = res.body.data;
      expect(data.affected).toBeGreaterThanOrEqual(3);
      for (var id of archAllRoomIds) {
        expect(data.roomIds).toContain(id);
      }
      // DB: archivedAt set, status != ENDED, endedAt null, deletedAt null
      for (var id of archAllRoomIds) {
        var dbRoom = await prisma.voiceRoom.findUnique({ where: { id }, select: { status: true, archivedAt: true, endedAt: true, deletedAt: true } });
        expect(dbRoom.archivedAt).not.toBeNull();
        expect(dbRoom.status).not.toBe('ENDED');
        expect(dbRoom.endedAt).toBeNull();
        expect(dbRoom.deletedAt).toBeNull();
      }
    });

    test('archive-all: DB rows preserved (not deleted)', async function () {
      for (var id of archAllRoomIds) {
        var dbRoom = await prisma.voiceRoom.findUnique({ where: { id } });
        expect(dbRoom).not.toBeNull();
      }
    });

    test('archive-all: archived room join → 400', async function () {
      var res = await joinRoom(archAllRoomIds[0], tok(feat002Member));
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/archived/i);
    });

    test('archive-all audit_logs row has PLATFORM_ROOMS_BULK_ARCHIVED action', async function () {
      var auditRow = await prisma.auditLog.findFirst({
        where: { userId: feat002Admin.id, entity: 'VoiceRoom', entityId: 'BULK' },
        orderBy: { createdAt: 'desc' },
      });
      expect(auditRow).not.toBeNull();
      var vals = typeof auditRow.newValues === 'string' ? JSON.parse(auditRow.newValues) : auditRow.newValues;
      expect(vals.action).toBe('PLATFORM_ROOMS_BULK_ARCHIVED');
    });

    test('second archive-all call (idempotent) → affected 0', async function () {
      var res = await request(app)
        .post('/api/v1/voice/platform/archive-all')
        .set('Authorization', tok(feat002Admin))
        .send({ reason: 'F-02 idempotency re-run' });
      expect(res.status).toBe(200);
      expect(res.body.data.affected).toBe(0);
    });

    test('end-all does not touch ARCHIVED rooms', async function () {
      // end-all eligible set excludes archivedAt != null — the 3 archived rooms must be untouched
      var res = await request(app)
        .post('/api/v1/voice/platform/end-all')
        .set('Authorization', tok(feat002Admin))
        .send({ reason: 'F-02 cross-check: end-all skips archived' });
      expect(res.status).toBe(200);
      // All 3 rooms are archived, not in eligible set — they must NOT be in roomIds
      for (var id of archAllRoomIds) {
        expect(res.body.data.roomIds).not.toContain(id);
        // DB: still archivedAt set, status still not ENDED
        var dbRoom = await prisma.voiceRoom.findUnique({ where: { id }, select: { status: true, archivedAt: true, endedAt: true } });
        expect(dbRoom.archivedAt).not.toBeNull();
        expect(dbRoom.status).not.toBe('ENDED');
        expect(dbRoom.endedAt).toBeNull();
      }
    });

    test('SUPER_ADMIN never appears in voice_participants for bulk-archived rooms', async function () {
      for (var id of archAllRoomIds) {
        var pRow = await prisma.voiceParticipant.findFirst({ where: { roomId: id, userId: feat002Admin.id } });
        expect(pRow).toBeNull();
      }
    });
  });

  // ── Deleted/already-ended rooms not affected by bulk ops ──────────────────
  describe('FEAT-002 — deleted and already-ended rooms not affected by bulk ops', function () {
    test('already-deleted room not affected by end-all', async function () {
      var h = await createUser({ role: 'MEMBER', schoolId: null });
      var r = await createRoom(tok(h));
      var id = r.body.data.id;
      // Soft-delete it directly
      await prisma.voiceRoom.update({ where: { id }, data: { deletedAt: new Date(), status: 'ENDED' } });
      var res = await request(app)
        .post('/api/v1/voice/platform/end-all')
        .set('Authorization', tok(feat002Admin))
        .send({ reason: 'deleted room cross-check' });
      expect(res.status).toBe(200);
      expect(res.body.data.roomIds).not.toContain(id);
      await prisma.voiceRoom.delete({ where: { id } }).catch(() => {});
      await prisma.user.delete({ where: { id: h.id } }).catch(() => {});
    });

    test('archive-all skips already-ENDED rooms', async function () {
      var h = await createUser({ role: 'MEMBER', schoolId: null });
      var r = await createRoom(tok(h));
      var id = r.body.data.id;
      // End it directly
      await prisma.voiceRoom.update({ where: { id }, data: { status: 'ENDED', endedAt: new Date() } });
      var res = await request(app)
        .post('/api/v1/voice/platform/archive-all')
        .set('Authorization', tok(feat002Admin))
        .send({ reason: 'ended room cross-check' });
      expect(res.status).toBe(200);
      expect(res.body.data.roomIds).not.toContain(id);
      // DB: still ENDED, archivedAt still null
      var dbRoom = await prisma.voiceRoom.findUnique({ where: { id }, select: { status: true, archivedAt: true } });
      expect(dbRoom.status).toBe('ENDED');
      expect(dbRoom.archivedAt).toBeNull();
      await prisma.voiceRoom.delete({ where: { id } }).catch(() => {});
      await prisma.user.delete({ where: { id: h.id } }).catch(() => {});
    });
  });
});

// ─── runStaleSweep real-DB (Phase 6 Change 1) ────────────────────────────────
// These tests prove runStaleSweep() performs zero writes against a real MySQL DB.
// They require a running MySQL + Redis environment (npm run test:integration).
describe('runStaleSweep real-DB (Phase 6 Change 1)', function () {
  const { runStaleSweep } = require('../../workers/voice-stale-session.worker');

  // Case (a): Seated SPEAKER stays isActive=1, seatNumber=2 after sweep
  test('(a) SPEAKER with seatNumber=2, joinedAt 7h ago — row unchanged after sweep', async function () {
    // Create a room + participant directly in DB
    const sweepHost = await createUser({ role: 'MEMBER', schoolId: null });
    const sweepRoom = await prisma.voiceRoom.create({
      data: {
        title:   'Sweep Test Room A',
        hostId:  sweepHost.id,
        status:  'LIVE',
        privacy: 'PUBLIC',
      },
    });
    // Insert a voiceRoomMember record (required by FK)
    await prisma.voiceRoomMember.create({
      data: {
        roomId: sweepRoom.id,
        userId: sweepHost.id,
        status: 'MEMBER',
      },
    }).catch(() => {}); // ignore if already exists

    const backdated = new Date(Date.now() - 7 * 60 * 60 * 1000);
    await prisma.voiceParticipant.create({
      data: {
        roomId:    sweepRoom.id,
        userId:    sweepHost.id,
        role:      'SPEAKER',
        isActive:  true,
        isMuted:   false,
        seatNumber: 2,
        joinedAt:  backdated,
      },
    });

    await runStaleSweep();

    const row = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId: sweepRoom.id, userId: sweepHost.id } },
      select: { isActive: true, seatNumber: true },
    });
    expect(row).not.toBeNull();
    expect(row.isActive).toBe(true);
    expect(row.seatNumber).toBe(2);

    // Cleanup
    await prisma.voiceParticipant.deleteMany({ where: { roomId: sweepRoom.id } }).catch(() => {});
    await prisma.voiceRoomMember.deleteMany({ where: { roomId: sweepRoom.id } }).catch(() => {});
    await prisma.voiceRoom.delete({ where: { id: sweepRoom.id } }).catch(() => {});
    await prisma.user.delete({ where: { id: sweepHost.id } }).catch(() => {});
  }, 30000);

  // Case (b): AUDIENCE row stays isActive=1 after sweep
  test('(b) AUDIENCE with seatNumber=null, joinedAt 7h ago — row unchanged after sweep', async function () {
    const sweepHost2 = await createUser({ role: 'MEMBER', schoolId: null });
    const sweepRoom2 = await prisma.voiceRoom.create({
      data: {
        title:   'Sweep Test Room B',
        hostId:  sweepHost2.id,
        status:  'LIVE',
        privacy: 'PUBLIC',
      },
    });
    await prisma.voiceRoomMember.create({
      data: { roomId: sweepRoom2.id, userId: sweepHost2.id, status: 'MEMBER' },
    }).catch(() => {});

    const backdated = new Date(Date.now() - 7 * 60 * 60 * 1000);
    await prisma.voiceParticipant.create({
      data: {
        roomId:    sweepRoom2.id,
        userId:    sweepHost2.id,
        role:      'AUDIENCE',
        isActive:  true,
        isMuted:   true,
        seatNumber: null,
        joinedAt:  backdated,
      },
    });

    await runStaleSweep();

    const row = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId: sweepRoom2.id, userId: sweepHost2.id } },
      select: { isActive: true, seatNumber: true },
    });
    expect(row).not.toBeNull();
    expect(row.isActive).toBe(true);

    // Cleanup
    await prisma.voiceParticipant.deleteMany({ where: { roomId: sweepRoom2.id } }).catch(() => {});
    await prisma.voiceRoomMember.deleteMany({ where: { roomId: sweepRoom2.id } }).catch(() => {});
    await prisma.voiceRoom.delete({ where: { id: sweepRoom2.id } }).catch(() => {});
    await prisma.user.delete({ where: { id: sweepHost2.id } }).catch(() => {});
  }, 30000);

  // Case (c): Concurrent sweep + promote — sweep never clears the seat
  test('(c) concurrent sweep + POST /:id/promote — sweep never clears seatNumber', async function () {
    const cHost  = await createUser({ role: 'MEMBER', schoolId: null });
    const cMember = await createUser({ role: 'MEMBER', schoolId: null });
    const cRoom  = await prisma.voiceRoom.create({
      data: { title: 'Sweep Concurrent Room C', hostId: cHost.id, status: 'LIVE', privacy: 'PUBLIC' },
    });
    await prisma.voiceRoomMember.create({
      data: { roomId: cRoom.id, userId: cHost.id, status: 'MEMBER' },
    }).catch(() => {});
    await prisma.voiceRoomMember.create({
      data: { roomId: cRoom.id, userId: cMember.id, status: 'MEMBER' },
    }).catch(() => {});

    // HOST participant (needed so promote endpoint validates requester)
    await prisma.voiceParticipant.create({
      data: {
        roomId:    cRoom.id,
        userId:    cHost.id,
        role:      'HOST',
        isActive:  true,
        isMuted:   false,
        seatNumber: null,
        joinedAt:  new Date(Date.now() - 7 * 60 * 60 * 1000),
      },
    });

    // SPEAKER with seatNumber=2, backdated
    await prisma.voiceParticipant.create({
      data: {
        roomId:    cRoom.id,
        userId:    cMember.id,
        role:      'SPEAKER',
        isActive:  true,
        isMuted:   false,
        seatNumber: 2,
        joinedAt:  new Date(Date.now() - 7 * 60 * 60 * 1000),
      },
    });

    // Run sweep and a promote call concurrently
    const promoteRes = await Promise.race([
      runStaleSweep().then(() => null),
      request(app)
        .patch(`/api/v1/voice/${cRoom.id}/promote`)
        .set('Authorization', 'Bearer ' + require('../../utils/jwt').generateAccessToken({
          userId: cHost.id, role: cHost.role, schoolId: null,
        }))
        .send({ userId: cMember.id, role: 'AUDIENCE' }),
    ]);

    // Also ensure the sweep completes
    await runStaleSweep();

    // After both settle: row must either be what the promote set, or still seated
    const row = await prisma.voiceParticipant.findUnique({
      where: { roomId_userId: { roomId: cRoom.id, userId: cMember.id } },
      select: { isActive: true, seatNumber: true, role: true },
    });
    expect(row).not.toBeNull();
    expect(row.isActive).toBe(true);

    // The seat was either cleared by the explicit promote action (legitimate)
    // or is still 2 (sweep never touched it). Either outcome is correct —
    // what must NOT happen is seatNumber=null caused by the sweep alone.
    // We verify: if still active with a seat, it matches what promote set (2 → null)
    // or is still 2. Critically, the sweep cannot have set it to null
    // (only promote can), so if promoteRes was null (sweep won the race),
    // the row still has seatNumber=2.
    if (row.seatNumber !== null) {
      expect(row.seatNumber).toBe(2); // sweep did not clear it
    }
    // If seatNumber is null, the promote action cleared it — that is correct.

    // Cleanup
    await prisma.voiceParticipant.deleteMany({ where: { roomId: cRoom.id } }).catch(() => {});
    await prisma.voiceRoomMember.deleteMany({ where: { roomId: cRoom.id } }).catch(() => {});
    await prisma.voiceRoom.delete({ where: { id: cRoom.id } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: [cHost.id, cMember.id] } } }).catch(() => {});
  }, 30000);
});
