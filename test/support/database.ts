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

/**
 * Holds a lock for the whole test run, so a second run on the same Postgres server waits instead
 * of dropping this run's per-file databases and rebuilding the template under its workers.
 * The lock is a session advisory lock on its own connection: if the run crashes, the connection
 * closes and Postgres releases the lock, so a dead run never blocks the next one.
 */
export async function holdTestRunLock() {
  const client = new pg.Client({
    connectionString: adminUrl(),
    // Names the waiting run's process, so a test can tell its own waiting setup from a real run's.
    application_name: `${TEST_RUN_LOCK_APP}:${process.pid}`,
  });
  await client.connect();
  try {
    const free = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock($1) AS locked',
      [TEST_RUN_LOCK_KEY],
    );
    if (!free.rows[0]?.locked) {
      console.log('Waiting for another test run on this Postgres server to finish...');
      await client.query('SELECT pg_advisory_lock($1)', [TEST_RUN_LOCK_KEY]);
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
    url: urlFor(name),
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
    get url() {
      if (!database) throw new Error('The test database exists only inside tests and hooks');
      return database.url;
    },
  };
}
