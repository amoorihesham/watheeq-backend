import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { REQUEST_CHILD_TABLES } from '../src/requests/queries.ts';
import { useTestDeps } from './support/deps.ts';

/**
 * `deleteRequest` removes a request and every row pointing at it. A table added later with a
 * foreign key to `requests` would make the delete fail only in production, on the first request
 * that has such a row, so this test reads the foreign keys from the database itself and compares
 * them with the tables the delete handles (`REQUEST_CHILD_TABLES`, next to `deleteRequestRows`).
 */

const t = useTestDeps();

/** The tables with a foreign key to `requests`, from the system catalogue. */
async function tablesPointingAtRequests(): Promise<string[]> {
  const { rows } = await sql<{ name: string }>`
    select distinct c.conrelid::regclass::text as name
    from pg_constraint c
    where c.contype = 'f' and c.confrelid = 'requests'::regclass
    order by 1
  `.execute(t.deps.db);
  return rows.map((row) => row.name);
}

describe('foreign keys pointing at requests', () => {
  it('are all handled by deleteRequest', async () => {
    expect(await tablesPointingAtRequests()).toEqual([...REQUEST_CHILD_TABLES].sort());
  });
});
