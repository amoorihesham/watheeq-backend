import { describe, expect, it } from 'vitest';
import { localEnv } from '../../../test/support/deps.ts';
import { loadConfig, loadMigrationConfig } from './config.ts';

/** Each test changes only what it is about. */
const valid = localEnv;

function problemsOf(env: Record<string, string | undefined>): string[] {
  try {
    loadConfig(env);
  } catch (error) {
    return (error as Error).message.split('\n- ').slice(1);
  }
  throw new Error('expected loadConfig to refuse');
}

describe('loadConfig', () => {
  it('returns every value as written, with the port as a number', () => {
    expect(loadConfig(valid)).toEqual({
      ...valid,
      API_HOST: 'localhost',
      OPERATOR_API_HOST: 'ops.localhost',
      OPERATOR_SECRET_KEY: Buffer.from(valid.OPERATOR_SECRET_KEY, 'base64'),
      PORT: 3000,
      SMTP_PORT: 51025,
      S3_EXPORT_TIMEOUT_MS: 60_000,
      BACKUP_RETENTION_DAYS: 25,
      WATHEEQ_NOW: null,
      SWEEP_ENABLED: true,
      SWEEP_INTERVAL_MS: 60_000,
      PASSWORD_LOG2_N: 17,
      devShortcutsAllowed: false,
    });
  });

  it('defaults HOST and PORT, and treats an empty value as missing', () => {
    const config = loadConfig({ ...valid, HOST: undefined, PORT: '' });

    expect(config).toMatchObject({ HOST: '127.0.0.1', PORT: 3000 });
  });

  it('reads the two API host names, lowercased, and refuses a port, a scheme, or one name for both', () => {
    expect(
      loadConfig({ ...valid, API_HOST: 'API.Watheeq.sa', OPERATOR_API_HOST: 'ops.watheeq.sa' }),
    ).toMatchObject({
      API_HOST: 'api.watheeq.sa',
      OPERATOR_API_HOST: 'ops.watheeq.sa',
    });
    expect(problemsOf({ ...valid, API_HOST: 'localhost:3000' })).toEqual([
      'API_HOST must be a host name without a port or scheme, got "localhost:3000"',
    ]);
    expect(problemsOf({ ...valid, OPERATOR_API_HOST: 'https://ops.localhost' })).toEqual([
      'OPERATOR_API_HOST must be a host name without a port or scheme, got "https://ops.localhost"',
    ]);
    expect(problemsOf({ ...valid, OPERATOR_API_HOST: 'localhost' })).toEqual([
      'API_HOST and OPERATOR_API_HOST must differ, or one host answers both APIs',
    ]);
  });

  it('refuses a host name with an empty label', () => {
    for (const bad of ['a..b', '.localhost', 'localhost.']) {
      expect(problemsOf({ ...valid, API_HOST: bad }), bad).toEqual([
        `API_HOST must be a host name without a port or scheme, got "${bad}"`,
      ]);
    }
  });

  it('refuses one web origin for both hosts, however the URL is written', () => {
    expect(problemsOf({ ...valid, OPERATOR_APP_BASE_URL: `${valid.APP_BASE_URL}/ops/` })).toEqual([
      'OPERATOR_APP_BASE_URL and APP_BASE_URL must be different origins',
    ]);
  });

  it('requires OPERATOR_APP_BASE_URL to be an http(s) URL', () => {
    expect(problemsOf({ ...valid, OPERATOR_APP_BASE_URL: undefined })).toEqual([
      'OPERATOR_APP_BASE_URL is required',
    ]);
    expect(problemsOf({ ...valid, OPERATOR_APP_BASE_URL: 'ftp://ops.localhost' })).toEqual([
      'OPERATOR_APP_BASE_URL must start with http: or https:, got "ftp:"',
    ]);
  });

  it('requires OPERATOR_SECRET_KEY to be exactly 32 bytes of base64, and never echoes it', () => {
    const short = Buffer.alloc(16, 1).toString('base64');
    const long = Buffer.alloc(33, 1).toString('base64');
    expect(problemsOf({ ...valid, OPERATOR_SECRET_KEY: undefined })).toEqual([
      'OPERATOR_SECRET_KEY is required',
    ]);
    for (const value of [short, long, 'not base64!', '']) {
      const problems = problemsOf({ ...valid, OPERATOR_SECRET_KEY: value });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(
        /^OPERATOR_SECRET_KEY (is required|must be 32 bytes encoded as base64)$/,
      );
      expect(problems.join()).not.toContain(value || 'x');
    }
    expect(
      loadConfig({ ...valid, OPERATOR_SECRET_KEY: Buffer.alloc(32, 7).toString('base64') })
        .OPERATOR_SECRET_KEY,
    ).toEqual(Buffer.alloc(32, 7));
  });

  it('runs the sweep unless SWEEP_ENABLED says false, and refuses any other word', () => {
    expect(loadConfig({ ...valid, SWEEP_ENABLED: 'false' }).SWEEP_ENABLED).toBe(false);
    expect(loadConfig({ ...valid, SWEEP_ENABLED: 'true' }).SWEEP_ENABLED).toBe(true);
    expect(problemsOf({ ...valid, SWEEP_ENABLED: 'no' })).toEqual([
      'SWEEP_ENABLED must be true or false, got "no"',
    ]);
  });

  it('reports two missing and one malformed variable together in one error', () => {
    const problems = problemsOf({
      ...valid,
      S3_BUCKET: undefined,
      S3_ACCESS_KEY_ID: '',
      PORT: 'abc',
    });

    expect(problems).toEqual([
      'PORT must be a whole number from 1 to 65535, got "abc"',
      'S3_BUCKET is required',
      'S3_ACCESS_KEY_ID is required',
    ]);
  });

  it('starts each call with no problems from an earlier call', () => {
    problemsOf({ ...valid, S3_BUCKET: undefined });

    expect(() => loadConfig(valid)).not.toThrow();
  });

  it.each(['0', '65536', '3000.5', '-1', ' 3000'])('refuses PORT "%s"', (port) => {
    expect(problemsOf({ ...valid, PORT: port })).toEqual([
      `PORT must be a whole number from 1 to 65535, got "${port}"`,
    ]);
  });

  it('refuses a value that is not a URL without stopping the other checks', () => {
    const problems = problemsOf({ ...valid, DATABASE_URL: 'not a url', S3_REGION: undefined });

    expect(problems).toEqual(['DATABASE_URL must be a URL', 'S3_REGION is required']);
  });

  it('refuses a URL with the wrong protocol for its use', () => {
    expect(problemsOf({ ...valid, S3_ENDPOINT: 'ftp://127.0.0.1:58333' })).toEqual([
      'S3_ENDPOINT must start with http: or https:, got "ftp:"',
    ]);
    expect(problemsOf({ ...valid, DATABASE_URL: 'http://127.0.0.1:55432/watheeq' })).toEqual([
      'DATABASE_URL must start with postgres: or postgresql:, got "http:"',
    ]);
  });

  it('never puts a secret value in the error, even from a URL that does not parse', () => {
    // A space in the host makes the URL unparseable while it still carries the password.
    const broken = 'postgres://watheeq:s3cret-password@db host/watheeq';
    const message = problemsOf({ ...valid, DATABASE_URL: broken, S3_REGION: undefined }).join();

    expect(message).toContain('DATABASE_URL must be a URL');
    expect(message).not.toContain('s3cret-password');
    expect(message).not.toContain(valid.S3_SECRET_ACCESS_KEY);
  });
});

