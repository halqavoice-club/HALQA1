'use strict';
/**
 * platformVoiceModeration.middleware.js
 * ─────────────────────────────────────────────────────────────────────────────
 * WS3 / EV-5.2 — SUPER_ADMIN platform-level Voice Club moderation authorization.
 *
 * AUTHORITATIVE PRODUCT DECISION:
 *   SUPER_ADMIN is permitted to end or archive any HALQA Voice Club room as a
 *   distinct PLATFORM-LEVEL moderation action. SUPER_ADMIN must NOT become
 *   HOST or obtain ordinary room-role privileges (speaker, seat, microphone).
 *
 * This middleware runs AFTER authenticate. It:
 *   1. Requires req.user.role === 'SUPER_ADMIN' (403 otherwise — this is a
 *      platform-tier action, not obtainable through school membership or any
 *      room role).
 *   2. Requires a non-empty string 'reason' in req.body (400 otherwise) so
 *      every platform termination carries a recorded justification.
 *   3. Sets req.platformModeration = { reason } for the controller.
 *
 * It deliberately performs NO VoiceParticipant lookup and grants NO room
 * role — it is a separate authorization path, orthogonal to checkVoiceRole.
 * It does not bypass SchoolMembership or school-specific Live Class
 * authorization; it only guards the Voice Club platform-end/archive routes.
 *
 * Usage:
 *   router.patch('/:id/platform-end',
 *     authenticate,
 *     platformVoiceModeration,
 *     platformEndRoom
 *   );
 * ─────────────────────────────────────────────────────────────────────────────
 */
const { errorResponse } = require('../utils/response');

/**
 * Platform-level Voice Club moderation authorization.
 * Must be mounted AFTER authenticate (req.user must exist).
 */
async function platformVoiceModeration(req, res, next) {
  try {
    // ── 1. Platform tier only ──────────────────────────────────────────────
    // SCHOOL_ADMIN, TEACHER, STUDENT, GUARDIAN, MEMBER — every room role — all 403.
    // School membership alone never grants platform moderation.
    if (!req.user || req.user.role !== 'SUPER_ADMIN') {
      return errorResponse(res, 'Platform moderation requires SUPER_ADMIN', 403);
    }

    // ── 2. Mandatory recorded reason ────────────────────────────────────────
    // Every platform termination is audited with this reason.
    const reason = req.body && typeof req.body.reason === 'string'
      ? req.body.reason.trim()
      : '';
    if (!reason) {
      return errorResponse(res, 'A moderation reason is required', 400);
    }
    if (reason.length > 1000) {
      return errorResponse(res, 'Reason must be at most 1000 characters', 400);
    }

    // ── 3. Attach for the controller ────────────────────────────────────────
    req.platformModeration = { reason };

    // Grants no room role, performs no participant lookup.
    return next();
  } catch (error) {
    return next(error);
  }
}

module.exports = { platformVoiceModeration };
