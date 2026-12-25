import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { useTestDatabase } from './support/database.ts';
import { DEMO_INSTANT } from './support/deps.ts';

/**
 * Migration 0037 (ADR 0016): a login that is a member of `watheeq_app` can do what the app does
 * and nothing that rewrites the record of changes or the schema.
 */

const database = useTestDatabase();
const INSUFFICIENT_PRIVILEGE = { code: '42501' };
const APPEND_ONLY = ['audit_events', 'operator_events'];

let owner: pg.Client;
let member: pg.Client;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: database.ownerUrl });
  member = new pg.Client({ connectionString: database.url });
  await Promise.all([owner.connect(), member.connect()]);
});
afterAll(async () => {
  await Promise.all([owner.end(), member.end()]);
});

describe('as a member of watheeq_app', () => {
  it('adds to audit_events and operator_events, and reads them back', async () => {
    const tenant = await member.query<{ id: string }>(
      `INSERT INTO tenants (name, created_at) VALUES ('Acme', $1) RETURNING id`,
      [DEMO_INSTANT],
    );
    const tenantId = tenant.rows[0]?.id;
    await member.query(
      `INSERT INTO audit_events (tenant_id, action, target_type, target_id, at)
       VALUES ($1, 'tenant.created', 'tenant', $1, $2)`,
      [tenantId, DEMO_INSTANT],
    );
    await member.query(
      `INSERT INTO operator_events (action, target_type, target_id, at)
       VALUES ('tenant.created', 'tenant', $1, $2)`,
      [randomUUID(), DEMO_INSTANT],
    );

    const rows = await member.query('SELECT 1 FROM audit_events WHERE tenant_id = $1', [tenantId]);
    expect(rows.rowCount).toBe(1);
  });

  it.each(APPEND_ONLY)('cannot update, delete, or truncate %s', async (table) => {
    for (const statement of [
      `UPDATE ${table} SET action = 'x'`,
      `DELETE FROM ${table}`,
      `TRUNCATE ${table}`,
    ]) {
      await expect(member.query(statement), statement).rejects.toMatchObject(
        INSUFFICIENT_PRIVILEGE,
      );
    }
  });

  it('cannot create a table', async () => {
    await expect(member.query('CREATE TABLE sneaky (id int)')).rejects.toMatchObject(
      INSUFFICIENT_PRIVILEGE,
    );
  });
});

