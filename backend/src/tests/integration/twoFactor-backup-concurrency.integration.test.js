'use strict';
/**
 * AUTH-021 — Atomic backup-code consumption (real MariaDB concurrency)
 * ─────────────────────────────────────────────────────────────────────────────
 * Proves the optimistic `UPDATE ... WHERE id = ? AND twoFactorBackupCodes = ?`
 * guard actually serializes concurrent consumers on a real database.
 *
 * Runs ONLY when:
 *   - 127.0.0.1:3307 is reachable, and
 *   - DATABASE_URL points at the `halqa_test` database (port 3307).
 * Otherwise the whole suite is SKIPPED with an explanation — the application
 * database (`halqa_db`, port 3306) is never touched.
 *
 * The concurrency exercise uses a dedicated scratch table so no production
 * or shared schema is mutated.
 */

const { execSync } = require('child_process');

// ─── Guard: only run against halqa_test on 127.0.0.1:3307 ─────────────────────
const RAW_URL = process.env.AUTH021_TEST_DATABASE_URL;

function isValidTestUrl(url) {
  if (!url) return false;
  try {
    const u = new URL(url);
    const isTestDb = /halqa_test|_test|test_/.test(u.pathname);
    return isTestDb && u.hostname === '127.0.0.1' && u.port === '3307';
  } catch {
    return false;
  }
}

function isTestDbReachable() {
  try {
    execSync(
      'node -e "const n=require(\'net\');const s=n.connect(3307,\'127.0.0.1\');' +
      's.on(\'connect\',()=>{s.end();process.exit(0)});' +
      's.on(\'error\',()=>process.exit(1));' +
      'setTimeout(()=>process.exit(1),2000);"',
      { timeout: 5000, stdio: 'ignore' }
    );
    return true;
  } catch {
    return false;
  }
}

const DB_AVAILABLE = !!(RAW_URL && isValidTestUrl(RAW_URL) && isTestDbReachable());
const suite = DB_AVAILABLE ? describe : describe.skip;

if (!DB_AVAILABLE) {
  // eslint-disable-next-line no-console
  process.stderr.write(
    '\n[SKIPPED] AUTH-021 MariaDB concurrency tests: 127.0.0.1:3307 (halqa_test) is not ' +
    'reachable or AUTH021_TEST_DATABASE_URL is not set to the halqa_test connection string ' +
    'on port 3307. Start the test MariaDB and export ' +
    'AUTH021_TEST_DATABASE_URL=mysql://user:pass@127.0.0.1:3307/halqa_test to run them.\n\n'
  );
}

suite('AUTH-021 — atomic backup-code consumption (MariaDB, halqa_test)', () => {
  let prisma;
  const TABLE = 'auth021_backup_codes_concurrency';

  beforeAll(async () => {
    if (!DB_AVAILABLE) return; // skipped — never construct a client in unit mode
    const { PrismaClient } = require('@prisma/client');
    prisma = new PrismaClient({ datasources: { db: { url: RAW_URL } } });
    await prisma.$executeRawUnsafe(
      `CREATE TABLE IF NOT EXISTS \`${TABLE}\` (
        id INT PRIMARY KEY,
        codes JSON NOT NULL
      )`
    );
  });

  afterAll(async () => {
    if (!prisma) return;
    try {
      await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS \`${TABLE}\``);
    } finally {
      await prisma.$disconnect();
    }
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(`DELETE FROM \`${TABLE}\``);
  });

  test('two concurrent conditional UPDATEs with the same snapshot — exactly one succeeds', async () => {
    const codes = ['hash-a', 'hash-b', 'hash-c'];
    const snapshot = JSON.stringify(codes);
    const updated = JSON.stringify(codes.slice(1));

    await prisma.$executeRawUnsafe(
      `INSERT INTO \`${TABLE}\` (id, codes) VALUES (1, ?)`,
      snapshot
    );

    // Two consumers read the same snapshot and both try the conditional UPDATE
    // $executeRawUnsafe is required because $executeRaw tagged templates cannot
    // interpolate table names (they become parameterised placeholders, error 1146).
    const [r1, r2] = await Promise.all([
      prisma.$executeRawUnsafe(
        `UPDATE \`${TABLE}\` SET codes = ? WHERE id = ? AND codes = ?`,
        updated, 1, snapshot
      ),
      prisma.$executeRawUnsafe(
        `UPDATE \`${TABLE}\` SET codes = ? WHERE id = ? AND codes = ?`,
        updated, 1, snapshot
      ),
    ]);

    expect(r1 + r2).toBe(1);
  });

  test('same snapshot attempted twice sequentially — second UPDATE affects 0 rows', async () => {
    const codes = ['hash-x', 'hash-y'];
    const snapshot = JSON.stringify(codes);
    const updated = JSON.stringify([codes[1]]);

    await prisma.$executeRawUnsafe(
      `INSERT INTO \`${TABLE}\` (id, codes) VALUES (1, ?)`,
      snapshot
    );

    // $executeRawUnsafe required: table name cannot be a tagged-template parameter
    const first  = await prisma.$executeRawUnsafe(
      `UPDATE \`${TABLE}\` SET codes = ? WHERE id = ? AND codes = ?`,
      updated, 1, snapshot
    );
    const second = await prisma.$executeRawUnsafe(
      `UPDATE \`${TABLE}\` SET codes = ? WHERE id = ? AND codes = ?`,
      updated, 1, snapshot
    );

    expect(first).toBe(1);
    expect(second).toBe(0);
  });

  test('consumed code no longer matches the snapshot (previously-used code fails)', async () => {
    const original = JSON.stringify(['h1', 'h2', 'h3']);
    const afterUse = JSON.stringify(['h2', 'h3']);

    await prisma.$executeRawUnsafe(
      `INSERT INTO \`${TABLE}\` (id, codes) VALUES (1, ?)`,
      afterUse
    );

    // A replay presenting the ORIGINAL snapshot: the row no longer holds it
    // $executeRawUnsafe required: table name cannot be a tagged-template parameter
    const rows = await prisma.$executeRawUnsafe(
      `UPDATE \`${TABLE}\` SET codes = ? WHERE id = ? AND codes = ?`,
      original, 1, original
    );
    expect(rows).toBe(0);

    const [row] = await prisma.$queryRawUnsafe(
      `SELECT codes FROM \`${TABLE}\` WHERE id = ?`, 1
    );
    // Remaining codes preserved
    const stored = JSON.parse(typeof row.codes === 'string' ? row.codes : row.codes.toString());
    expect(stored).toHaveLength(2);
    expect(stored).toContain('h2');
    expect(stored).toContain('h3');
  });
});
