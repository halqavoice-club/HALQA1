'use strict';

/**
 * e2e.routes.js — TEST-ONLY fixture endpoints for Detox E2E specs
 * (final audit blocker 5).
 *
 * The mobile specs mobile/e2e/voice-consent.e2e.ts and
 * mobile/e2e/voice-consent.android.e2e.ts call
 *   POST {API_BASE}/e2e/send-dm   with header "x-e2e-token"
 *   body: { toUserId, text }
 * to inject a DM into the recipient's conversation so the spec can assert
 * real-time Socket.IO delivery without a second signed-in device.
 *
 * Safety:
 *   - Mounted ONLY when NODE_ENV === 'test' or E2E_TEST_API_TOKEN is set.
 *   - NEVER mounted when NODE_ENV === 'production' (even if a token leaks in).
 *   - Every request must present x-e2e-token matching E2E_TEST_API_TOKEN (401
 *     otherwise; 404 when no token is configured).
 *   - The endpoint only writes into the recipient's EXISTING fixture
 *     conversation — it cannot create conversations for arbitrary users.
 */

const router = require('express').Router();
const { v4: uuidv4 } = require('uuid');
const prisma = require('../utils/prisma');
const { successResponse, errorResponse } = require('../utils/response');
const logger = require('../utils/logger');

function shouldMountE2eRoutes() {
  if (process.env.NODE_ENV === 'production') return false;
  return process.env.NODE_ENV === 'test' || Boolean(process.env.E2E_TEST_API_TOKEN);
}

function requireE2eToken(req, res, next) {
  const expected = process.env.E2E_TEST_API_TOKEN;
  if (!expected) return errorResponse(res, 'E2E test API is not enabled', 404);
  const provided = req.headers['x-e2e-token'];
  if (!provided || provided !== expected) {
    return errorResponse(res, 'Invalid or missing E2E test token', 401);
  }
  return next();
}

router.post('/send-dm', requireE2eToken, async (req, res, next) => {
  try {
    const { toUserId, text } = req.body || {};
    if (!toUserId || !String(text ?? '').trim()) {
      return errorResponse(res, 'toUserId and text are required', 400);
    }

    // Locate the recipient's most recent DM conversation. The CI fixture must
    // provision one (the "shows existing conversations" spec step depends on it
    // anyway). We only ever send INTO an existing conversation.
    const conv = await prisma.dmConversation.findFirst({
      where: { OR: [{ userAId: toUserId }, { userBId: toUserId }] },
      orderBy: { lastMessageAt: 'desc' },
    });
    if (!conv) {
      return errorResponse(res, 'No DM conversation fixture exists for toUserId — provision one before running the Detox DM spec', 409);
    }

    // The message is authored by the OTHER party of the conversation so it
    // renders as an incoming message for the recipient.
    const senderId = conv.userAId === toUserId ? conv.userBId : conv.userAId;
    const senderIsA = conv.userAId === senderId;

    const created = await prisma.directMessage.create({
      data: {
        id:             uuidv4(),
        conversationId: conv.id,
        senderId,
        receiverId:     toUserId,
        body:           String(text).trim().slice(0, 5000),
        msgType:        'TEXT',
        status:         'SENT',
      },
    });

    await prisma.dmConversation.update({
      where: { id: conv.id },
      data: {
        lastMessage:   created.body.slice(0, 100),
        lastMessageAt: created.createdAt || new Date(),
        lastSenderId:  senderId,
        ...(senderIsA ? { unreadB: { increment: 1 } } : { unreadA: { increment: 1 } }),
      },
    });

    // Real-time delivery via the same dm:message event the app listens for.
    const { getIo } = require('../sockets');
    const io = getIo();
    if (io) {
      io.to(`user:${toUserId}`).emit('dm:message', {
        convId: conv.id,
        message: {
          ...created,
          createdAt: created.createdAt instanceof Date
            ? created.createdAt.toISOString()
            : created.createdAt,
        },
      });
    } else {
      logger.warn('[e2e:send-dm] Socket.IO instance unavailable — message stored but not pushed in real time');
    }

    return successResponse(res, { messageId: created.id, conversationId: conv.id }, 'E2E test DM delivered');
  } catch (error) {
    return next(error);
  }
});

function mountE2eRoutes(app) {
  if (!shouldMountE2eRoutes()) return false;
  app.use('/api/v1/e2e', router);
  logger.info('[e2e-routes] TEST-ONLY /api/v1/e2e routes mounted (Detox DM fixture)');
  return true;
}

module.exports = { router, mountE2eRoutes, shouldMountE2eRoutes };
