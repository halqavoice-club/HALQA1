/**
 * PHASE 6 — REG-M-01..03 — Voice mute-path regression tests
 *
 * Scope §1.1 entry 13 / report §5.4. Guards the toggleMute authorization
 * invariants around the Phase 6 limiter work: HOST cannot be muted by a
 * moderator, a moderator mute writes both isMuted and mutedByModerator
 * without touching the stage seat, and a moderator-muted speaker cannot
 * self-unmute. Fully mocked — no DB, no SFU, no network.
 */

'use strict';

jest.mock('../../utils/livekitService', () => ({
  sfuEvict: jest.fn().mockResolvedValue({ enforced: true }),
  sfuRevokePublish: jest.fn().mockResolvedValue({ enforced: true, reason: 'ALLOWED' }),
  getLivekitRoomService: jest.fn(() => null),
}));
jest.mock('../../utils/prisma', () => ({
  $transaction: jest.fn(),
  $queryRaw: jest.fn(),
  $executeRaw: jest.fn(),
  user: { findUnique: jest.fn(), findFirst: jest.fn() },
  voiceRoom: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  voiceParticipant: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn(), findMany: jest.fn() },
  voiceMessage: { create: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn() },
  voiceRoomMember: { findUnique: jest.fn(), upsert: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
}));
jest.mock('../../utils/response', () => ({
  successResponse: (res, data, message, status = 200) => {
    res.statusCode = status;
    res.body = { success: true, data, message };
    return res;
  },
  errorResponse: (res, message, status = 400) => {
    res.statusCode = status;
    res.body = { success: false, message };
    return res;
  },
  paginatedResponse: jest.fn(),
  getPagination: jest.fn(),
  buildPaginationMeta: jest.fn(),
}));
jest.mock('../../utils/redis', () => ({
  getRedis: jest.fn(() => ({ eval: jest.fn() })),
  isRedisReady: jest.fn(() => false),
  setCache: jest.fn(),
  getCache: jest.fn(),
  deleteCache: jest.fn().mockResolvedValue(undefined),
  deleteCachePattern: jest.fn(),
}));
jest.mock('../../utils/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));
jest.mock('../../sockets', () => ({ getIo: () => null }));

const prisma = require('../../utils/prisma');
const livekitService = require('../../utils/livekitService');
const voice = require('../../controllers/voice.controller');

function reqRes(userId = 'host-1', body = {}) {
  const req = {
    params: { id: 'room-1' },
    user: { id: userId, role: 'MEMBER', firstName: 'A', lastName: 'B' },
    body,
  };
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  const next = jest.fn();
  return { req, res, next };
}

describe('PHASE 6 — REG-M: voice mute-path regression', () => {
  beforeEach(() => { jest.clearAllMocks(); });

  test('REG-M-01 — a moderator cannot mute the HOST (403, no state write)', async () => {
    prisma.voiceParticipant.findUnique.mockImplementation(async ({ where }) => {
      const uid = where.roomId_userId.userId;
      if (uid === 'host-1') return { role: 'MODERATOR', isActive: true }; // moderator caller
      return { id: 'ph', role: 'HOST', isActive: true, seatNumber: 1, isMuted: false, mutedByModerator: false };
    });
    const r = reqRes('host-1', { isMuted: true, targetUserId: 'target-host' });
    await voice.toggleMute(r.req, r.res, r.next);
    expect(r.res.statusCode).toBe(403);
    expect(r.res.body.message).toMatch(/host cannot be muted/i);
    expect(prisma.voiceParticipant.updateMany).not.toHaveBeenCalled();
    expect(r.next).not.toHaveBeenCalled();
  });

  test('REG-M-02 — a moderator mute writes isMuted + mutedByModerator and reports the muted state', async () => {
    prisma.voiceParticipant.findUnique.mockImplementation(async ({ where, select }) => {
      const uid = where.roomId_userId.userId;
      if (uid === 'host-1') return { role: 'HOST', isActive: true };
      if (select) {
        return { id: 'p3', role: 'SPEAKER', isActive: true, seatNumber: 5, isMuted: true, mutedByModerator: true };
      }
      return { id: 'p3', role: 'SPEAKER', isActive: true, seatNumber: 5, isMuted: false, mutedByModerator: false };
    });
    prisma.voiceParticipant.updateMany.mockResolvedValue({ count: 1 });
    prisma.voiceRoom.findUnique.mockResolvedValue({ micLocked: false, allMuted: false });
    const r = reqRes('host-1', { isMuted: true, targetUserId: 'user-3' });
    await voice.toggleMute(r.req, r.res, r.next);
    expect(r.res.statusCode).toBe(200);
    expect(r.res.body.data.isMuted).toBe(true);
    expect(r.res.body.data.mutedByModerator).toBe(true);
    expect(prisma.voiceParticipant.updateMany).toHaveBeenCalledTimes(1);
    const args = prisma.voiceParticipant.updateMany.mock.calls[0][0];
    expect(args.data).toEqual({ isMuted: true, mutedByModerator: true });
    expect(args.data).not.toHaveProperty('seatNumber');
    // Moderator mute enforces the SFU revoke with the computed permission.
    expect(livekitService.sfuRevokePublish).toHaveBeenCalled();
  });

  test('REG-M-03 — a speaker muted by a moderator cannot self-unmute (403)', async () => {
    prisma.voiceParticipant.findUnique.mockResolvedValue({
      id: 'p4', role: 'SPEAKER', isActive: true, seatNumber: 6,
      isMuted: true, mutedByModerator: true,
    });
    const r = reqRes('user-4', { isMuted: false }); // self action
    await voice.toggleMute(r.req, r.res, r.next);
    expect(r.res.statusCode).toBe(403);
    expect(r.res.body.message).toMatch(/muted by a moderator and cannot unmute yourself/i);
    expect(prisma.voiceParticipant.updateMany).not.toHaveBeenCalled();
    expect(r.next).not.toHaveBeenCalled();
  });
});
