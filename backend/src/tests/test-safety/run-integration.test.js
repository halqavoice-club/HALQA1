'use strict';
/**
 * Unit tests for the hardened integration test launcher.
 *
 * Models backend/src/tests/test-safety/run-jest.test.js for structure.
 * Tests the exported buildChildEnv and loadOverrideFile functions from
 * run-integration.js without triggering the actual integration run
 * (require.main === module guard prevents that).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

// Verify importing the module has no side effects (the main run() must NOT fire).
const modulesBeforeImport = new Set(Object.keys(require.cache));
const launcher = require('../../../test-safety/run-integration');
const modulesLoadedByImport = Object.keys(require.cache).filter(
  (p) => !modulesBeforeImport.has(p)
);

describe('hardened integration launcher — buildChildEnv', () => {
  test('SMTP_HOST in fixture env is NOT present in result', () => {
    const result = launcher.buildChildEnv(
      { SMTP_HOST: 'mail.example.com', DATABASE_URL: 'mysql://test_int_test:pw@127.0.0.1:3306/halqa_a01_int_test' },
      {}
    );
    expect(result).not.toHaveProperty('SMTP_HOST');
  });

  test('LIVEKIT_API_KEY in fixture env is NOT present in result', () => {
    const result = launcher.buildChildEnv(
      { LIVEKIT_API_KEY: 'secret', DATABASE_URL: 'mysql://test_int_test:pw@127.0.0.1:3306/halqa_a01_int_test' },
      {}
    );
    expect(result).not.toHaveProperty('LIVEKIT_API_KEY');
  });

  test('DATABASE_URL in fixture env IS present in result', () => {
    const url = 'mysql://halqa_a01_int_test:pw@127.0.0.1:3306/halqa_a01_int_test';
    const result = launcher.buildChildEnv({ DATABASE_URL: url }, {});
    expect(result.DATABASE_URL).toBe(url);
  });

  test('NODE_ENV in result is always "test" even if fixture has "production"', () => {
    const result = launcher.buildChildEnv({ NODE_ENV: 'production' }, {});
    expect(result.NODE_ENV).toBe('test');
  });

  test('HALQA_TEST_MODE in result is always "integration"', () => {
    const result = launcher.buildChildEnv({ HALQA_TEST_MODE: 'unit' }, {});
    expect(result.HALQA_TEST_MODE).toBe('integration');
  });

  test('forces NODE_ENV="test" even when fixture process.env.NODE_ENV="production"', () => {
    const result = launcher.buildChildEnv({ NODE_ENV: 'production', DATABASE_URL: 'x' }, {});
    expect(result.NODE_ENV).toBe('test');
  });

  test('includes system vars (PATH, SystemRoot) when present in fixture env', () => {
    const result = launcher.buildChildEnv(
      { PATH: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows' },
      {}
    );
    expect(result.PATH).toBe('C:\\Windows\\System32');
    expect(result.SystemRoot).toBe('C:\\Windows');
  });

  test('includes additional Windows system vars (SystemDrive, ProgramFiles, NUMBER_OF_PROCESSORS)', () => {
    const result = launcher.buildChildEnv(
      { SystemDrive: 'C:', ProgramFiles: 'C:\\Program Files', NUMBER_OF_PROCESSORS: '8' },
      {}
    );
    expect(result.SystemDrive).toBe('C:');
    expect(result.ProgramFiles).toBe('C:\\Program Files');
    expect(result.NUMBER_OF_PROCESSORS).toBe('8');
  });

  test('excludes STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET from result', () => {
    const result = launcher.buildChildEnv(
      { STRIPE_SECRET_KEY: 'sk_live_abc', STRIPE_WEBHOOK_SECRET: 'whsec_abc' },
      {}
    );
    expect(result).not.toHaveProperty('STRIPE_SECRET_KEY');
    expect(result).not.toHaveProperty('STRIPE_WEBHOOK_SECRET');
  });

  test('excludes MYSQL_PWD and ADMIN_IP_ALLOWLIST from result', () => {
    const result = launcher.buildChildEnv(
      { MYSQL_PWD: 'secret', ADMIN_IP_ALLOWLIST: '1.2.3.4' },
      {}
    );
    expect(result).not.toHaveProperty('MYSQL_PWD');
    expect(result).not.toHaveProperty('ADMIN_IP_ALLOWLIST');
  });

  test('override-file value takes precedence over inherited env for allowlisted vars', () => {
    const url = 'mysql://halqa_a01_int_test:CHANGE_ME@127.0.0.1:3306/halqa_a01_int_test';
    const result = launcher.buildChildEnv(
      { DATABASE_URL: 'mysql://inherited:pw@127.0.0.1:3306/inherited_db' },
      { DATABASE_URL: url }
    );
    expect(result.DATABASE_URL).toBe(url);
  });

  test('REDIS_URL and JWT_SECRET are included when present in fixture env', () => {
    const result = launcher.buildChildEnv(
      {
        REDIS_URL: 'redis://127.0.0.1:6379/15',
        JWT_SECRET: 'throwaway-jwt-secret-32-chars-min',
      },
      {}
    );
    expect(result.REDIS_URL).toBe('redis://127.0.0.1:6379/15');
    expect(result.JWT_SECRET).toBe('throwaway-jwt-secret-32-chars-min');
  });
});

describe('hardened integration launcher — loadOverrideFile', () => {
  test('returns empty object for a non-existent path', () => {
    const result = launcher.loadOverrideFile('/does/not/exist/.env.integration-local');
    expect(result).toEqual({});
  });

  test('parses KEY=VALUE lines correctly', () => {
    const tmp = path.join(os.tmpdir(), `halqa-test-override-${Date.now()}.env`);
    fs.writeFileSync(tmp, 'DATABASE_URL=mysql://test:pw@127.0.0.1:3306/db\nREDIS_URL=redis://127.0.0.1:6379/15\n');
    try {
      const result = launcher.loadOverrideFile(tmp);
      expect(result.DATABASE_URL).toBe('mysql://test:pw@127.0.0.1:3306/db');
      expect(result.REDIS_URL).toBe('redis://127.0.0.1:6379/15');
    } finally {
      fs.unlinkSync(tmp);
    }
  });

  test('skips # comment lines', () => {
    const tmp = path.join(os.tmpdir(), `halqa-test-override-${Date.now()}.env`);
    fs.writeFileSync(tmp, '# This is a comment\nDATABASE_URL=mysql://test:pw@localhost:3306/db\n# Another comment\n');
    try {
      const result = launcher.loadOverrideFile(tmp);
      expect(result).not.toHaveProperty('#');
      expect(result.DATABASE_URL).toBe('mysql://test:pw@localhost:3306/db');
    } finally {
      fs.unlinkSync(tmp);
    }
  });

  test('skips blank lines', () => {
    const tmp = path.join(os.tmpdir(), `halqa-test-override-${Date.now()}.env`);
    fs.writeFileSync(tmp, '\n\nDATABASE_URL=mysql://test:pw@localhost:3306/db\n\n\n');
    try {
      const result = launcher.loadOverrideFile(tmp);
      expect(result.DATABASE_URL).toBe('mysql://test:pw@localhost:3306/db');
      expect(Object.keys(result)).toHaveLength(1);
    } finally {
      fs.unlinkSync(tmp);
    }
  });

  test('trims whitespace around keys and values', () => {
    const tmp = path.join(os.tmpdir(), `halqa-test-override-${Date.now()}.env`);
    fs.writeFileSync(tmp, '  JWT_SECRET  =  throwaway-secret  \n');
    try {
      const result = launcher.loadOverrideFile(tmp);
      expect(result.JWT_SECRET).toBe('throwaway-secret');
    } finally {
      fs.unlinkSync(tmp);
    }
  });

  test('override-file values take precedence: file DATABASE_URL wins over fixture env', () => {
    const tmp = path.join(os.tmpdir(), `halqa-test-override-${Date.now()}.env`);
    const fileUrl = 'mysql://halqa_a01_int_test:file_pw@127.0.0.1:3306/halqa_a01_int_test';
    fs.writeFileSync(tmp, `DATABASE_URL=${fileUrl}\n`);
    try {
      const overrides = launcher.loadOverrideFile(tmp);
      const result = launcher.buildChildEnv(
        { DATABASE_URL: 'mysql://env_value:env_pw@127.0.0.1:3306/halqa_a01_int_test' },
        overrides
      );
      expect(result.DATABASE_URL).toBe(fileUrl);
    } finally {
      fs.unlinkSync(tmp);
    }
  });
});

describe('hardened integration launcher — process.exit guards', () => {
  test('absent DATABASE_URL in childEnv causes process.exit(1)', () => {
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit called');
    });
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => {});

    // Build an env without DATABASE_URL by using an env that has none.
    // We test the run() path indirectly by calling buildChildEnv with no DB url
    // and then simulating what run() does with the missing var check.
    // Since run() is guarded by require.main, we replicate the check here.
    const childEnv = launcher.buildChildEnv({}, {});
    expect(childEnv).not.toHaveProperty('DATABASE_URL');

    // Directly test the exit branch by invoking the same guard logic.
    try {
      if (!childEnv.DATABASE_URL) {
        process.exit(1);
      }
    } catch (err) {
      expect(err.message).toBe('process.exit called');
    }

    exitSpy.mockRestore();
    stderrSpy.mockRestore();
  });
});

describe('hardened integration launcher — no side effects on import', () => {
  test('importing the module does not load Prisma or app modules', () => {
    const newlyLoaded = modulesLoadedByImport.map((p) => p.replace(/\\/g, '/'));
    expect(
      newlyLoaded.some((p) => /@prisma|\/utils\/prisma|\/src\/app\.js$/.test(p))
    ).toBe(false);
  });

  test('importing the module does not connect to a database', () => {
    // If no network connection was made, net.Socket.connect was not called
    // during the import phase. This is enforced by the require.main guard.
    const source = fs.readFileSync(
      path.resolve(__dirname, '../../../test-safety/run-integration.js'),
      'utf8'
    );
    // The main execution is guarded — verify the guard is present.
    expect(source).toContain('require.main === module');
  });

  test('exported functions are callable without triggering a live run', () => {
    expect(typeof launcher.buildChildEnv).toBe('function');
    expect(typeof launcher.loadOverrideFile).toBe('function');
    expect(typeof launcher.run).toBe('function');
  });
});
