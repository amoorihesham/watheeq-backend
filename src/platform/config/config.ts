/** The scrypt cost of every production password hash, as log2 of N; why 17 is in `auth/password.ts`. */
export const PRODUCTION_PASSWORD_LOG2_N = 17;
/** The cheapest scrypt cost a dev or test run may ask for: 2^10, about 1 ms a hash. */
const MIN_TEST_PASSWORD_LOG2_N = 10;

// An ISO 8601 instant with an explicit offset, so the pin never depends on the machine's time zone.
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

/** Every setting the server reads from its environment, checked once at startup. */
export type Config = {
  HOST: string;
  PORT: number;
  DATABASE_URL: string;
  S3_ENDPOINT: string;
  S3_REGION: string;
  S3_BUCKET: string;
  S3_ACCESS_KEY_ID: string;
  S3_SECRET_ACCESS_KEY: string;
  /**
   * Milliseconds allowed to read one stored file into the tenant export (default 60000, from 1000
   * to 600000). The client's 5 second limit is for an idle connection; a file of up to 25 MiB
   * needs longer to arrive in full, and the read still ends when this passes.
   * The time also counts the upload of that file's parts, since the archive is written as the
   * file is read and a slow store slows the read (backpressure).
   */
  S3_EXPORT_TIMEOUT_MS: number;
  /**
   * How many days after a tenant's deletion the last backup holding it expires, from 1 to 25
   * (default 25; FR-8.12c, decision D11). The deletion certificate states the deletion date plus
   * this many days, so the infrastructure's backup schedule must keep nothing longer.
   */
  BACKUP_RETENTION_DAYS: number;
  SMTP_HOST: string;
  SMTP_PORT: number;
  /** The sender address on every email, such as `Watheeq <no-reply@watheeq.example>`. */
  MAIL_FROM: string;
  /** The frontend's origin; every link in an email is built on it. */
  APP_BASE_URL: string;
  /** The host name (no port) the tenant API answers on; any other host gets 404 (ADR 0014). */
  API_HOST: string;
  /** The host name (no port) the operator API answers on; differs from `API_HOST`. */
  OPERATOR_API_HOST: string;
  /** The operator web app's origin: its CORS origin, its only accepted Origin, and the base of operator email links. */
  OPERATOR_APP_BASE_URL: string;
  /** The key that seals operator authenticator secrets (AES-256-GCM): 32 bytes, from base64. */
  OPERATOR_SECRET_KEY: Buffer;
  /** The dev-only clock pin, or null for the real clock; refused in production. */
  WATHEEQ_NOW: Date | null;
  /**
   * Whether this process runs the every-minute sweep (default true). Off lets a test or a one-off
   * run own the sweep's work itself; with several instances, any one running it is enough.
   */
  SWEEP_ENABLED: boolean;
  /**
   * Milliseconds between sweep passes (default 60000). Dev-only, like the clock pin: it exists so
   * the e2e test profile delivers emails within a second, and production has no reason to change it.
   */
  SWEEP_INTERVAL_MS: number;
  /**
   * The scrypt cost of new password hashes and of the dummy a login for a missing account checks
   * against, as log2 of N (default 17, the production cost). Dev-only, like the clock pin: tests set
   * 10, about 1 ms a hash instead of 230 ms, and production always hashes at 17. One setting for both
   * keeps the dummy at the cost of real hashes, so a missing email takes as long as a real one.
   */
  PASSWORD_LOG2_N: number;
  /**
   * True only when NODE_ENV is development or test: the one answer to "may a development-only
   * shortcut run here?" (the clock pin, the demo seed). It only ever forbids; it never changes
   * how the app behaves (codebase.md section 6).
   */
  devShortcutsAllowed: boolean;
};

type Env = Readonly<Record<string, string | undefined>>;

/**
 * An allow-list, so production, a typo such as `prod`, and a forgotten NODE_ENV all say no:
 * a shortcut that leaks into a real deployment must fail closed.
 */
function allowsDevShortcuts(nodeEnv: string | undefined): boolean {
  return nodeEnv === 'development' || nodeEnv === 'test';
}

/**
 * Reads one variable for the checks below. A missing or empty value is recorded as a problem
 * when there is no default; the checks then run on the value found.
 * Each call gets its own `problems` list, so one call never sees another's problems.
 */
