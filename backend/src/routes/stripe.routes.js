'use strict';
/**
 * Stripe Routes — Phase B-2
 * Mounted at /api/v1/stripe
 * New file — does NOT modify wallet.routes.js
 */
const router = require('express').Router();
const { body } = require('express-validator');
const validate = require('../middleware/validate');
const { authenticate } = require('../middleware/auth.middleware');
const { createCheckoutSession, handleWebhook } = require('../controllers/stripe.controller');

// ─── Webhook — raw body is captured at the app level (app.js) ────────────────
// Finding 9: the router-level express.raw() that was here has been removed.
// app.js registers express.raw({ type: () => true }) scoped to /api/v1/stripe/webhook
// BEFORE the global express.json(), so the Buffer reaches signature verification
// correctly regardless of proxy content-type rewrites (Finding 11).
// Do NOT add a parser here — the app-level mount is the single source of truth.
router.post(
  '/webhook',
  handleWebhook
);

// ─── All other routes require authentication ──────────────────────────────────
router.use(authenticate);

// ─── Create Checkout Session ──────────────────────────────────────────────────
router.post(
  '/checkout',
  [body('packageId').notEmpty().withMessage('packageId required')],
  validate,
  createCheckoutSession
);

module.exports = router;
