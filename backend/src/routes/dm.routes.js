const router = require('express').Router();
const { body, query } = require('express-validator');
const validate = require('../middleware/validate');
const { authenticate } = require('../middleware/auth.middleware');
const {
  getConversations, getOrStartConversation,
  getMessages, sendMessage, markRead, deleteMessage, editMessage,
  reactToMessage, searchMessages, getUnreadCount
} = require('../controllers/dm.controller');
const { createUserRateLimiter } = require('../middleware/rateLimiter.user');

router.use(authenticate);

// DM-A-01 FIX: dedicated per-user, per-conversation DM message-send rate limiter.
// 30 messages per user per conversation per minute (B-02 Group Chat pattern).
// Key scopes to userId + convId so it only affects this route.
// Redis-backed when Redis is available; falls back to in-memory otherwise.
const dmMessageSendRateLimiter = createUserRateLimiter({
  windowMs: 60_000,
  max: 30,
  message: 'Too many messages. Please slow down.',
  keyGenerator: (req) => `${req.user?.id}:${req.params.convId}`
});

router.get('/unread-count',                    getUnreadCount);
router.get('/conversations',                   getConversations);
router.get('/conversations/:userId/with',      getOrStartConversation);

router.get('/conversations/:convId/messages',
  [
    query('limit').optional().isInt({ min: 1, max: 100 }),
    query('before').optional().isISO8601().withMessage('before must be a valid ISO date'),
  ],
  validate,
  getMessages
);

router.post('/conversations/:convId/messages',
  dmMessageSendRateLimiter,
  [
    // { nullable: true } so that body:null (sent by VOICE_ROOM_SHARE when user adds no note)
    // is treated as absent rather than failing isString().
    body('body').optional({ nullable: true }).isString().isLength({ max: 5000 }).withMessage('Message too long (max 5000 chars)'),
    body('msgType').optional().isIn(['TEXT', 'IMAGE', 'VIDEO', 'GIF', 'VOICE', 'AUDIO', 'FILE', 'VOICE_ROOM_SHARE', 'LIVE_CLASS_SHARE'])
      .withMessage('Invalid msgType'),
    body('mediaUrl').optional().isString().isLength({ min: 1, max: 2048 }).withMessage('Invalid mediaUrl'),
    body('mimeType').optional().isString().isLength({ max: 128 }),
    body('fileSize').optional().isInt({ min: 1, max: 52428800 }).withMessage('fileSize must be 1–50MB in bytes'),
    body('fileName').optional().isString().isLength({ max: 255 }),
    body('duration').optional().isInt({ min: 1 }),
    body('width').optional().isInt({ min: 1 }),
    body('height').optional().isInt({ min: 1 }),
    body('thumbnail').optional().isString().isLength({ max: 2048 }),
    body('replyToId').optional().isUUID().withMessage('replyToId must be a valid UUID'),
    // DM-I-02: client-generated idempotency key — retry with same UUID returns the existing message
    body('clientMsgId').optional().isUUID().withMessage('clientMsgId must be a valid UUID'),
    // Phase 5: structured entity reference fields (VOICE_ROOM_SHARE)
    body('refEntityType').optional({ nullable: true }).isString().isLength({ max: 50 }),
    body('refEntityId').optional({ nullable: true }).isString().isLength({ max: 36 }),
  ],
  validate,
  sendMessage
);

router.patch('/conversations/:convId/read',    markRead);
router.delete('/messages/:msgId',              deleteMessage);

router.patch('/messages/:msgId',
  [body('body').trim().notEmpty().withMessage('Message body required')],
  validate,
  editMessage
);

router.post('/messages/:msgId/reactions',
  [body('emoji').trim().notEmpty().withMessage('Emoji required')],
  validate,
  reactToMessage
);

router.get('/conversations/:convId/search',
  // DM-A-02 FIX: bound search query length to prevent unbounded LIKE scans
  [query('q').trim().notEmpty().withMessage('Query required').isLength({ max: 200 }).withMessage('Query too long (max 200 chars)')],
  validate,
  searchMessages
);

module.exports = router;
