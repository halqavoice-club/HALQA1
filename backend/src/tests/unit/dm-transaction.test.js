'use strict';
/**
 * dm-transaction.test.js — REM-H10
 * ─────────────────────────────────────────────────────────────────────────────
 * Verifies that the DM sendMessage handler wraps its DB writes in a single
 * atomic prisma.$transaction and that Socket.IO is NOT called on rollback.
 *
 * Three acceptance criteria:
 *  1. Successful message → lastMessageAt updated atomically (same transaction)
 *  2. Transaction failure mid-write → neither message nor conversation update
 *     persists (rollback — $transaction rejects, 500 is returned)
 *  3. Socket.IO emit is NOT called when the transaction rolls back
 *
 * All external dependencies are mocked; no live DB, Redis, or network.
 */

// ── Mocks (must be declared before any require of the module under test) ──────
jest.mock('../../utils/prisma');
jest.mock('../../utils/redis', () => ({
  isRedisReady: jest.fn(() => false),
  getCache:     jest.fn().mockResolvedValue(null),
  setCache:     jest.fn().mockResolvedValue(undefined),
  deleteCache:  jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../utils/logger', () => ({
  info:  jest.fn(),
  warn:  jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));
jest.mock('../../utils/push', () => ({ sendPush: jest.fn() }));
jest.mock('../../utils/storage', () => ({
  STORAGE_TYPE:      'local',
  generateSignedUrl: jest.fn(),
  extractKeyFromUrl: jest.fn((url) => url ? `key/${url}` : null),
  isCloudStorage:    jest.fn(() => false),
}));
jest.mock('../../middleware/auth.middleware', () => ({
  authenticate: jest.fn((req, _res, next) => {
    if (!req._mockUser) return _res.status(401).json({ success: false, message: 'Unauthorized' });
    req.user = req._mockUser;
    next();
  }),
  authorize:           (..._r) => (_q, _s, next) => next(),
  requireSchoolAccess: (_q, _s, next) => next(),
  optionalAuth:        (_q, _s, next) => next(),
}));

// ── Socket.IO mock (controllable per-test) ────────────────────────────────────
const mockEmit = jest.fn();
const mockTo   = jest.fn().mockReturnValue({ emit: mockEmit });
const mockIo   = { to: mockTo, in: jest.fn().mockReturnValue({ fetchSockets: jest.fn().mockResolvedValue([]) }) };

jest.mock('../../sockets', () => ({
  getIo: jest.fn(() => mockIo),
}));

// ── Imports ───────────────────────────────────────────────────────────────────
const request = require('supertest');
const express = require('express');
const prisma  = require('../../utils/prisma');
const { getIo } = require('../../sockets');

// ── Test app ──────────────────────────────────────────────────────────────────
function buildApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.headers['x-mock-user']) req._mockUser = JSON.parse(req.headers['x-mock-user']);
    next();
  });
  app.use('/api/v1/dm', require('../../routes/dm.routes'));
  app.use((err, _req, res, _next) => {
    res.status(err.statusCode || err.status || 500).json({ success: false, message: err.message });
  });
  return app;
}

function userHdr(u) { return JSON.stringify(u); }

// ── Shared fixtures ───────────────────────────────────────────────────────────
const SENDER   = { id: 'tx-user-a', role: 'MEMBER', firstName: 'Alice', lastName: 'A', avatarUrl: null };
const RECEIVER = { id: 'tx-user-b', role: 'MEMBER', firstName: 'Bob',   lastName: 'B', avatarUrl: null };
const CONV_ID  = 'tx-conv-1';
const MSG_ID   = 'tx-msg-1';

const baseConv = {
  id:            CONV_ID,
  userAId:       SENDER.id,
  userBId:       RECEIVER.id,
  unreadA:       0,
  unreadB:       0,
  lastMessage:   null,
  lastMessageAt: null,
  lastSenderId:  null,
};

const createdMsg = {
  id:             MSG_ID,
  conversationId: CONV_ID,
  senderId:       SENDER.id,
  receiverId:     RECEIVER.id,
  body:           'hello',
  msgType:        'TEXT',
  mediaUrl:       null,
  thumbnail:      null,
  status:         'SENT',
  createdAt:      new Date('2026-01-01T12:00:00Z'),
  updatedAt:      new Date('2026-01-01T12:00:00Z'),
  reactions:      [],
  replyTo:        null,
  replyToId:      null,
  sender:         SENDER,
  mimeType:       null,
  fileSize:       null,
  fileName:       null,
  duration:       null,
  width:          null,
  height:         null,
  refEntityType:  null,
  refEntityId:    null,
  clientMsgId:    null,
  deletedBySender:   false,
  deletedByReceiver: false,
  storyId:        null,
  story:          null,
  isEdited:       false,
  editedAt:       null,
};

