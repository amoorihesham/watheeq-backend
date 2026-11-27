import type { TestProject } from 'vitest/node';
import { loadConfig } from '../../src/platform/config/config.ts';
import { migrate } from '../../src/platform/db/migrate.ts';
import { s3 } from '../../src/platform/storage/s3.ts';
import {
  dropDatabase,
  dropLeftoverFileDatabases,
  holdTestRunLock,
  TEMPLATE_DATABASE,
  urlFor,
  withAdmin,
} from './database.ts';
import { localEnv } from './deps.ts';
import { emptyBucket } from './storage.ts';

/**
 * Runs once per test run, before any test file: builds a database with every migration
 * applied, then marks it as a template so each test file can clone it in milliseconds.
 * It also empties the test bucket, which sweeps up what a killed run left (issue #29).
 * One test run at a time per Postgres server, since every run rebuilds the same template, drops
 * every per-file database, and empties the bucket: the run lock makes a second run wait for the
 * first to finish, so nothing is removed from under a run still using it.
 */
export default async function setup(project: TestProject) {
  const runLock = await holdTestRunLock();
  try {
    await buildTemplate();
    await emptyTestBucket();
  } catch (error) {
    await runLock.release();
    throw error;
  }
  project.provide('testTemplateDatabase', TEMPLATE_DATABASE);
  // Vitest calls this after the last test file, so the next run starts only once this one is over.
  return () => runLock.release();
}

async function emptyTestBucket() {
  const storage = s3(loadConfig(localEnv));
  try {
    await emptyBucket(storage);
  } finally {
    storage.client.destroy();
  }
}

async function buildTemplate() {
  await withAdmin(async (client) => {
    await dropLeftoverFileDatabases(client);
    const existing = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [
      TEMPLATE_DATABASE,
    ]);
    // Postgres refuses to drop a database while it is marked as a template.
    if (existing.rowCount === 1) {
      await client.query(`ALTER DATABASE "${TEMPLATE_DATABASE}" IS_TEMPLATE false`);
    }
    await dropDatabase(client, TEMPLATE_DATABASE);
    await client.query(`CREATE DATABASE "${TEMPLATE_DATABASE}"`);
  });

  await migrate(urlFor(TEMPLATE_DATABASE));

  // A clone fails while anyone is connected to its template, so refuse connections to it.
  await withAdmin((client) =>
    client.query(
      `ALTER DATABASE "${TEMPLATE_DATABASE}" WITH IS_TEMPLATE true ALLOW_CONNECTIONS false`,
    ),
  );
}
