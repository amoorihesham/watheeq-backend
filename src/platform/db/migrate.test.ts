import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDatabase } from '../../../test/support/database.ts';
import { migrate } from './migrate.ts';

// Each test gets an empty database and its own migrations folder.
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let dir: string;
beforeEach(async () => {
  database = await createTestDatabase('template0');
  dir = await mkdtemp(join(tmpdir(), 'watheeq-migrations-'));
});
afterEach(async () => {
  await database.drop();
  await rm(dir, { recursive: true, force: true });
});

async function files(entries: Record<string, string>) {
  for (const [name, sql] of Object.entries(entries)) await writeFile(join(dir, name), sql);
}

async function query(sql: string) {
  const client = new pg.Client({ connectionString: database.ownerUrl });
  await client.connect();
  try {
    return (await client.query(sql)).rows;
  } finally {
    await client.end();
  }
}

describe('migrate', () => {
  it('applies files in file name order, each once', async () => {
    await files({
      '0002_second.sql': "INSERT INTO log (step) VALUES ('second');",
      '0001_first.sql':
        "CREATE TABLE log (id serial, step text); INSERT INTO log (step) VALUES ('first');",
    });

    expect(await migrate(database.ownerUrl, dir)).toEqual({
      applied: ['0001_first.sql', '0002_second.sql'],
    });
    expect(await migrate(database.ownerUrl, dir)).toEqual({ applied: [] });
    expect(await query('SELECT step FROM log ORDER BY id')).toEqual([
      { step: 'first' },
      { step: 'second' },
    ]);
  });

  it('rolls back a failing file completely and does not record it', async () => {
    await files({ '0001_broken.sql': 'CREATE TABLE half (id int); SELECT no_such_column;' });

    await expect(migrate(database.ownerUrl, dir)).rejects.toThrow(
      'Migration 0001_broken.sql failed',
    );
    expect(await query("SELECT to_regclass('half') AS t")).toEqual([{ t: null }]);
    expect(await query('SELECT name FROM schema_migrations')).toEqual([]);

    await files({ '0001_broken.sql': 'CREATE TABLE half (id int);' });
    expect(await migrate(database.ownerUrl, dir)).toEqual({ applied: ['0001_broken.sql'] });
  });

  it('refuses an applied file whose content changed', async () => {
    await files({ '0001_first.sql': 'CREATE TABLE a (id int);' });
    await migrate(database.ownerUrl, dir);
    await files({ '0001_first.sql': 'CREATE TABLE a (id bigint);' });

    await expect(migrate(database.ownerUrl, dir)).rejects.toThrow('changed after it was applied');
  });

  it('refuses a file without a four-digit prefix', async () => {
    await files({ 'first.sql': 'SELECT 1;' });

    await expect(migrate(database.ownerUrl, dir)).rejects.toThrow('NNNN_snake_case.sql: first.sql');
  });

  it('applies each file once when two runners start together', async () => {
    await files({
      '0001_first.sql': 'CREATE TABLE a (id int);',
      '0002_second.sql': 'CREATE TABLE b (id int);',
    });

    const [one, two] = await Promise.all([
      migrate(database.ownerUrl, dir),
      migrate(database.ownerUrl, dir),
    ]);

    expect([...one.applied, ...two.applied].sort()).toEqual(['0001_first.sql', '0002_second.sql']);
  });
});