// ── beforeEach: reset all mocks ───────────────────────────────────────────────
let app;
beforeEach(() => {
  jest.clearAllMocks();

  // friendRequest, guardianStudent are not in the prisma mock by default —
  // use the same defensive pattern as dm-block-fail-closed.test.js.
  if (!prisma.friendRequest)               prisma.friendRequest             = { findFirst: jest.fn() };
  else if (!prisma.friendRequest.findFirst) prisma.friendRequest.findFirst  = jest.fn();
  else                                      prisma.friendRequest.findFirst.mockReset();

  if (!prisma.guardianStudent)                prisma.guardianStudent             = { findFirst: jest.fn() };
  else if (!prisma.guardianStudent.findFirst) prisma.guardianStudent.findFirst   = jest.fn();
  else                                        prisma.guardianStudent.findFirst.mockReset();

  if (!prisma.schoolMembership)                prisma.schoolMembership             = { findFirst: jest.fn() };
  else if (!prisma.schoolMembership.findFirst) prisma.schoolMembership.findFirst   = jest.fn();
  else                                         prisma.schoolMembership.findFirst.mockReset();

  // Default prisma stubs (all pass unless overridden per test)
  prisma.dmConversation.findUnique.mockResolvedValue(baseConv);
  prisma.userBlock.findFirst.mockResolvedValue(null);           // no block
  prisma.user.findUnique.mockResolvedValue({ role: 'MEMBER' }); // areFriends user lookup
  prisma.schoolMembership.findFirst.mockResolvedValue(null);
  prisma.guardianStudent.findFirst.mockResolvedValue(null);
  prisma.friendRequest.findFirst.mockResolvedValue({ id: 'fr-1', status: 'ACCEPTED' }); // are friends
  prisma.directMessage.findFirst.mockResolvedValue(null);       // no idempotency hit

  // $transaction: by default execute the callback and return its result
  prisma.$transaction.mockImplementation(async (fn) => {
    const tx = {
      directMessage:  { create: jest.fn().mockResolvedValue(createdMsg) },
      dmConversation: { update: jest.fn().mockResolvedValue({ ...baseConv, lastMessageAt: createdMsg.createdAt }) },
    };
    return fn(tx);
  });

  // Socket.IO mock wired to return empty sockets (receiver offline)
  getIo.mockReturnValue(mockIo);
  mockIo.in.mockReturnValue({ fetchSockets: jest.fn().mockResolvedValue([]) });

  app = buildApp();
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 1: Successful message — lastMessageAt updated atomically in transaction
// ─────────────────────────────────────────────────────────────────────────────
describe('REM-H10 Test 1: successful message is atomic', () => {
  it('calls $transaction once and updates lastMessageAt inside it', async () => {
    let capturedTx = null;

    prisma.$transaction.mockImplementation(async (fn) => {
      const tx = {
        directMessage:  { create: jest.fn().mockResolvedValue(createdMsg) },
        dmConversation: { update: jest.fn().mockResolvedValue({ ...baseConv, lastMessageAt: createdMsg.createdAt }) },
      };
      capturedTx = tx;
      return fn(tx);
    });

    const res = await request(app)
      .post(`/api/v1/dm/conversations/${CONV_ID}/messages`)
      .set('x-mock-user', userHdr(SENDER))
      .send({ body: 'hello' });

    expect(res.status).toBe(201);

    // $transaction must have been called
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);

    // Both writes happened inside the transaction (capturedTx), not on the outer prisma
    expect(capturedTx.directMessage.create).toHaveBeenCalledTimes(1);
    expect(capturedTx.dmConversation.update).toHaveBeenCalledTimes(1);

    // The conversation update used the message's createdAt
    const updateCall = capturedTx.dmConversation.update.mock.calls[0][0];
    expect(updateCall.data.lastMessageAt).toEqual(createdMsg.createdAt);

    // Outer prisma.directMessage.create should NOT have been called directly
    expect(prisma.directMessage.create).not.toHaveBeenCalled();
    // Outer prisma.dmConversation.update should NOT have been called directly
    expect(prisma.dmConversation.update).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 2: Transaction failure — neither message nor lastMessageAt persists
// ─────────────────────────────────────────────────────────────────────────────
describe('REM-H10 Test 2: transaction rollback leaves no partial state', () => {
  it('propagates the transaction error and does not return 201', async () => {
    const txError = new Error('Simulated DB write failure mid-transaction');

    prisma.$transaction.mockRejectedValue(txError);

    const res = await request(app)
      .post(`/api/v1/dm/conversations/${CONV_ID}/messages`)
      .set('x-mock-user', userHdr(SENDER))
      .send({ body: 'hello' });

    // The transaction threw — the handler must NOT return 201
    expect(res.status).not.toBe(201);

    // $transaction was called (attempt was made)
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);

    // Neither the message nor the conversation snapshot were written outside tx
    expect(prisma.directMessage.create).not.toHaveBeenCalled();
    expect(prisma.dmConversation.update).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 3: Socket.IO emit NOT called on transaction rollback
// ─────────────────────────────────────────────────────────────────────────────
describe('REM-H10 Test 3: Socket.IO emit suppressed on rollback', () => {
  it('does not call io.to().emit() when the transaction rejects', async () => {
    prisma.$transaction.mockRejectedValue(new Error('DB failure'));

    await request(app)
      .post(`/api/v1/dm/conversations/${CONV_ID}/messages`)
      .set('x-mock-user', userHdr(SENDER))
      .send({ body: 'hello' });

    // No socket emission should have occurred
    expect(mockTo).not.toHaveBeenCalled();
    expect(mockEmit).not.toHaveBeenCalled();
  });
});
