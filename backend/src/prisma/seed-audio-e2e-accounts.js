'use strict';
/**
 * seed-audio-e2e-accounts.js — Phase 6 audio E2E test account seed
 *
 * Creates exactly two STUDENT accounts in the isolated audio E2E test database.
 * Fail-closed: every guard exits non-zero with a named reason before any write.
 *
 * Usage:
 *   NODE_ENV=test \
 *   TEST_DATABASE_URL=mysql://audio_e2e:pw@127.0.0.1:3306/halqa_audio_test \
 *   AUDIO_E2E_HOST_EMAIL=audio-host@halqa.test \
 *   AUDIO_E2E_HOST_PASSWORD=<min12chars> \
 *   AUDIO_E2E_PARTICIPANT_EMAIL=audio-participant@halqa.test \
 *   AUDIO_E2E_PARTICIPANT_PASSWORD=<min12chars> \
 *   node src/prisma/seed-audio-e2e-accounts.js
 *
 * On success prints one JSON line to stdout:
 *   {"hostUserId":"<uuid>","participantUserId":"<uuid>","emails":{...}}
 *
 * Optional: set AUDIO_E2E_TEARDOWN_ACCOUNTS=1 to delete the two accounts
 * (uses application cascade semantics, scoped to the two exact emails).
 *
 * Security design per 06-seed-security.md §1 and 08-authorization-package.md §6.7.
 */

const bcrypt = require('bcryptjs');

// ─── Fail-closed exit helper ─────────────────────────────────────────────────
function die(reason, detail) {
  process.stderr.write(`[seed-audio-e2e] FATAL ${reason}${detail ? ': ' + detail : ''}\n`);
  process.exit(1);
}

// ─── Guard 6: NODE_ENV must be 'test' ────────────────────────────────────────
if (process.env.NODE_ENV !== 'test') {
  die('TEST_ENV_REQUIRED', `NODE_ENV is "${process.env.NODE_ENV}", expected "test"`);
}

// ─── Guard 1: TEST_DATABASE_URL required and parseable ───────────────────────
const TEST_DB_URL = process.env.TEST_DATABASE_URL;
if (!TEST_DB_URL) die('TEST_DATABASE_URL_REQUIRED', 'TEST_DATABASE_URL is not set');

let parsedTestUrl;
try {
  parsedTestUrl = new URL(TEST_DB_URL);
} catch (e) {
  die('TEST_DATABASE_URL_INVALID', 'Cannot parse TEST_DATABASE_URL as a URL');
}

// ─── Guard 3: URL shape checks ───────────────────────────────────────────────
if (parsedTestUrl.protocol !== 'mysql:') {
  die('TEST_DATABASE_URL_INVALID', 'TEST_DATABASE_URL must use mysql:// protocol');
}
if (!parsedTestUrl.hostname || !parsedTestUrl.port) {
  die('TEST_DATABASE_URL_INVALID', 'TEST_DATABASE_URL must include explicit host and port');
}
if (parsedTestUrl.search) {
  die('TEST_DATABASE_URL_INVALID', 'TEST_DATABASE_URL must not contain query parameters');
}
if (parsedTestUrl.hash) {
  die('TEST_DATABASE_URL_INVALID', 'TEST_DATABASE_URL must not contain a fragment');
}

