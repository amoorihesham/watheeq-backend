import type { TestProject } from 'vitest/node';
import { migrate } from '../../src/platform/db/migrate.ts';
import {
  dropDatabase,
  dropLeftoverFileDatabases,
  holdTestRunLock,
  TEMPLATE_DATABASE,
  urlFor,
  withAdmin,
} from './database.ts';

/**
 * Runs once per test run, before any test file: builds a database with every migration
 * applied, then marks it as a template so each test file can clone it in milliseconds.
 * One test run at a time per Postgres server, since every run rebuilds the same template and
 * drops every per-file database: the run lock makes a second run wait for the first to finish.
 */
export default async function setup(project: TestProject) {
  const runLock = await holdTestRunLock();
  try {
    await buildTemplate();
  } catch (error) {
    await runLock.release();
    throw error;
  }
  project.provide('testTemplateDatabase', TEMPLATE_DATABASE);
  // Vitest calls this after the last test file, so the next run starts only once this one is over.
  return () => runLock.release();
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
