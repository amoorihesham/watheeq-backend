import { describe, expect, it } from 'vitest';
import { withAdmin } from './database.ts';

describe('the test Postgres server', () => {
  it('keeps its data in memory, so a busy disk cannot stall the per-file databases', async () => {
    // On the disk volume, a disk flooded by another program stalled CREATE DATABASE for up to
    // 57 s and DROP DATABASE for 20 s, and every file's hook passed its 10 s limit at once
    // (bugfix, 2026-12-02). Postgres runs as a superuser here, so it can read its own mounts.
    const mountType = await withAdmin(async (client) => {
      const { rows } = await client.query<{ type: string | null }>(
        `SELECT split_part(line, ' ', 3) AS type
           FROM regexp_split_to_table(pg_read_file('/proc/self/mounts'), E'\\n') AS line
          WHERE current_setting('data_directory') LIKE split_part(line, ' ', 2) || '%'
          ORDER BY length(split_part(line, ' ', 2)) DESC
          LIMIT 1`,
      );
      return rows[0]?.type ?? null;
    });

    expect(mountType).toBe('tmpfs');
  });
});
