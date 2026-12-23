import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, inject } from 'vitest';

declare module 'vitest' {
  export interface ProvidedContext {
    testTemplateDatabase: string;
  }
}

export const TEMPLATE_DATABASE = 'watheeq_test_template';
const FILE_DATABASE_PREFIX = 'watheeq_test_f_';
/** Any fixed number works; every test run of this repo uses the same one. */
const TEST_RUN_LOCK_KEY = 4_207_310;
export const TEST_RUN_LOCK_APP = 'watheeq-test-run-lock';

/** Connection string to the maintenance database, used only to create and drop databases. */
export function adminUrl() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    throw new Error('TEST_DATABASE_URL is not set; see .env.example and run `pnpm infra:up`');
  }
  return url;
}

/** The same server and credentials as the admin URL, pointing at another database. */
export function urlFor(database: string) {
  const url = new URL(adminUrl());
  url.pathname = `/${database}`;
  return url.toString();
}

export async function withAdmin<T>(work: (client: pg.Client) => Promise<T>) {
  const client = new pg.Client({ connectionString: adminUrl() });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

export async function dropDatabase(client: pg.Client, name: string) {
  // WITH (FORCE) closes connections a test forgot to close, so cleanup never hangs.
  await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
}

/** How long a second run waits for the first before giving up; a stuck holder must not hang it forever. */
const DEFAULT_LOCK_WAIT_MS = 10 * 60_000;
/** Postgres error code for "lock_timeout expired". */
const LOCK_NOT_AVAILABLE = '55P03';

/** Names the session holding the run lock, so the error tells the user what to close. */
async function describeLockHolder(client: pg.Client, key: number) {
  // A one-number advisory key is stored as classid 0, objid = the key, objsubid 1.
  const holder = await client.query<{ pid: number; application_name: string }>(
    `SELECT a.pid, a.application_name
       FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE l.locktype = 'advisory' AND l.granted AND l.classid = 0
        AND l.objid = $1 AND l.objsubid = 1 AND l.pid <> pg_backend_pid()`,
    [key],
  );
  const row = holder.rows[0];
  return row
    ? `Postgres backend ${row.pid}, application_name "${row.application_name}"`
    : 'an unknown session';
}

/**
 * Holds a lock for the whole test run, so a second run on the same Postgres server waits instead
 * of dropping this run's per-file databases and rebuilding the template under its workers.
 * The lock is a session advisory lock on its own connection: if the run crashes, the connection
 * closes and Postgres releases the lock, so a dead run never blocks the next one.
 * The wait is bounded: after `waitMs` it throws an error naming the holder, so a `pnpm check`
 * started next to an open `vitest` watch fails with a reason instead of hanging.
 */
export async function holdTestRunLock({
  waitMs = DEFAULT_LOCK_WAIT_MS,
  // Only a test passes another key, to take a lock the running setup does not already hold.
  key = TEST_RUN_LOCK_KEY,
} = {}) {
  const client = new pg.Client({
    connectionString: adminUrl(),
    // Names the waiting run's process, so a test can tell its own waiting setup from a real run's.
    application_name: `${TEST_RUN_LOCK_APP}:${process.pid}`,
  });
  // Without a listener, a Postgres restart or a terminated backend is an uncaught 'error' event
  // that crashes the vitest main process, and the lock is gone with the connection.
  client.on('error', (error) => {
    console.error(`test run lock lost: ${error.message}`);
    process.exitCode = 1;
  });
  await client.connect();
  try {
    const free = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock($1) AS locked',
      [key],
    );
    if (!free.rows[0]?.locked) {
      console.log('Waiting for another test run on this Postgres server to finish...');
      await client.query(`SET lock_timeout = ${Math.trunc(waitMs)}`);
      try {
        await client.query('SELECT pg_advisory_lock($1)', [key]);
      } catch (error) {
        if ((error as { code?: string }).code !== LOCK_NOT_AVAILABLE) throw error;
        throw new Error(
          `Gave up after ${Math.round(waitMs / 1000)}s waiting for the test run lock, held by ${await describeLockHolder(client, key)}. ` +
            'Stop that run (for example a vitest watch session) and start again.',
        );
      }
    }
  } catch (error) {
    await client.end();
    throw error;
  }
  // Closing the session releases the lock.
  return { release: () => client.end() };
}

/** Drops per-file databases left behind by a run that crashed before its cleanup. */
export async function dropLeftoverFileDatabases(client: pg.Client) {
  const leftovers = await client.query<{ datname: string }>(
    'SELECT datname FROM pg_database WHERE starts_with(datname, $1)',
    [FILE_DATABASE_PREFIX],
  );
  for (const { datname } of leftovers.rows) await dropDatabase(client, datname);
}

/** Creates a fresh database copied from `template`; the caller drops it with `drop()`. */
export async function createTestDatabase(template: string) {
  const name = `${FILE_DATABASE_PREFIX}${randomUUID().replaceAll('-', '')}`;
  await withAdmin((client) => client.query(`CREATE DATABASE "${name}" TEMPLATE "${template}"`));
  return {
    name,
    /** The owner's connection: for migrations-level work a member cannot do. */
    ownerUrl: urlFor(name),
    /** The app's connection, a `watheeq_app` member, as the running server uses (ADR 0016). */
    url: memberUrl(urlFor(name)),
    drop: () => withAdmin((client) => dropDatabase(client, name)),
  };
}

/**
 * Gives the calling test file its own copy of the migrated template, dropped afterwards.
 * Read `url` inside tests or hooks, not at module load: the database exists only from beforeAll.
 */
export function useTestDatabase() {
  let database: Awaited<ReturnType<typeof createTestDatabase>> | undefined;

  beforeAll(async () => {
    database = await createTestDatabase(inject('testTemplateDatabase'));
  });
  afterAll(async () => {
    await database?.drop();
  });

  return {
    /** The app's connection, a `watheeq_app` member. Tests use this unless they need the owner. */
    get url() {
      if (!database) throw new Error('The test database exists only inside tests and hooks');
      return database.url;
    },
    /** The owner's connection, for the few tests that lift a guard the app cannot (say why at the call). */
    get ownerUrl() {
      if (!database) throw new Error('The test database exists only inside tests and hooks');
      return database.ownerUrl;
    },
  };
}

/**
 * The member login (compose/init-roles.sql) on the same server and database as `url`.
 * Its name and password come from `DATABASE_URL`, so no credential is written in test code.
 */
export function memberUrl(url: string) {
  const source = process.env.DATABASE_URL;
  if (!source) {
    throw new Error('DATABASE_URL is not set; see .env.example and run `pnpm infra:up`');
  }
  const login = new URL(source);
  const member = new URL(url);
  member.username = login.username;
  member.password = login.password;
  return member.toString();
}
