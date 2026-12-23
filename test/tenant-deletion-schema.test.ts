import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { TENANT_DATA_TABLES } from '../src/organization/commands/delete-tenant-data.ts';
import { useTestDeps } from './support/deps.ts';
import { TENANT_KEPT_TABLES } from './support/tenant-kept-tables.ts';

/**
 * Deleting a tenant empties every table that holds its rows (FR-O6.5). A table added later with a
 * `tenant_id` column, or a foreign key to `tenants`, would keep a deleted tenant's data until
 * someone noticed, so this test reads both from the database itself (the pattern of
 * `request-children-schema.test.ts`) and fails until the table is in `TENANT_DATA_TABLES`
 * (deleted) or `TENANT_KEPT_TABLES` (kept on purpose).
 */

const t = useTestDeps();

/** Tables with a `tenant_id` column, and tables with a foreign key to `tenants`, sorted. */
async function tablesTiedToTenants(): Promise<string[]> {
  const { rows } = await sql<{ name: string }>`
    SELECT table_name AS name
      FROM information_schema.columns
     WHERE table_schema = 'public' AND column_name = 'tenant_id'
       AND table_name <> 'tenants'
    UNION
    SELECT c.conrelid::regclass::text AS name
      FROM pg_constraint c
     WHERE c.contype = 'f' AND c.confrelid = 'tenants'::regclass
       AND c.conrelid <> 'tenants'::regclass
    ORDER BY 1`.execute(t.deps.db);
  return rows.map((row) => row.name);
}

describe('tables tied to a tenant', () => {
  it('are each deleted with it or kept on purpose', async () => {
    const tied = await tablesTiedToTenants();
    // It saw the schema: the catalogue holds many tables, and both lists name real ones.
    expect(tied.length).toBeGreaterThan(20);
    expect(tied).toEqual(expect.arrayContaining(['users', 'requests', 'operator_events']));

    const classified = new Set<string>([...TENANT_DATA_TABLES, ...TENANT_KEPT_TABLES]);
    expect(
      tied.filter((name) => !classified.has(name)),
      'add each to TENANT_DATA_TABLES (deleted, children before parents) in src/organization/commands/delete-tenant-data.ts, or to TENANT_KEPT_TABLES in test/support/tenant-kept-tables.ts',
    ).toEqual([]);
  });

  it('are listed once, in one list, and each list names only tables of the database', async () => {
    const tied = await tablesTiedToTenants();
    const all = [...TENANT_DATA_TABLES, ...TENANT_KEPT_TABLES];
    expect(all.filter((name, i) => all.indexOf(name) !== i)).toEqual([]);
    expect(
      TENANT_DATA_TABLES.filter((name) => !tied.includes(name)),
      'remove each from TENANT_DATA_TABLES',
    ).toEqual([]);
    expect(
      TENANT_KEPT_TABLES.filter((name) => name !== 'tenants' && !tied.includes(name)),
      'remove each from TENANT_KEPT_TABLES',
    ).toEqual([]);
  });
});
