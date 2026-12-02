/**
 * Wallet Routes
 * ─────────────────────────────────────────────────────────────────────────────
 * Mounted at /api/v1/wallet
 */

const router = require('express').Router();
const { body } = require('express-validator');
const validate = require('../middleware/validate');
const { authenticate } = require('../middleware/auth.middleware');
const rateLimit = require('express-rate-limit');
const {
  getMyWallet,
  getCoinPackages,
  purchaseCoins,
  getTransactionHistory
} = require('../controllers/wallet.controller');

router.use(authenticate);

// Purchase rate limiter: 10 purchases per hour per user
// Keyed by user ID to prevent multi-IP circumvention by authenticated users.
const purchaseRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10,
  keyGenerator: (req) => req.user?.id || req.ip,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many purchase attempts. Please wait before trying again.' }
});

// ─── Wallet balance ───────────────────────────────────────────────────────────
router.get('/me', getMyWallet);

// ─── Coin packages ────────────────────────────────────────────────────────────
router.get('/packages', getCoinPackages);

// ─── Purchase coins (dev mode — grants directly; prod: integrate payment) ─────
router.post('/purchase',
  purchaseRateLimiter,
  [body('packageId').notEmpty().withMessage('packageId is required')],
  validate,
  purchaseCoins
);

// ─── Transaction history ──────────────────────────────────────────────────────
router.get('/history', getTransactionHistory);

module.exports = router;
