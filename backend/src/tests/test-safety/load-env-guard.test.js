'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');

const { loadAppEnv, GUARDED_TEST_MODES } = require('../../utils/loadEnv');

describe('load-env-guard (S3-03)', () => {
  test('skip-branch returns frozen sentinel for integration and unit mode', () => {
    const fixtureFile = path.join(os.tmpdir(), 'load-env-guard-t1-' + Date.now() + '.env');
    fs.writeFileSync(fixtureFile, 'SMTP_HOST=fixture.smtp.example\nSMTP_USER=fixture_user\nSMTP_PASS=fixture_pass\nLIVEKIT_API_KEY=fixture_livekit\nSTRIPE_SECRET_KEY=fixture_stripe\nINFISICAL_CLIENT_ID=fixture_infisical\n', 'utf8');
    const savedMode = process.env.HALQA_TEST_MODE;
    const fixtureVars = ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'LIVEKIT_API_KEY', 'STRIPE_SECRET_KEY', 'INFISICAL_CLIENT_ID'];
    try {
      fixtureVars.forEach(function(v) { delete process.env[v]; });
      process.env.HALQA_TEST_MODE = 'integration';
      const result = loadAppEnv({ path: fixtureFile });
      expect(result).toEqual({ skipped: true, mode: 'integration' });
      fixtureVars.forEach(function(v) { expect(process.env[v]).toBeUndefined(); });
      process.env.HALQA_TEST_MODE = 'unit';
      const result2 = loadAppEnv({ path: fixtureFile });
      expect(result2).toEqual({ skipped: true, mode: 'unit' });
      fixtureVars.forEach(function(v) { expect(process.env[v]).toBeUndefined(); });
    } finally {
      if (savedMode === undefined) { delete process.env.HALQA_TEST_MODE; } else { process.env.HALQA_TEST_MODE = savedMode; }
      fixtureVars.forEach(function(v) { delete process.env[v]; });
      try { fs.unlinkSync(fixtureFile); } catch (_) {}
    }
  });

  test('dev-mode parity: loads .env fixture when HALQA_TEST_MODE is absent', () => {
    const fixtureFile = path.join(os.tmpdir(), 'load-env-guard-t2-' + Date.now() + '.env');
    fs.writeFileSync(fixtureFile, 'HALQA_TEST_ENV_GUARD_MARKER=loaded-by-fixture\n', 'utf8');
    const saved = process.env.HALQA_TEST_MODE;
    try {
      delete process.env.HALQA_TEST_MODE;
      // Must use delete operator, not assignment to undefined — process.env coerces
      // values to strings, so = undefined would set it to the string "undefined",
      // which is not in GUARDED_TEST_MODES but is also not an absent key; the test
      // would still pass but would be testing an unlisted mode, not an absent key.
      delete process.env.HALQA_TEST_ENV_GUARD_MARKER;
      const result = loadAppEnv({ path: fixtureFile });
      expect(process.env.HALQA_TEST_ENV_GUARD_MARKER).toBe('loaded-by-fixture');
      expect(result).toHaveProperty('parsed');
      expect(result.parsed).toMatchObject({ HALQA_TEST_ENV_GUARD_MARKER: 'loaded-by-fixture' });
    } finally {
      if (saved === undefined) { delete process.env.HALQA_TEST_MODE; } else { process.env.HALQA_TEST_MODE = saved; }
      delete process.env.HALQA_TEST_ENV_GUARD_MARKER;
      try { fs.unlinkSync(fixtureFile); } catch (_) {}
    }
  });

  test('pre-set env vars survive dotenv non-override semantics', () => {
    const fixtureFile = path.join(os.tmpdir(), 'load-env-guard-t3-' + Date.now() + '.env');
    fs.writeFileSync(fixtureFile, 'HALQA_TEST_ENV_GUARD_MARKER=fixture-value\nDATABASE_URL=mysql://fixture:pw@127.0.0.1:3306/fixture_db\n', 'utf8');
    const savedMode = process.env.HALQA_TEST_MODE;
    const savedMarker = process.env.HALQA_TEST_ENV_GUARD_MARKER;
    const savedDb = process.env.DATABASE_URL;
    try {
      process.env.HALQA_TEST_ENV_GUARD_MARKER = 'launcher-value';
      process.env.DATABASE_URL = 'mysql://launcher:pw@127.0.0.1:3306/launcher_db';
      delete process.env.HALQA_TEST_MODE;
      loadAppEnv({ path: fixtureFile });
      expect(process.env.HALQA_TEST_ENV_GUARD_MARKER).toBe('launcher-value');
      expect(process.env.DATABASE_URL).toBe('mysql://launcher:pw@127.0.0.1:3306/launcher_db');
      process.env.HALQA_TEST_MODE = 'integration';
      loadAppEnv({ path: fixtureFile });
      expect(process.env.HALQA_TEST_ENV_GUARD_MARKER).toBe('launcher-value');
      expect(process.env.DATABASE_URL).toBe('mysql://launcher:pw@127.0.0.1:3306/launcher_db');
    } finally {
      if (savedMode === undefined) { delete process.env.HALQA_TEST_MODE; } else { process.env.HALQA_TEST_MODE = savedMode; }
      if (savedMarker === undefined) { delete process.env.HALQA_TEST_ENV_GUARD_MARKER; } else { process.env.HALQA_TEST_ENV_GUARD_MARKER = savedMarker; }
      if (savedDb === undefined) { delete process.env.DATABASE_URL; } else { process.env.DATABASE_URL = savedDb; }
      try { fs.unlinkSync(fixtureFile); } catch (_) {}
    }
  });

  test('per-call evaluation: guard fires or not based on current HALQA_TEST_MODE per call', () => {
    // Fixture A: loading branch — defines DATABASE_URL only. No SMTP_HOST.
    const fixtureFileA = path.join(os.tmpdir(), 'load-env-guard-t4a-' + Date.now() + '.env');
    fs.writeFileSync(fixtureFileA, 'DATABASE_URL=mysql://test-only@127.0.0.1:3306/test_load_env\n', 'utf8');
    // Fixture B: skip branch — defines SMTP_HOST only. No DATABASE_URL.
    const fixtureFileB = path.join(os.tmpdir(), 'load-env-guard-t4b-' + Date.now() + '.env');
    fs.writeFileSync(fixtureFileB, 'SMTP_HOST=fixture.smtp.example\n', 'utf8');
    const savedMode = process.env.HALQA_TEST_MODE;
    const savedDb = process.env.DATABASE_URL;
    try {
      // Part A: module isolation
      process.env.HALQA_TEST_MODE = 'integration';
      jest.resetModules();
      jest.isolateModules(function() {
        const freshLoader = require('../../utils/loadEnv');
        const r = freshLoader.loadAppEnv({ path: fixtureFileA });
        expect(r).toEqual({ skipped: true, mode: 'integration' });
        expect(process.env.DATABASE_URL).not.toBe('mysql://test-only@127.0.0.1:3306/test_load_env');
      });
      process.env.HALQA_TEST_MODE = 'unit';
      jest.isolateModules(function() {
        const freshLoader = require('../../utils/loadEnv');
        const r = freshLoader.loadAppEnv({ path: fixtureFileA });
        expect(r).toEqual({ skipped: true, mode: 'unit' });
      });
      // Part B: per-call evaluation proof with two separate fixtures (B-1 fix)
      delete process.env.HALQA_TEST_MODE;
      delete process.env.DATABASE_URL;
      loadAppEnv({ path: fixtureFileA });
      expect(process.env.DATABASE_URL).toBe('mysql://test-only@127.0.0.1:3306/test_load_env');
      expect(process.env.SMTP_HOST).toBeUndefined();
      // Belt-and-suspenders cleanup even though Fixture A never sets SMTP_HOST
      delete process.env.SMTP_HOST;
      process.env.HALQA_TEST_MODE = 'integration';
      loadAppEnv({ path: fixtureFileB });
      expect(process.env.SMTP_HOST).toBeUndefined();
    } finally {
      if (savedMode === undefined) { delete process.env.HALQA_TEST_MODE; } else { process.env.HALQA_TEST_MODE = savedMode; }
      if (savedDb === undefined) { delete process.env.DATABASE_URL; } else { process.env.DATABASE_URL = savedDb; }
      delete process.env.SMTP_HOST;
      try { fs.unlinkSync(fixtureFileA); } catch (_) {}
      try { fs.unlinkSync(fixtureFileB); } catch (_) {}
    }
  });

  test('source-scan: exactly one dotenv require site in backend/src and app.js wiring is correct', () => {
    // Part A: double-call idempotence
    const fixtureFile = path.join(os.tmpdir(), 'load-env-guard-t5-' + Date.now() + '.env');
    fs.writeFileSync(fixtureFile, 'SMTP_HOST=fixture.smtp.example\nSMTP_USER=fixture_user\nSMTP_PASS=fixture_pass\nLIVEKIT_API_KEY=fixture_livekit\nLIVEKIT_API_SECRET=fixture_livekit_secret\nSTRIPE_SECRET_KEY=fixture_stripe\nSTRIPE_WEBHOOK_SECRET=fixture_stripe_wh\nGOOGLE_CLIENT_ID=fixture_google\nMYSQL_PWD=fixture_mysql\nADMIN_IP_ALLOWLIST=127.0.0.1\nINFISICAL_CLIENT_ID=fixture_infisical\n', 'utf8');
    const savedMode = process.env.HALQA_TEST_MODE;
    const forbiddenVars = ['SMTP_HOST','SMTP_USER','SMTP_PASS','LIVEKIT_API_KEY','LIVEKIT_API_SECRET','STRIPE_SECRET_KEY','STRIPE_WEBHOOK_SECRET','GOOGLE_CLIENT_ID','MYSQL_PWD','ADMIN_IP_ALLOWLIST','INFISICAL_CLIENT_ID'];
    try {
      process.env.HALQA_TEST_MODE = 'integration';
      forbiddenVars.forEach(function(v) { delete process.env[v]; });
      const r1 = loadAppEnv({ path: fixtureFile });
      const r2 = loadAppEnv({ path: fixtureFile });
      expect(r1).toEqual({ skipped: true, mode: 'integration' });
      expect(r2).toEqual({ skipped: true, mode: 'integration' });
      forbiddenVars.forEach(function(v) { expect(process.env[v]).toBeUndefined(); });
    } finally {
      if (savedMode === undefined) { delete process.env.HALQA_TEST_MODE; } else { process.env.HALQA_TEST_MODE = savedMode; }
      forbiddenVars.forEach(function(v) { delete process.env[v]; });
      try { fs.unlinkSync(fixtureFile); } catch (_) {}
    }
    // Part B: source-scan assertions (B-3 fix)
    // Path resolution: __dirname is backend/src/tests/test-safety
    // '../../../src' goes: test-safety -> tests -> src -> backend, then appends src -> backend/src
    const backendSrcDir = path.resolve(__dirname, '../../../src');
    const appJsSrc = fs.readFileSync(path.join(backendSrcDir, 'app.js'), 'utf8');
    expect(appJsSrc).toMatch(/require\(['"]\.\/utils\/loadEnv['"]\)/);
    expect(appJsSrc).toMatch(/loadAppEnv\(\)/);
    expect(appJsSrc).not.toMatch(/require\(['"]dotenv['"]\)/);
    function walkJs(dir) {
      var results = [];
      var entries = fs.readdirSync(dir);
      for (var i = 0; i < entries.length; i++) {
        var full = path.join(dir, entries[i]);
        if (fs.statSync(full).isDirectory()) {
          results = results.concat(walkJs(full));
        } else if (entries[i].endsWith('.js')) {
          results.push(full);
        }
      }
      return results;
    }
    var prismaExclude = path.join('src', 'prisma') + path.sep;
    var thisFile = path.normalize(__filename);
    var dotenvFiles = walkJs(backendSrcDir)
      .filter(function(f) {
        var normalized = path.normalize(f);
        if (normalized === thisFile) return false;
        if (normalized.includes(prismaExclude)) return false;
        return true;
      })
      .filter(function(f) {
        var src = fs.readFileSync(f, 'utf8');
        return /require\(['"]dotenv['"]\)/.test(src);
      });
    expect(dotenvFiles).toHaveLength(1);
    expect(path.normalize(dotenvFiles[0])).toBe(
      path.normalize(path.join(backendSrcDir, 'utils', 'loadEnv.js'))
    );
  });
});
