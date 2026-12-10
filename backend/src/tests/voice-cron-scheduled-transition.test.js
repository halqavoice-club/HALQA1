'use strict';
/**
 * Voice Club — DB-11: SCHEDULED→LIVE cron race regression tests
 *
 * Verifies that the voice-scheduled-rooms-auto-live cron uses updateMany with
 * a WHERE status='SCHEDULED' predicate, so a concurrent endRoom/deleteRoom
 * cannot be overwritten. When count=0 the room is already ended — notifications
 * must be skipped.
 *
 * Style: source-grep on app.js (mirrors voice-forensic-fixes.test.js).
 * No DB, no network — pure unit.
 */

const fs   = require('fs');
const path = require('path');

const APP_JS = path.join(__dirname, '../app.js');
const src = fs.readFileSync(APP_JS, 'utf8');

// Extract the cron body for the voice-scheduled-rooms-auto-live job
function extractCron(source, cronName) {
  const idx = source.indexOf(cronName);
  if (idx === -1) return '';
  // Grab ~3000 chars covering the full cron callback
  return source.slice(idx, idx + 3000);
}

const cronBody = extractCron(src, 'voice-scheduled-rooms-auto-live');

// ═══════════════════════════════════════════════════════════════════════════
// DB-11 — cron must use updateMany with status guard
// ═══════════════════════════════════════════════════════════════════════════
describe('DB-11 — SCHEDULED→LIVE cron uses conditional updateMany', () => {
  test('cron body is found in app.js', () => {
    expect(cronBody.length).toBeGreaterThan(0);
  });

  test('cron uses voiceRoom.updateMany (not plain .update)', () => {
    // Must use updateMany — plain .update has no WHERE predicate
    expect(cronBody).toMatch(/voiceRoom\.updateMany/);
    // Must NOT use a plain .update (without Many) for the LIVE transition
    // A plain .update would have the form: voiceRoom.update({ where: { id: room.id }, data: { status: 'LIVE'
    // We check the specific pattern that was replaced
    expect(cronBody).not.toMatch(/voiceRoom\.update\s*\(\s*\{[\s\S]{0,50}where\s*:\s*\{\s*id\s*:/);
  });

  test('cron updateMany where clause includes status: SCHEDULED', () => {
    expect(cronBody).toMatch(/status\s*:\s*['"]SCHEDULED['"]/);
  });

  test('cron updateMany where clause includes deletedAt: null', () => {
    expect(cronBody).toMatch(/deletedAt\s*:\s*null/);
  });

  test('cron checks result.count and skips notifications when 0', () => {
    // The fix: if (_result.count === 0) continue;
    expect(cronBody).toMatch(/\.count\s*===\s*0/);
    expect(cronBody).toMatch(/continue/);
  });

  test('cron updateMany sets status to LIVE', () => {
    // The data payload must still set status: 'LIVE'
    const updateManyIdx = cronBody.indexOf('voiceRoom.updateMany');
    const updateManySnippet = cronBody.slice(updateManyIdx, updateManyIdx + 500);
    expect(updateManySnippet).toMatch(/status\s*:\s*['"]LIVE['"]/);
  });

  test('cron updateMany sets startedAt and lastActivityAt', () => {
    const updateManyIdx = cronBody.indexOf('voiceRoom.updateMany');
    const updateManySnippet = cronBody.slice(updateManyIdx, updateManyIdx + 500);
    expect(updateManySnippet).toMatch(/startedAt/);
    expect(updateManySnippet).toMatch(/lastActivityAt/);
  });
});
