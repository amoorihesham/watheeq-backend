import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { memberUrl, useTestDatabase } from './support/database.ts';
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
  owner = new pg.Client({ connectionString: database.url });
  member = new pg.Client({ connectionString: memberUrl(database.url) });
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

  it('gives every table select, insert, update, and delete, and the record of changes only select and insert', async () => {
    const granted = await grantsOfEveryTable();

    expect(Object.keys(granted).length).toBeGreaterThan(20);
    for (const [table, privilegesOfTable] of Object.entries(granted)) {
      expect(privilegesOfTable, table).toEqual(
        APPEND_ONLY.includes(table) ? ['SELECT', 'INSERT'] : appUses,
      );
    }
  });

  it('gives every sequence use, and runs the functions it needs', async () => {
    const sequences = await owner.query<{ name: string; ok: boolean }>(
      `SELECT c.relname AS name,
              has_sequence_privilege('watheeq_app', c.oid, 'USAGE') AS ok
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'S'`,
    );
    expect(sequences.rows.filter((row) => !row.ok)).toEqual([]);
    await expect(member.query('SELECT uuidv7()')).resolves.toBeDefined();
  });

  it('grants a table, sequence, and function that a later migration adds', async () => {
    await owner.query('BEGIN');
    try {
      await owner.query('CREATE TABLE later_table (id serial PRIMARY KEY)');
      await owner.query(
        'CREATE FUNCTION later_function() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$',
      );
      const result = await owner.query<{ table: boolean; sequence: boolean; fn: boolean }>(
        `SELECT has_table_privilege('watheeq_app', 'later_table', 'DELETE') AS "table",
                has_sequence_privilege('watheeq_app', 'later_table_id_seq', 'USAGE') AS sequence,
                has_function_privilege('watheeq_app', 'later_function()', 'EXECUTE') AS fn`,
      );
      expect(result.rows[0]).toEqual({ table: true, sequence: true, fn: true });
    } finally {
      await owner.query('ROLLBACK');
    }
  });
});
