'use strict';
/**
 * Voice Club — VC-F-002 / SEC-01: P1 batch fix regression tests
 *
 * VC-F-002: maxSpeakers capped at 12 in both createRoomSchema and updateRoomSchema.
 *   - POST /voice with maxSpeakers=13 → 400
 *   - POST /voice with maxSpeakers=12 → passes validation
 *   - POST /voice with maxSpeakers=50 → 400
 *
 * SEC-01: GET /:id/queue guarded by requireVoiceParticipant().
 *   - Non-participant gets 403 (middleware rejects before controller)
 *   - Route uses requireVoiceParticipant() middleware
 *
 * Style: source-grep for route/validator shape + Zod schema behaviour tests.
 * No DB, no network — pure unit.
 */

const fs   = require('fs');
const path = require('path');

const VALIDATOR_PATH = path.join(__dirname, '../middleware/validators/voice.validator.js');
const ROUTES_PATH    = path.join(__dirname, '../routes/voice.routes.js');

const validatorSrc = fs.readFileSync(VALIDATOR_PATH, 'utf8');
const routesSrc    = fs.readFileSync(ROUTES_PATH,    'utf8');

// ─── Load the actual Zod schemas ─────────────────────────────────────────────
// Schemas are pure data-validation objects — safe to require in unit tests
// (no DB, no network, no side effects).
jest.mock('../utils/response', () => ({
  errorResponse: jest.fn(),
}));

const { createRoomSchema, updateRoomSchema } = require('../middleware/validators/voice.validator');

// ═══════════════════════════════════════════════════════════════════════════
// VC-F-002 — Zod schema rejects maxSpeakers > 12
// ═══════════════════════════════════════════════════════════════════════════
describe('VC-F-002 — createRoomSchema rejects maxSpeakers > 12', () => {
  test('maxSpeakers=13 fails validation with 400-worthy error', () => {
    const result = createRoomSchema.safeParse({ title: 'Test', maxSpeakers: 13 });
    expect(result.success).toBe(false);
    const messages = (result.error.issues ?? result.error.errors ?? []).map(e => e.message);
    expect(messages.some(m => /12/.test(m))).toBe(true);
  });

  test('maxSpeakers=50 fails validation', () => {
    const result = createRoomSchema.safeParse({ title: 'Test', maxSpeakers: 50 });
    expect(result.success).toBe(false);
  });

  test('maxSpeakers=12 passes validation', () => {
    const result = createRoomSchema.safeParse({ title: 'Test', maxSpeakers: 12 });
    expect(result.success).toBe(true);
  });

  test('maxSpeakers=2 (minimum) passes validation', () => {
    const result = createRoomSchema.safeParse({ title: 'Test', maxSpeakers: 2 });
    expect(result.success).toBe(true);
  });

  test('maxSpeakers=1 (below minimum) fails validation', () => {
    const result = createRoomSchema.safeParse({ title: 'Test', maxSpeakers: 1 });
    expect(result.success).toBe(false);
  });
});

describe('VC-F-002 — updateRoomSchema rejects maxSpeakers > 12', () => {
  test('maxSpeakers=13 fails validation', () => {
    const result = updateRoomSchema.safeParse({ maxSpeakers: 13 });
    expect(result.success).toBe(false);
  });

  test('maxSpeakers=50 fails validation', () => {
    const result = updateRoomSchema.safeParse({ maxSpeakers: 50 });
    expect(result.success).toBe(false);
  });

  test('maxSpeakers=12 passes validation', () => {
    const result = updateRoomSchema.safeParse({ maxSpeakers: 12 });
    expect(result.success).toBe(true);
  });
});

describe('VC-F-002 — validator source caps at 12 (not 50)', () => {
  test('createRoomSchema source does not contain max(50)', () => {
    // Confirm the old .max(50) cap is gone from createRoomSchema
    const createIdx = validatorSrc.indexOf('createRoomSchema');
    const updateIdx = validatorSrc.indexOf('updateRoomSchema');
    const createSection = validatorSrc.slice(createIdx, updateIdx);
    // Use word boundary: .max(50) but not .max(500) or .max(100)
    expect(createSection).not.toMatch(/\.max\s*\(\s*50\s*[,)]/);
    expect(createSection).toMatch(/\.max\s*\(\s*12/);
  });

  test('updateRoomSchema source does not contain max(50)', () => {
    const updateIdx = validatorSrc.indexOf('updateRoomSchema');
    const updateSection = validatorSrc.slice(updateIdx, updateIdx + 800);
    // Use word boundary: .max(50) but not .max(500) or .max(100)
    expect(updateSection).not.toMatch(/\.max\s*\(\s*50\s*[,)]/);
    expect(updateSection).toMatch(/\.max\s*\(\s*12/);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// SEC-01 — GET /:id/queue guarded by requireVoiceParticipant()
// ═══════════════════════════════════════════════════════════════════════════
describe('SEC-01 — GET /:id/queue has requireVoiceParticipant() guard', () => {
  test('routes file registers requireVoiceParticipant on the queue route', () => {
    // Find the queue route registration line
    const queueRouteIdx = routesSrc.indexOf("'/:id/queue'");
    expect(queueRouteIdx).toBeGreaterThan(-1);
    // Within 200 chars of the route definition, requireVoiceParticipant must appear
    const routeSnippet = routesSrc.slice(queueRouteIdx, queueRouteIdx + 200);
    expect(routeSnippet).toMatch(/requireVoiceParticipant\s*\(\s*\)/);
  });

  test('routes file has requireVoiceParticipant imported from voiceRole.middleware', () => {
    expect(routesSrc).toMatch(/requireVoiceParticipant/);
    expect(routesSrc).toMatch(/voiceRole\.middleware/);
  });

  test('queue route uses requireVoiceParticipant before getQueueHandler', () => {
    // requireVoiceParticipant must appear before getQueueHandler in the route
    const participantIdx = routesSrc.indexOf('requireVoiceParticipant', routesSrc.indexOf("'/:id/queue'"));
    const handlerIdx     = routesSrc.indexOf('getQueueHandler',          routesSrc.indexOf("'/:id/queue'"));
    expect(participantIdx).toBeGreaterThan(-1);
    expect(handlerIdx).toBeGreaterThan(-1);
    expect(participantIdx).toBeLessThan(handlerIdx);
  });

  test('SEC-01 fix comment is present in routes', () => {
    expect(routesSrc).toMatch(/SEC-01/);
  });
});
