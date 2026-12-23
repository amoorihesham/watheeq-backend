import { type Kysely, sql } from 'kysely';
import type { DB } from '../../src/platform/db/schema.ts';

/**
 * The walk behind `erasure-leaves-no-trace.test.ts` and `delete-tenant-data.test.ts`: every text
 * column of the public schema, and which of them hold a given piece of text.
 */
export type Column = { table: string; column: string; key: string };

/** Every `text`, `varchar`, `char`, `text[]`, `varchar[]`, and `jsonb` column of the public schema. */
export async function textColumns(db: Kysely<DB>): Promise<Column[]> {
  const { rows } = await sql<{ table_name: string; column_name: string }>`
    SELECT table_name, column_name
      FROM information_schema.columns
     WHERE table_schema = 'public'
       AND (data_type IN ('text', 'character varying', 'character', 'json', 'jsonb')
            OR (data_type = 'ARRAY' AND udt_name IN ('_text', '_varchar', '_bpchar')))
       AND table_name IN (SELECT table_name FROM information_schema.tables
                           WHERE table_schema = 'public' AND table_type = 'BASE TABLE')
     ORDER BY table_name, column_name`.execute(db);
  return rows.map((r) => ({
    table: r.table_name,
    column: r.column_name,
    key: `${r.table_name}.${r.column_name}`,
  }));
}

/**
 * The columns where some row holds any of the needles, as `table.column`, in any letter case.
 * `skip` leaves out the columns it names (by `table.column`).
 */
export async function columnsHolding(
  db: Kysely<DB>,
  needles: string[],
  skip: (key: string) => boolean = () => false,
): Promise<string[]> {
  const found: string[] = [];
  for (const c of await textColumns(db)) {
    if (skip(c.key)) continue;
    for (const needle of needles) {
      const { rows } = await sql<{ n: string }>`
        SELECT count(*) AS n FROM ${sql.id(c.table)}
         WHERE ${sql.id(c.column)}::text ILIKE ${`%${needle}%`}`.execute(db);
      if (Number(rows[0]?.n) > 0) {
        found.push(c.key);
        break;
      }
    }
  }
  return found;
}

/** Every table with a `tenant_id` column and its row count for one tenant, from the catalogue. */
export async function rowCountsOf(
  db: Kysely<DB>,
  tenantId: string,
): Promise<Record<string, number>> {
  const { rows } = await sql<{ table_name: string }>`
    SELECT table_name FROM information_schema.columns
     WHERE table_schema = 'public' AND column_name = 'tenant_id' ORDER BY 1`.execute(db);
  const counts: Record<string, number> = {};
  for (const { table_name } of rows) {
    const result = await sql<{ n: string }>`
      SELECT count(*) AS n FROM ${sql.id(table_name)} WHERE tenant_id = ${tenantId}`.execute(db);
    counts[table_name] = Number(result.rows[0]?.n);
  }
  return counts;
}
