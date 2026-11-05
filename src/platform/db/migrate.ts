import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';

export const MIGRATIONS_DIR = join(import.meta.dirname, '..', '..', '..', 'migrations');

// File names must sort into apply order, so a fixed-width number prefix is required.
const FILE_NAME = /^\d{4}_[a-z0-9_]+\.sql$/;

// Any constant works; it only has to be the same for every runner of this app.
const MIGRATION_LOCK_KEY = 7_291_001;

export type MigrationResult = { applied: string[] };

/**
 * Applies every `NNNN_name.sql` file in `dir` that is not yet recorded, in file name order.
 * Each file runs in its own transaction together with its tracking row, so a file is
 * either fully applied and recorded, or not at all.
 * An advisory lock makes concurrent runners wait instead of applying the same file twice.
 * An applied file whose content changed is refused: migrations are append-only.
 */
export async function migrate(connectionString: string, dir = MIGRATIONS_DIR) {
  const files = await readMigrationFiles(dir);
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name text PRIMARY KEY,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    const done = await client.query<{ name: string; checksum: string }>(
      'SELECT name, checksum FROM schema_migrations',
    );
    const recorded = new Map(done.rows.map((row) => [row.name, row.checksum]));

    const result: MigrationResult = { applied: [] };
    for (const file of files) {
      const previous = recorded.get(file.name);
      if (previous !== undefined) {
        if (previous !== file.checksum) {
          throw new Error(`Migration ${file.name} changed after it was applied; add a new file`);
        }
        continue;
      }
      try {
        await client.query('BEGIN');
        // No parameters, so pg uses the simple query protocol, which allows many statements.
        await client.query(file.sql);
        await client.query('INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)', [
          file.name,
          file.checksum,
        ]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file.name} failed`, { cause: error });
      }
      result.applied.push(file.name);
    }
    return result;
  } finally {
    await client.end();
  }
}

async function readMigrationFiles(dir: string) {
  const names = (await readdir(dir)).filter((name) => name.endsWith('.sql')).sort();
  const misnamed = names.filter((name) => !FILE_NAME.test(name));
  if (misnamed.length > 0) {
    throw new Error(`Migration files must be named NNNN_snake_case.sql: ${misnamed.join(', ')}`);
  }
  return Promise.all(
    names.map(async (name) => {
      const sql = await readFile(join(dir, name), 'utf8');
      return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') };
    }),
  );
}