describe('devShortcutsAllowed', () => {
  it.each(['development', 'test'])('is true when NODE_ENV is %s', (nodeEnv) => {
    expect(loadConfig({ ...valid, NODE_ENV: nodeEnv }).devShortcutsAllowed).toBe(true);
  });

  it.each(['production', 'prod', 'dev', 'Development', '', undefined])(
    'is false when NODE_ENV is %s, so an unknown or forgotten value fails closed',
    (nodeEnv) => {
      expect(loadConfig({ ...valid, NODE_ENV: nodeEnv }).devShortcutsAllowed).toBe(false);
    },
  );
});

describe('the WATHEEQ_NOW clock pin', () => {
  it('pins time outside production', () => {
    const config = loadConfig({
      ...valid,
      NODE_ENV: 'development',
      WATHEEQ_NOW: '2026-11-08T10:00:00+03:00',
    });

    expect(config.WATHEEQ_NOW?.toISOString()).toBe('2026-11-08T07:00:00.000Z');
  });

  it.each(['production', 'prod', undefined])('refuses to start when NODE_ENV is %s', (nodeEnv) => {
    expect(
      problemsOf({ ...valid, NODE_ENV: nodeEnv, WATHEEQ_NOW: '2026-11-08T07:00:00Z' }),
    ).toEqual(['WATHEEQ_NOW must not be set unless NODE_ENV is development or test']);
  });

  it.each(['tomorrow', '2026-11-08', '2026-11-08T10:00:00', '2026-13-08T10:00:00Z'])(
    'refuses %s, which is not an ISO instant with an offset',
    (pin) => {
      expect(problemsOf({ ...valid, NODE_ENV: 'development', WATHEEQ_NOW: pin })).toEqual([
        `WATHEEQ_NOW must be an ISO 8601 instant with an offset, got "${pin}"`,
      ]);
    },
  );
});

