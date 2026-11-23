import { describe, expect, it } from 'vitest';
import { withAdmin } from './support/database.ts';

describe('local Postgres', () => {
  // When Postgres runs as PID 1 it adopts every orphaned process in its container, and one
  // exiting non-zero (a healthcheck's pg_isready cut off at the timeout) makes it kill every
  // connection and restart mid-run. compose.yaml gives the container an init as PID 1 instead.
  it('does not run as PID 1, so an orphaned process cannot restart it', async () => {
    const firstLine = await withAdmin(async (client) => {
      const { rows } = await client.query<{ line: string }>(
        "SELECT split_part(pg_read_file('postmaster.pid'), E'\\n', 1) AS line",
      );
      return rows[0]?.line;
    });
    expect(Number(firstLine)).toBeGreaterThan(1);
  });
});