function reader(env: Env, problems: string[]) {
  function read(name: string, fallback?: string): string | undefined {
    const value = env[name];
    if (value !== undefined && value !== '') return value;
    if (fallback === undefined) problems.push(`${name} is required`);
    return fallback;
  }

  return {
    text(name: string, fallback?: string): string {
      return read(name, fallback) ?? '';
    },

    port(name: string, fallback: number): number {
      const value = read(name, String(fallback)) ?? '';
      const port = Number(value);
      if (!/^\d+$/.test(value) || port < 1 || port > 65_535) {
        problems.push(`${name} must be a whole number from 1 to 65535, got "${value}"`);
      }
      return port;
    },

    /** `true` or `false`, so a typo such as `yes` is refused instead of silently meaning one of them. */
    flag(name: string, fallback: boolean): boolean {
      const value = read(name, String(fallback));
      if (value !== 'true' && value !== 'false') {
        problems.push(`${name} must be true or false, got "${value}"`);
      }
      return value === 'true' || (value !== 'false' && fallback);
    },

    /**
     * A dev-only override of a whole-number duration in milliseconds: unset means `fallback`,
     * anywhere real it is refused like the clock pin, so production always runs the default.
     */
    devMs(name: string, fallback: number, devShortcutsAllowed: boolean): number {
      const value = env[name];
      if (value === undefined || value === '') return fallback;
      if (!devShortcutsAllowed) {
        problems.push(`${name} must not be set unless NODE_ENV is development or test`);
        return fallback;
      }
      const ms = Number(value);
      if (!/^\d+$/.test(value) || ms < 1) {
        problems.push(`${name} must be a whole number of milliseconds above 0, got "${value}"`);
        return fallback;
      }
      return ms;
    },

    /**
     * A dev-only override of a whole number from `min` to `fallback`: unset means `fallback`,
     * anywhere real it is refused like the clock pin, so production always runs the default.
     */
    devLowered(name: string, min: number, fallback: number, devShortcutsAllowed: boolean): number {
      const value = env[name];
      if (value === undefined || value === '') return fallback;
      if (!devShortcutsAllowed) {
        problems.push(`${name} must not be set unless NODE_ENV is development or test`);
        return fallback;
      }
      const number = Number(value);
      if (!/^\d+$/.test(value) || number < min || number > fallback) {
        problems.push(`${name} must be a whole number from ${min} to ${fallback}, got "${value}"`);
        return fallback;
      }
      return number;
    },

    /** A whole number of milliseconds from `min` to `max`, in every environment. */
    boundedMs(name: string, fallback: number, min: number, max: number): number {
      const value = read(name, String(fallback)) ?? '';
      const ms = Number(value);
      if (!/^\d+$/.test(value) || ms < min || ms > max) {
        problems.push(
          `${name} must be a whole number of milliseconds from ${min} to ${max}, got "${value}"`,
        );
        return fallback;
      }
      return ms;
    },

    /** A whole number of days from `min` to `max`, in every environment. */
    boundedDays(name: string, fallback: number, min: number, max: number): number {
      const value = read(name, String(fallback)) ?? '';
      const days = Number(value);
      if (!/^\d+$/.test(value) || days < min || days > max) {
        problems.push(
          `${name} must be a whole number of days from ${min} to ${max}, got "${value}"`,
        );
        return fallback;
      }
      return days;
    },

    /** A host name as the `Host` header carries it, without the port: `localhost`, `ops.watheeq.sa`. */
    hostName(name: string, fallback: string): string {
      const value = (read(name, fallback) ?? '').toLowerCase();
      if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(value)) {
        problems.push(`${name} must be a host name without a port or scheme, got "${value}"`);
      }
      return value;
    },

    /** A base64 key of exactly `bytes` bytes. The value is never echoed. */
    key(name: string, bytes: number): Buffer {
      const value = read(name);
      if (value === undefined) return Buffer.alloc(0);
      const key = Buffer.from(value, 'base64');
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || key.length !== bytes) {
        problems.push(`${name} must be ${bytes} bytes encoded as base64`);
      }
      return key;
    },

    url(name: string, protocols: readonly string[]): string {
      const value = read(name);
      if (value === undefined) return '';
      if (!URL.canParse(value)) {
        // Not echoed: a database URL carries its password.
        problems.push(`${name} must be a URL`);
        return value;
      }
      const { protocol } = new URL(value);
      if (!protocols.includes(protocol)) {
        problems.push(`${name} must start with ${protocols.join(' or ')}, got "${protocol}"`);
      }
      // As written: the operator's value, not the URL class's normalised form.
      return value;
    },

    /** The clock pin: an ISO 8601 instant with an offset, so it never depends on the machine's zone. */
    pin(name: string, devShortcutsAllowed: boolean): Date | null {
      const value = env[name];
      if (value === undefined || value === '') return null;
      if (!devShortcutsAllowed) {
        // A pinned clock anywhere real (production, prod, or NODE_ENV forgotten) would silently
        // corrupt every deadline, so the pin is an opt-in for development and test only.
        problems.push(`${name} must not be set unless NODE_ENV is development or test`);
        return null;
      }
      const instant = new Date(value);
      if (!ISO_INSTANT.test(value) || Number.isNaN(instant.getTime())) {
        problems.push(`${name} must be an ISO 8601 instant with an offset, got "${value}"`);
        return null;
      }
      return instant;
    },
  };
}