describe('S3_EXPORT_TIMEOUT_MS', () => {
  it('defaults to 60 seconds and takes a value from 1 second to 10 minutes', () => {
    expect(loadConfig(valid).S3_EXPORT_TIMEOUT_MS).toBe(60_000);
    expect(loadConfig({ ...valid, S3_EXPORT_TIMEOUT_MS: '' }).S3_EXPORT_TIMEOUT_MS).toBe(60_000);
    expect(loadConfig({ ...valid, S3_EXPORT_TIMEOUT_MS: '1000' }).S3_EXPORT_TIMEOUT_MS).toBe(1000);
    expect(loadConfig({ ...valid, S3_EXPORT_TIMEOUT_MS: '600000' }).S3_EXPORT_TIMEOUT_MS).toBe(
      600_000,
    );
  });

  it.each(['999', '600001', '0', '-5', '1.5', 'a minute', '60s'])('refuses %s', (value) => {
    expect(problemsOf({ ...valid, S3_EXPORT_TIMEOUT_MS: value })).toEqual([
      `S3_EXPORT_TIMEOUT_MS must be a whole number of milliseconds from 1000 to 600000, got "${value}"`,
    ]);
  });

  it('is allowed in production, unlike the dev-only overrides', () => {
    expect(
      loadConfig({ ...valid, NODE_ENV: 'production', S3_EXPORT_TIMEOUT_MS: '120000' })
        .S3_EXPORT_TIMEOUT_MS,
    ).toBe(120_000);
  });
});

describe('BACKUP_RETENTION_DAYS', () => {
  it('defaults to 25 and takes a whole number of days from 1 to 25', () => {
    expect(loadConfig(valid).BACKUP_RETENTION_DAYS).toBe(25);
    expect(loadConfig({ ...valid, BACKUP_RETENTION_DAYS: '' }).BACKUP_RETENTION_DAYS).toBe(25);
    expect(loadConfig({ ...valid, BACKUP_RETENTION_DAYS: '1' }).BACKUP_RETENTION_DAYS).toBe(1);
    expect(loadConfig({ ...valid, BACKUP_RETENTION_DAYS: '25' }).BACKUP_RETENTION_DAYS).toBe(25);
  });

  it.each(['26', '0', '-5', '1.5', '100', 'a month', '25d'])('refuses %s', (value) => {
    expect(problemsOf({ ...valid, BACKUP_RETENTION_DAYS: value })).toEqual([
      `BACKUP_RETENTION_DAYS must be a whole number of days from 1 to 25, got "${value}"`,
    ]);
  });

  it('is allowed in production, since the certificate states it', () => {
    expect(
      loadConfig({ ...valid, NODE_ENV: 'production', BACKUP_RETENTION_DAYS: '14' })
        .BACKUP_RETENTION_DAYS,
    ).toBe(14);
  });
});

