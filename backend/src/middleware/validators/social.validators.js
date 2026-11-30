'use strict';
/**
 * social.validators.js
 *
 * SOC-021: UUID parameter validation for social routes.
 *
 * Validates `:userId` route parameters before any database lookup occurs.
 * Invalid or malformed values are rejected with HTTP 400 — no DB query is made
 * and the response does not reveal whether the target account exists.
 *
 * Uses express-validator `param()` — the same framework already used by
 * pk.routes.js and schoolMembership.routes.js. The validate middleware
 * (middleware/validate.js) collects the errors and returns the 400 response.
 */
const { param } = require('express-validator');
const validate  = require('../validate');

/**
 * validateUserId
 *
 * Array of middleware: [validation rule, error handler].
 * Spread into route definitions:
 *
 *   router.get('/followers/:userId', ...validateUserId, getFollowers);
 *
 * Accepts:   standard UUID v4  (8-4-4-4-12 hex, case-insensitive)
 * Rejects:   empty string, truncated UUIDs, extra segments, SQL injection
 *            strings, non-hex characters, and anything that is not a UUID.
 */
const validateUserId = [
  param('userId')
    .isUUID()
    .withMessage('userId must be a valid UUID'),
  validate,
];

module.exports = { validateUserId };
