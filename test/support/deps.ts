import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach } from 'vitest';
import type { Deps } from '../../src/deps.ts';
import { loadConfig } from '../../src/platform/config/config.ts';
import { createDb, type Db } from '../../src/platform/db/db.ts';
import { createMail } from '../../src/platform/mail/mail.ts';
import { s3 } from '../../src/platform/storage/s3.ts';
import { fixedNow } from '../../src/platform/time/now.ts';
import { memberUrl, urlFor, useTestDatabase } from './database.ts';
import { TEST_LOG2_N } from './tenant.ts';

/**
 * The local values of `.env.example`, fixed here so a test never depends on the machine's env,
 * except `DATABASE_URL`, which names a database the test server does not have: a test that
 * queries without asking for its own database (`useTestDeps`) fails loudly instead of writing to
 * the dev database, and `S3_BUCKET`, the test bucket that global setup empties at the start of
 * each run (issue #29).
 */
export const localEnv = {
  HOST: '127.0.0.1',
  PORT: '3000',
  DATABASE_URL: memberUrl(urlFor('watheeq_test_no_database')),
  S3_ENDPOINT: 'http://127.0.0.1:58333',
  S3_REGION: 'us-east-1',
  S3_BUCKET: 'watheeq-test',
  S3_ACCESS_KEY_ID: 'watheeq-dev-access',
  S3_SECRET_ACCESS_KEY: 'watheeq-dev-secret-not-for-production',
  SMTP_HOST: '127.0.0.1',
  SMTP_PORT: '51025',
  MAIL_FROM: 'Watheeq <no-reply@watheeq.test>',
  APP_BASE_URL: 'http://localhost:5173',
  OPERATOR_APP_BASE_URL: 'http://ops.localhost:5174',
  // Random test value (32 bytes, base64); never a real secret.
  OPERATOR_SECRET_KEY: 'Uqwh8WXFGf9zYrzrSdMstvaRp33AekvUefW4PcbLBhM=',
} as const;

/** The phase 1 demo instant, Sunday 2026-11-08 10:00 Riyadh; tests never read the real clock. */
export const DEMO_INSTANT = new Date('2026-11-08T07:00:00Z');

/**
 * The database's current Riyadh date and 09:00 UTC on it, read by the case itself. For a test
 * whose commands also read the database's clock (`tenant_deletion_due(ends_on, now())`, ADR 0016,
 * and the end-date trigger): derive the pinned app clock and every date from this, so the two name
 * the same day. The database's `now()` cannot be pinned, so this is the one place a test reads the
 * real clock; only a case that straddles Riyadh midnight (21:00 UTC) can disagree with itself.
 * The instant is 09:00 UTC on that date. A case that hands a signed link to the object store needs
 * `{ atDatabaseNow: true }`: the store checks the signing time against its real clock, so a
 * pinned 09:00 UTC is refused from 10:00 UTC on (the link lives one hour).
 */
export async function liveDay(
  db: Db,
  options: { atDatabaseNow?: boolean } = {},
): Promise<{ date: string; instant: Date }> {
  const { rows } = await sql<{ today: string; now: string }>`
    SELECT to_char((now() AT TIME ZONE 'Asia/Riyadh')::date, 'YYYY-MM-DD') AS today,
           to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now`.execute(db);
  const date = rows[0]?.today ?? '';
  const instant = options.atDatabaseNow ? (rows[0]?.now ?? '') : `${date}T09:00:00Z`;
  return { date, instant: new Date(instant) };
}

/**
 * `liveDay` read again before every case, into one object a test reads as `day.date` and
 * `day.instant` (and passes as `now: () => day.instant`). Register it before `useTestDeps`.
 */
export function useLiveDay(db: () => Db) {
  const day = { date: '', instant: new Date(0) };
  beforeEach(async () => {
    Object.assign(day, await liveDay(db()));
  });
  return day;
}

/**
 * The test version of the composition root: the same parts `server.ts` builds, from fixed values,
 * with the clock pinned. A test replaces only the part it is about, as in `testDeps({ now })`.
 * It is a test run (`NODE_ENV=test`), so every password hash costs 2^10 instead of 2^17: a
 * command that hashes, or checks a missing account's dummy, takes about 1 ms, not 230 ms.
 * Its `db` has no database behind it (see `localEnv`); its pool connects only on a query, so
 * a test that never queries opens nothing. Tests that touch the database use `useTestDeps`.
 */
export function testDeps(overrides: Partial<Deps> = {}): Deps {
  const config = loadConfig({
    ...localEnv,
    NODE_ENV: 'test',
    PASSWORD_LOG2_N: String(TEST_LOG2_N),
  });
  return {
    config,
    db: overrides.db ?? createDb(config),
    mail: createMail(config),
    now: fixedNow(DEMO_INSTANT),
    storage: s3(config),
    ...overrides,
  };
}

/**
 * `testDeps` with `db` on the calling file's own copy of the migrated template, closed and
 * dropped after the file. Read `deps` inside tests or hooks: the database exists only from beforeAll.
 */
export function useTestDeps(overrides: Partial<Omit<Deps, 'db'>> = {}) {
  const database = useTestDatabase();
  let deps: Deps | undefined;
  let ownerDb: Db | undefined;

  beforeAll(() => {
    deps = testDeps({ ...overrides, db: createDb({ DATABASE_URL: database.url }) });
  });
  // Registered after useTestDatabase's afterAll, so it runs first: close the pool, then drop.
  afterAll(async () => {
    await deps?.db.destroy();
    await ownerDb?.destroy();
  });

  return {
    get deps(): Deps {
      if (!deps) throw new Error('The test database exists only inside tests and hooks');
      return deps;
    },
    get url() {
      return database.url;
    },
    get ownerUrl() {
      return database.ownerUrl;
    },
    /** A connection as the table owner, for the schema changes (triggers, renames) a member cannot make. */
    get ownerDb(): Db {
      ownerDb ??= createDb({ DATABASE_URL: database.ownerUrl });
      return ownerDb;
    },
  };
}