describe('the SWEEP_INTERVAL_MS dev override', () => {
  it('sets the pass interval outside production', () => {
    const config = loadConfig({ ...valid, NODE_ENV: 'test', SWEEP_INTERVAL_MS: '1000' });

    expect(config.SWEEP_INTERVAL_MS).toBe(1000);
  });

  it('is 60 seconds when unset or empty', () => {
    expect(loadConfig({ ...valid, NODE_ENV: 'test' }).SWEEP_INTERVAL_MS).toBe(60_000);
    expect(loadConfig({ ...valid, SWEEP_INTERVAL_MS: '' }).SWEEP_INTERVAL_MS).toBe(60_000);
  });

  it.each(['production', 'prod', undefined])('refuses to start when NODE_ENV is %s', (nodeEnv) => {
    expect(problemsOf({ ...valid, NODE_ENV: nodeEnv, SWEEP_INTERVAL_MS: '1000' })).toEqual([
      'SWEEP_INTERVAL_MS must not be set unless NODE_ENV is development or test',
    ]);
  });

  it.each(['0', '-5', '1.5', '1s', 'abc'])('refuses %s', (value) => {
    expect(problemsOf({ ...valid, NODE_ENV: 'test', SWEEP_INTERVAL_MS: value })).toEqual([
      `SWEEP_INTERVAL_MS must be a whole number of milliseconds above 0, got "${value}"`,
    ]);
  });
});

describe('the PASSWORD_LOG2_N dev override', () => {
  it('lowers the scrypt cost outside production, so tests pay about a millisecond per hash', () => {
    const config = loadConfig({ ...valid, NODE_ENV: 'test', PASSWORD_LOG2_N: '10' });

    expect(config.PASSWORD_LOG2_N).toBe(10);
  });

  it('is the production cost, 17, when unset or empty', () => {
    expect(loadConfig({ ...valid, NODE_ENV: 'test' }).PASSWORD_LOG2_N).toBe(17);
    expect(loadConfig({ ...valid, PASSWORD_LOG2_N: '' }).PASSWORD_LOG2_N).toBe(17);
  });

  it.each(['production', 'prod', undefined])('refuses to start when NODE_ENV is %s', (nodeEnv) => {
    expect(problemsOf({ ...valid, NODE_ENV: nodeEnv, PASSWORD_LOG2_N: '10' })).toEqual([
      'PASSWORD_LOG2_N must not be set unless NODE_ENV is development or test',
    ]);
  });

  it.each(['9', '18', '10.5', 'abc'])('refuses %s', (value) => {
    expect(problemsOf({ ...valid, NODE_ENV: 'test', PASSWORD_LOG2_N: value })).toEqual([
      `PASSWORD_LOG2_N must be a whole number from 10 to 17, got "${value}"`,
    ]);
  });
});

describe('loadMigrationConfig', () => {
  it('reads the owner URL, which loadConfig never returns', () => {
    const env = { ...valid, MIGRATION_DATABASE_URL: 'postgres://owner:pw@127.0.0.1:55432/watheeq' };

    expect(loadMigrationConfig(env)).toEqual({
      MIGRATION_DATABASE_URL: env.MIGRATION_DATABASE_URL,
    });
    expect(loadConfig(env)).not.toHaveProperty('MIGRATION_DATABASE_URL');
  });

  it('refuses a missing or broken URL without echoing it', () => {
    expect(() => loadMigrationConfig({})).toThrow('MIGRATION_DATABASE_URL is required');
    expect(() => loadMigrationConfig({ MIGRATION_DATABASE_URL: 'http://x' })).toThrow(
      'must start with postgres: or postgresql:',
    );
  });
});
