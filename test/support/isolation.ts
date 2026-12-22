import pg from 'pg';
import { expect, it } from 'vitest';
import { useTestDatabase } from './database.ts';

/**
 * Shared body of the two isolation test files. Both create the same table and insert the
 * same primary key; if they shared a database, one would fail on the table or the key.
 */
export function provesIsolation(writer: string) {
  const db = useTestDatabase();

  it('starts from a migrated copy of the template', async () => {
    const client = new pg.Client({ connectionString: db.ownerUrl });
    await client.connect();
    try {
      const tracking = await client.query("SELECT to_regclass('schema_migrations') AS table");
      expect(tracking.rows).toEqual([{ table: 'schema_migrations' }]);
    } finally {
      await client.end();
    }
  });

  it('writes a row another test file also writes, without colliding', async () => {
    const client = new pg.Client({ connectionString: db.ownerUrl });
    await client.connect();
    try {
      await client.query('CREATE TABLE probe (id int PRIMARY KEY, writer text NOT NULL)');
      // Hold the row open briefly so both files are writing at the same time.
      await client.query('INSERT INTO probe (id, writer) SELECT 1, $1 FROM pg_sleep(0.2)', [
        writer,
      ]);
      const rows = await client.query('SELECT id, writer FROM probe');
      expect(rows.rows).toEqual([{ id: 1, writer }]);
    } finally {
      await client.end();
    }
  });
}