const dbUser = parsedTestUrl.username;
const dbName = decodeURIComponent(parsedTestUrl.pathname.replace(/^\//, ''));

const FORBIDDEN_USERNAMES = new Set(['root', 'halqa_user']);
const FORBIDDEN_DB_NAMES  = new Set(['halqa_db']);

if (FORBIDDEN_USERNAMES.has(dbUser.toLowerCase())) {
  die('TEST_DATABASE_URL_INVALID', `TEST_DATABASE_URL must not use the "${dbUser}" database user`);
}
if (FORBIDDEN_DB_NAMES.has(dbName.toLowerCase())) {
  die('TEST_DATABASE_URL_INVALID', `TEST_DATABASE_URL must not target the application database "${dbName}"`);
}

// ─── Guard 5: DB name must contain 'test' ────────────────────────────────────
if (!dbName.toLowerCase().includes('test')) {
  die('TEST_DATABASE_URL_INVALID',
    `TEST_DATABASE_URL database "${dbName}" must contain "test" in its name`);
}

// ─── Guard 4: production host rejection ──────────────────────────────────────
const PROD_HOST_PATTERN = /prod|production|\.rds\.amazonaws\.com$|\.aivencloud\.com$|\.psdb\.cloud$|planetscale/i;
if (PROD_HOST_PATTERN.test(parsedTestUrl.hostname)) {
  die('TEST_DATABASE_URL_INVALID',
    `TEST_DATABASE_URL hostname "${parsedTestUrl.hostname}" matches a production host pattern`);
}

// Outside CI, require loopback unless AUDIO_E2E_CI=1 opts out
const isCI = process.env.AUDIO_E2E_CI === '1';
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1']);
if (!isCI && !LOOPBACK.has(parsedTestUrl.hostname)) {
  die('TEST_DATABASE_URL_INVALID',
    `TEST_DATABASE_URL hostname "${parsedTestUrl.hostname}" must be loopback outside CI. ` +
    'Set AUDIO_E2E_CI=1 to allow remote test DBs.');
}

// ─── Guard 2: TEST_DATABASE_URL must not equal DATABASE_URL (unless opted in) ──
const APP_DB_URL = process.env.DATABASE_URL;
if (APP_DB_URL && TEST_DB_URL === APP_DB_URL) {
  if (process.env.AUDIO_E2E_ALLOW_SHARED_TEST_DB !== '1') {
    die('SHARED_DB_URL_FORBIDDEN',
      'TEST_DATABASE_URL equals DATABASE_URL. Set AUDIO_E2E_ALLOW_SHARED_TEST_DB=1 ' +
      'only when both point at the same isolated CI test DB that has passed all ownership checks.');
  }
  // If opted in, the ownership checks above already passed — log a CI note
  process.stderr.write('[seed-audio-e2e] INFO: TEST_DATABASE_URL equals DATABASE_URL; ' +
    'AUDIO_E2E_ALLOW_SHARED_TEST_DB=1 acknowledged (CI equality case).\n');
}

// ─── Guard 6b: account credentials ──────────────────────────────────────────
const HOST_EMAIL        = process.env.AUDIO_E2E_HOST_EMAIL;
const HOST_PASSWORD     = process.env.AUDIO_E2E_HOST_PASSWORD;
const PART_EMAIL        = process.env.AUDIO_E2E_PARTICIPANT_EMAIL;
const PART_PASSWORD     = process.env.AUDIO_E2E_PARTICIPANT_PASSWORD;

if (!HOST_EMAIL)    die('MISSING_ENV', 'AUDIO_E2E_HOST_EMAIL is not set');
if (!HOST_PASSWORD) die('MISSING_ENV', 'AUDIO_E2E_HOST_PASSWORD is not set');
if (!PART_EMAIL)    die('MISSING_ENV', 'AUDIO_E2E_PARTICIPANT_EMAIL is not set');
if (!PART_PASSWORD) die('MISSING_ENV', 'AUDIO_E2E_PARTICIPANT_PASSWORD is not set');

if (!HOST_EMAIL.endsWith('@halqa.test')) {
  die('INVALID_EMAIL', `AUDIO_E2E_HOST_EMAIL must end with @halqa.test, got: ${HOST_EMAIL}`);
}
if (!PART_EMAIL.endsWith('@halqa.test')) {
  die('INVALID_EMAIL', `AUDIO_E2E_PARTICIPANT_EMAIL must end with @halqa.test, got: ${PART_EMAIL}`);
}
if (HOST_EMAIL === PART_EMAIL) {
  die('INVALID_EMAIL', 'AUDIO_E2E_HOST_EMAIL and AUDIO_E2E_PARTICIPANT_EMAIL must be different');
}
if (HOST_PASSWORD.length < 12) {
  die('INVALID_PASSWORD', 'AUDIO_E2E_HOST_PASSWORD must be at least 12 characters');
}
if (PART_PASSWORD.length < 12) {
  die('INVALID_PASSWORD', 'AUDIO_E2E_PARTICIPANT_PASSWORD must be at least 12 characters');
}

// ─── Main async body ─────────────────────────────────────────────────────────
const { PrismaClient } = require('@prisma/client');

async function main() {
  // Instantiate Prisma client bound to the isolated test DB
  const prisma = new PrismaClient({
    datasources: { db: { url: TEST_DB_URL } },
    log: [],
  });

  try {
    const teardown = process.env.AUDIO_E2E_TEARDOWN_ACCOUNTS === '1';

    if (teardown) {
      // Teardown: delete the two exact accounts and their cascade dependents.
      // Uses application Prisma cascade semantics — never raw SQL across shared tables.
      process.stderr.write('[seed-audio-e2e] Teardown mode: deleting audio E2E accounts...\n');
      await prisma.user.deleteMany({
        where: { email: { in: [HOST_EMAIL, PART_EMAIL] } },
      });
      process.stderr.write('[seed-audio-e2e] Teardown complete.\n');
      return;
    }

    // Hash passwords (10 rounds — matches backend auth practice)
    const [hostHash, partHash] = await Promise.all([
      bcrypt.hash(HOST_PASSWORD, 10),
      bcrypt.hash(PART_PASSWORD, 10),
    ]);

    // H-1 fold-in: explicitly write all activation fields so the accounts are
    // immediately usable. Schema defaults are PENDING/false which block login
    // and socket auth (middleware re-checks user.status and emailVerified).
    const activationFields = {
      status: 'ACTIVE',
      emailVerified: true,
      twoFactorEnabled: false,
      mustChangePassword: false,
      phone: null,
    };

    const [hostUser, partUser] = await Promise.all([
      prisma.user.upsert({
        where:  { email: HOST_EMAIL },
        update: { passwordHash: hostHash, role: 'STUDENT', firstName: 'AudioE2E', lastName: 'Host', ...activationFields },
        create: { email: HOST_EMAIL, passwordHash: hostHash, role: 'STUDENT', firstName: 'AudioE2E', lastName: 'Host', ...activationFields },
      }),
      prisma.user.upsert({
        where:  { email: PART_EMAIL },
        update: { passwordHash: partHash, role: 'STUDENT', firstName: 'AudioE2E', lastName: 'Participant', ...activationFields },
        create: { email: PART_EMAIL, passwordHash: partHash, role: 'STUDENT', firstName: 'AudioE2E', lastName: 'Participant', ...activationFields },
      }),
    ]);

    // Guard 5b: ownership re-read — verify both rows exist with correct state
    const [hostVerify, partVerify] = await Promise.all([
      prisma.user.findUnique({ where: { id: hostUser.id }, select: { id: true, email: true, role: true, status: true } }),
      prisma.user.findUnique({ where: { id: partUser.id }, select: { id: true, email: true, role: true, status: true } }),
    ]);

    if (!hostVerify || hostVerify.email !== HOST_EMAIL || hostVerify.role !== 'STUDENT' || hostVerify.status !== 'ACTIVE') {
      die('OWNERSHIP_NOT_ESTABLISHED', `Host account verification failed: ${JSON.stringify(hostVerify)}`);
    }
    if (!partVerify || partVerify.email !== PART_EMAIL || partVerify.role !== 'STUDENT' || partVerify.status !== 'ACTIVE') {
      die('OWNERSHIP_NOT_ESTABLISHED', `Participant account verification failed: ${JSON.stringify(partVerify)}`);
    }

    // Output: single JSON line consumed by CI as AUDIO_E2E_HOST_USER_ID / AUDIO_E2E_PARTICIPANT_USER_ID
    process.stdout.write(JSON.stringify({
      hostUserId:         hostVerify.id,
      participantUserId:  partVerify.id,
      emails: {
        host:        HOST_EMAIL,
        participant: PART_EMAIL,
      },
    }) + '\n');

  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  process.stderr.write(`[seed-audio-e2e] Unexpected error: ${err.message}\n${err.stack}\n`);
  process.exit(1);
});
