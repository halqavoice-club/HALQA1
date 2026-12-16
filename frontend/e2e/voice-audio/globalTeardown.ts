/**
 * globalTeardown.ts — AUTH-R7-002 companion (Rerun 7 Phase 5 packet, Part 2)
 *
 * Idempotent, UPDATE-only reconciliation of test-owned stale Voice Club state
 * after every audio-suite execution — including runs where Playwright Worker
 * kills bypass per-test finally blocks.
 *
 * Scope is the packet's exact WHERE clauses: only rows whose room is hosted by
 * one of the two audio-E2E seed users AND titled 'HALQA Audio E2E %'.
 * Nothing outside that scope is ever touched; no DELETE statements exist here.
 *
 * Credential handling: no secret literals live in this file. TEST_DB_PASSWORD
 * is REQUIRED from the environment (fail-fast when unset) and is passed to the
 * mysql CLI via the MYSQL_PWD environment variable — never on the command
 * line, so it never appears in process listings or captured argv output.
 *
 * Implementation note: mysql2 is deliberately NOT used (not installed in this
 * worktree). The teardown shells out to the local mysql CLI via child_process,
 * mirroring the manual AUTH-R7-002 execution. Binary path and non-secret
 * connection parameters are env-overridable; only affected-row metadata and
 * residual counts are ever logged.
 */

import { execFile } from 'child_process';

const TEST_USER_IDS = [
  'acccee0e-91d1-4b51-868a-4a13351f5be8',
  'b3a97638-9bc2-4a53-8c9a-fb5d84018577',
];
const TITLE_PATTERN = 'HALQA Audio E2E %';

const MYSQL_BIN = process.env.TEST_DB_MYSQL_BIN || 'C:\\xampp\\mysql\\bin\\mysql.exe';
const DB_HOST = process.env.TEST_DB_HOST || '127.0.0.1';
const DB_PORT = process.env.TEST_DB_PORT || '3306';
const DB_USER = process.env.TEST_DB_USER || 'audio_e2e';
const DB_NAME = process.env.TEST_DB_NAME || 'halqa_test';
// Fail-fast: the password must come from the environment — never a literal.
const DB_PASSWORD = process.env.TEST_DB_PASSWORD
  ?? (() => { throw new Error('[globalTeardown] TEST_DB_PASSWORD is required'); })();

function runMysql(sql: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = [
      '-h', DB_HOST,
      '-P', DB_PORT,
      '-u', DB_USER,
      DB_NAME,
      '-e', sql,
    ];
    const env = { ...process.env, MYSQL_PWD: DB_PASSWORD };
    execFile(MYSQL_BIN, args, { windowsHide: true, env }, (err, stdout, stderr) => {
      if (err) return reject(err);
      if (stderr && !/insecure/i.test(stderr)) return reject(new Error(stderr));
      resolve(stdout);
    });
  });
}

async function globalTeardown(): Promise<void> {
  const ids = TEST_USER_IDS.map((id) => `'${id}'`).join(',');
  try {
    // Step 1 — deactivate test-owned active participants (idempotent).
    const deactivateSql = [
      `UPDATE voice_participants vp JOIN voice_rooms vr ON vp.roomId = vr.id`,
      `SET vp.isActive = 0,`,
      `    vp.leftAt = CASE WHEN vp.leftAt IS NULL THEN NOW() ELSE vp.leftAt END,`,
      `    vp.updatedAt = NOW()`,
      `WHERE vr.hostId IN (${ids})`,
      `  AND vr.title LIKE '${TITLE_PATTERN}'`,
      `  AND vp.isActive = 1;`,
    ].join('\n');
    await runMysql(deactivateSql);

    // Step 2 — end stale LIVE test-owned rooms (idempotent).
    const endRoomsSql = [
      `UPDATE voice_rooms vr`,
      `SET vr.status = 'ENDED', vr.deletedAt = NOW(), vr.updatedAt = NOW()`,
      `WHERE vr.hostId IN (${ids})`,
      `  AND vr.title LIKE '${TITLE_PATTERN}'`,
      `  AND vr.status = 'LIVE';`,
    ].join('\n');
    await runMysql(endRoomsSql);

    // Step 3 — verify zero residual scoped LIVE rooms / active participants.
    const verify = await runMysql(
      `SELECT (SELECT COUNT(*) FROM voice_rooms WHERE hostId IN (${ids}) AND title LIKE '${TITLE_PATTERN}' AND status='LIVE') AS live_rooms,` +
      ` (SELECT COUNT(*) FROM voice_participants vp JOIN voice_rooms vr ON vp.roomId=vr.id WHERE vr.hostId IN (${ids}) AND vr.title LIKE '${TITLE_PATTERN}' AND vp.isActive=1) AS active_participants;`
    );
    console.log(`[globalTeardown] AUTH-R7-002 reconciliation complete. ${verify.trim()}`);
  } catch (err) {
    // Non-fatal by design: teardown failures must never mask test results.
    console.error('[globalTeardown] AUTH-R7-002 cleanup error:', (err as Error).message);
  }
}

export default globalTeardown;