describe('the grants of watheeq_app, walked over the catalogue', () => {
  const privileges = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];
  const appUses = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];

  function expectedPrivileges(table: string): string[] {
    if (table === 'schema_migrations') return [];
    // The app opens and closes a deletion run's record and never removes one (migration 0045).
    if (table === 'tenant_deletion_runs') return ['SELECT', 'INSERT', 'UPDATE'];
    // A discard is recorded, read, and removed, never changed (migration 0046).
    if (table === 'tenant_export_discards') return ['SELECT', 'INSERT', 'DELETE'];
    return APPEND_ONLY.includes(table) ? ['SELECT', 'INSERT'] : appUses;
  }

  async function grantsOfEveryTable() {
    const tables = await owner.query<{ name: string }>(
      `SELECT c.relname AS name FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY 1`,
    );
    const granted: Record<string, string[]> = {};
    for (const { name } of tables.rows) {
      const checks = await owner.query<{ privilege: string; ok: boolean }>(
        `SELECT p AS privilege, has_table_privilege('watheeq_app', format('%I', $1::text), p) AS ok
           FROM unnest($2::text[]) AS p`,
        [name, privileges],
      );
      granted[name] = checks.rows.filter((row) => row.ok).map((row) => row.privilege);
    }
    return granted;
  }

  it('gives every table select, insert, update, and delete, the record of changes only select and insert, a deletion run record no delete, an export discard no update, and the migration record nothing', async () => {
    const granted = await grantsOfEveryTable();

    expect(Object.keys(granted).length).toBeGreaterThan(20);
    for (const [table, privilegesOfTable] of Object.entries(granted)) {
      expect(privilegesOfTable, table).toEqual(expectedPrivileges(table));
    }
  });

  it('gives every sequence use', async () => {
    const sequences = await owner.query<{ name: string; ok: boolean }>(
      `SELECT c.relname AS name,
              has_sequence_privilege('watheeq_app', c.oid, 'USAGE') AS ok
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'S'`,
    );
    expect(sequences.rows.filter((row) => !row.ok)).toEqual([]);
  });

  it('lets only the owner and watheeq_app execute any function, and nobody else, PUBLIC included', async () => {
    // acldefault is what a function with no stored ACL grants: its owner and PUBLIC.
    const grants = await owner.query<{ fn: string; grantee: string }>(
      `SELECT p.oid::regprocedure::text AS fn,
              CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
        WHERE n.nspname = 'public' AND p.prokind = 'f' AND a.privilege_type = 'EXECUTE'
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
          AND a.grantee <> p.proowner`,
    );

    expect(grants.rows.length).toBeGreaterThan(3);
    expect(grants.rows.filter((row) => row.grantee !== 'watheeq_app')).toEqual([]);
  });

  it('gives delete_tenant_audit_events to watheeq_app, not PUBLIC, and keeps it owned by the owner', async () => {
    const result = await owner.query<{ app: boolean; fn_owner: string }>(
      `SELECT has_function_privilege('watheeq_app', 'delete_tenant_audit_events(uuid)', 'EXECUTE') AS app,
              pg_get_userbyid(proowner) AS fn_owner
         FROM pg_proc WHERE proname = 'delete_tenant_audit_events'`,
    );
    expect(result.rows[0]?.app).toBe(true);
    expect(result.rows[0]?.fn_owner).not.toBe('watheeq_app');
  });

  it('gives every SECURITY DEFINER function a search_path that ends with pg_temp', async () => {
    const definers = await owner.query<{ fn: string; config: string[] | null }>(
      `SELECT p.oid::regprocedure::text AS fn, p.proconfig AS config
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.prosecdef
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')`,
    );

    expect(definers.rows.length).toBeGreaterThan(0);
    for (const { fn, config } of definers.rows) {
      const searchPath = config?.find((entry) => entry.startsWith('search_path='));
      expect(searchPath, fn).toMatch(/^search_path=pg_catalog, .*pg_temp$/);
    }
  });

  it('grants a table, sequence, and function that a later migration adds, to watheeq_app only', async () => {
    await owner.query('BEGIN');
    try {
      await owner.query('CREATE ROLE outsider NOLOGIN');
      await owner.query('CREATE TABLE later_table (id serial PRIMARY KEY)');
      await owner.query(
        'CREATE FUNCTION later_function() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$',
      );
      const result = await owner.query<{
        table: boolean;
        sequence: boolean;
        fn: boolean;
        outsider: boolean;
        acl: string[];
      }>(
        `SELECT has_table_privilege('watheeq_app', 'later_table', 'DELETE') AS "table",
                has_sequence_privilege('watheeq_app', 'later_table_id_seq', 'USAGE') AS sequence,
                has_function_privilege('watheeq_app', 'later_function()', 'EXECUTE') AS fn,
                has_function_privilege('outsider', 'later_function()', 'EXECUTE') AS outsider,
                (SELECT proacl::text[] FROM pg_proc WHERE proname = 'later_function') AS acl`,
      );
      const row = result.rows[0];
      expect(row).toMatchObject({ table: true, sequence: true, fn: true, outsider: false });
      expect(row?.acl.some((entry) => entry.startsWith('watheeq_app=X/'))).toBe(true);
      expect(row?.acl.some((entry) => entry.startsWith('=X'))).toBe(false);
    } finally {
      await owner.query('ROLLBACK');
    }
  });
});