/**
 * Checks every variable and returns the config, or throws one error listing every problem,
 * so a broken deploy is fixed in one pass instead of one restart per variable.
 * Secret values never appear in the error, only names.
 * This is the only reader of `process.env` (Biome's `noProcessEnv`); tests pass their own `env`.
 */
export function loadConfig(env: Env = process.env): Config {
  const problems: string[] = [];
  const check = reader(env, problems);
  const devShortcutsAllowed = allowsDevShortcuts(env.NODE_ENV);

  const config: Config = {
    HOST: check.text('HOST', '127.0.0.1'),
    PORT: check.port('PORT', 3000),
    DATABASE_URL: check.url('DATABASE_URL', ['postgres:', 'postgresql:']),
    S3_ENDPOINT: check.url('S3_ENDPOINT', ['http:', 'https:']),
    S3_REGION: check.text('S3_REGION'),
    S3_BUCKET: check.text('S3_BUCKET'),
    S3_ACCESS_KEY_ID: check.text('S3_ACCESS_KEY_ID'),
    S3_SECRET_ACCESS_KEY: check.text('S3_SECRET_ACCESS_KEY'),
    S3_EXPORT_TIMEOUT_MS: check.boundedMs('S3_EXPORT_TIMEOUT_MS', 60_000, 1_000, 600_000),
    BACKUP_RETENTION_DAYS: check.boundedDays('BACKUP_RETENTION_DAYS', 25, 1, 25),
    SMTP_HOST: check.text('SMTP_HOST'),
    SMTP_PORT: check.port('SMTP_PORT', 587),
    MAIL_FROM: check.text('MAIL_FROM'),
    APP_BASE_URL: check.url('APP_BASE_URL', ['http:', 'https:']),
    API_HOST: check.hostName('API_HOST', 'localhost'),
    OPERATOR_API_HOST: check.hostName('OPERATOR_API_HOST', 'ops.localhost'),
    OPERATOR_APP_BASE_URL: check.url('OPERATOR_APP_BASE_URL', ['http:', 'https:']),
    OPERATOR_SECRET_KEY: check.key('OPERATOR_SECRET_KEY', 32),
    WATHEEQ_NOW: check.pin('WATHEEQ_NOW', devShortcutsAllowed),
    SWEEP_ENABLED: check.flag('SWEEP_ENABLED', true),
    SWEEP_INTERVAL_MS: check.devMs('SWEEP_INTERVAL_MS', 60_000, devShortcutsAllowed),
    PASSWORD_LOG2_N: check.devLowered(
      'PASSWORD_LOG2_N',
      MIN_TEST_PASSWORD_LOG2_N,
      PRODUCTION_PASSWORD_LOG2_N,
      devShortcutsAllowed,
    ),
    devShortcutsAllowed,
  };

  if (config.API_HOST === config.OPERATOR_API_HOST) {
    problems.push('API_HOST and OPERATOR_API_HOST must differ, or one host answers both APIs');
  }

  if (
    URL.canParse(config.APP_BASE_URL) &&
    URL.canParse(config.OPERATOR_APP_BASE_URL) &&
    new URL(config.APP_BASE_URL).origin === new URL(config.OPERATOR_APP_BASE_URL).origin
  ) {
    problems.push('OPERATOR_APP_BASE_URL and APP_BASE_URL must be different origins');
  }

  if (problems.length > 0) {
    throw new Error(`Invalid configuration, see .env.example:\n- ${problems.join('\n- ')}`);
  }
  return config;
}

/**
 * The one setting `pnpm db:migrate` reads. It is not part of `Config`, so the running server never
 * sees the owner's connection string (ADR 0016).
 */
export function loadMigrationConfig(env: Env = process.env): { MIGRATION_DATABASE_URL: string } {
  const problems: string[] = [];
  const MIGRATION_DATABASE_URL = reader(env, problems).url('MIGRATION_DATABASE_URL', [
    'postgres:',
    'postgresql:',
  ]);
  if (problems.length > 0) {
    throw new Error(`Invalid configuration, see .env.example:\n- ${problems.join('\n- ')}`);
  }
  return { MIGRATION_DATABASE_URL };
}
