import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR, migrate } from '../src/platform/db/migrate.ts';
import { createTestDatabase } from './support/database.ts';
import { DEMO_INSTANT, useTestDeps } from './support/deps.ts';
import { makeTenant } from './support/tenant.ts';

/**
 * Migrations 0032 to 0035 (phase 10): the operator record is append-only like a tenant's audit
 * events, and `audit_events.actor_kind` always agrees with `actor_id`.
 */

const t = useTestDeps();
const at = DEMO_INSTANT;

const INSUFFICIENT_PRIVILEGE = { code: '42501' };
const CHECK_VIOLATION = { code: '23514' };

describe('operator_events is append-only', () => {
  let eventId: string;

  beforeAll(async () => {
    const event = await t.deps.db
      .insertInto('operator_events')
      .values({
        operator_id: null,
        action: 'tenant.created',
        tenant_id: randomUUID(), // no foreign key: the record holds a tenant that does not exist
        target_type: 'tenant',
        target_id: randomUUID(),
        data: { name: 'Acme' },
        at,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    eventId = event.id;
  });

  it('refuses an update', async () => {
    const update = t.deps.db
      .updateTable('operator_events')
      .set({ action: 'tenant.renamed' })
      .where('id', '=', eventId)
      .execute();
    await expect(update).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
  });

  it('refuses a delete', async () => {
    const remove = t.deps.db.deleteFrom('operator_events').where('id', '=', eventId).execute();
    await expect(remove).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
  });

  it('refuses a truncate', async () => {
    const truncate = sql`TRUNCATE operator_events`.execute(t.deps.db);
    await expect(truncate).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
  });

  it('still holds the event unchanged', async () => {
    const event = await t.deps.db
      .selectFrom('operator_events')
      .select(['action', 'data'])
      .where('id', '=', eventId)
      .executeTakeFirstOrThrow();
    expect(event).toEqual({ action: 'tenant.created', data: { name: 'Acme' } });
  });
});

describe('audit_events.actor_kind', () => {
  const event = (
    actorId: string | null,
    extra: { actor_kind?: 'user' | 'system' | 'watheeq' },
  ) => ({
    action: 'role.granted',
    actor_id: actorId,
    target_type: 'user',
    target_id: randomUUID(),
    at,
    ...extra,
  });

  it('reads back the kind each insert names', async () => {
    const acme = await makeTenant(t.deps, { domain: `kind-${randomUUID()}.sa` });
    const rows = await t.deps.db
      .insertInto('audit_events')
      .values([
        { tenant_id: acme.tenantId, ...event(acme.gc.id, { actor_kind: 'user' }) },
        { tenant_id: acme.tenantId, ...event(null, { actor_kind: 'system' }) },
        { tenant_id: acme.tenantId, ...event(null, { actor_kind: 'watheeq' }) },
      ])
      .returning(['actor_id', 'actor_kind'])
      .execute();
    expect(rows.map((row) => [row.actor_id === null, row.actor_kind])).toEqual([
      [false, 'user'],
      [true, 'system'],
      [true, 'watheeq'],
    ]);
  });

  it('refuses a user with no actor, and a watheeq event with an actor', async () => {
    const acme = await makeTenant(t.deps, { domain: `kind-${randomUUID()}.sa` });
    const insert = (actorId: string | null, kind: 'user' | 'system' | 'watheeq') =>
      t.deps.db
        .insertInto('audit_events')
        .values({ tenant_id: acme.tenantId, ...event(actorId, { actor_kind: kind }) })
        .execute();
    await expect(insert(null, 'user')).rejects.toMatchObject(CHECK_VIOLATION);
    await expect(insert(acme.gc.id, 'watheeq')).rejects.toMatchObject(CHECK_VIOLATION);
  });

  it('refuses an insert that names an actor and leaves the kind out', async () => {
    const acme = await makeTenant(t.deps, { domain: `kind-${randomUUID()}.sa` });
    await expect(
      t.deps.db
        .insertInto('audit_events')
        .values({ tenant_id: acme.tenantId, ...event(acme.gc.id, {}) })
        .execute(),
    ).rejects.toMatchObject(CHECK_VIOLATION);
  });

  it('refuses a system event that names an actor', async () => {
    const acme = await makeTenant(t.deps, { domain: `kind-${randomUUID()}.sa` });
    await expect(
      t.deps.db
        .insertInto('audit_events')
        .values({ tenant_id: acme.tenantId, ...event(acme.gc.id, { actor_kind: 'system' }) })
        .execute(),
    ).rejects.toMatchObject(CHECK_VIOLATION);
  });
});

describe('the backfill of 0034', () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let dir: string;
  beforeAll(async () => {
    database = await createTestDatabase('template0');
    dir = await mkdtemp(join(tmpdir(), 'watheeq-migrations-'));
  });
  afterAll(async () => {
    await database.drop();
    await rm(dir, { recursive: true, force: true });
  });

  it('marks an existing audit row user when it has an actor and system when it has none', async () => {
    const names = (await readdir(MIGRATIONS_DIR)).sort();
    const copy = async (name: string) => copyFile(join(MIGRATIONS_DIR, name), join(dir, name));
    for (const name of names.filter((n) => n < '0034')) await copy(name);
    await migrate(database.ownerUrl, dir);

    const client = new pg.Client({ connectionString: database.ownerUrl });
    await client.connect();
    try {
      const tenant = await client.query(
        'INSERT INTO tenants (name, created_at) VALUES ($1, $2) RETURNING id',
        ['Old', at],
      );
      const tenantId = tenant.rows[0].id;
      const user = await client.query(
        `INSERT INTO users (tenant_id, email, name, status, created_at)
         VALUES ($1, 'old@old.sa', 'Old', 'active', $2) RETURNING id`,
        [tenantId, at],
      );
      for (const actor of [user.rows[0].id, null]) {
        await client.query(
          `INSERT INTO audit_events (tenant_id, actor_id, action, target_type, target_id, at)
           VALUES ($1, $2, 'role.granted', 'user', $3, $4)`,
          [tenantId, actor, randomUUID(), at],
        );
      }

      for (const name of names.filter((n) => n >= '0034')) await copy(name);
      expect((await migrate(database.ownerUrl, dir)).applied.length).toBeGreaterThan(0);

      const rows = await client.query(
        'SELECT (actor_id IS NOT NULL) AS has_actor, actor_kind FROM audit_events ORDER BY 1',
      );
      expect(rows.rows).toEqual([
        { has_actor: false, actor_kind: 'system' },
        { has_actor: true, actor_kind: 'user' },
      ]);
      // The append-only trigger is back on after the backfill.
      await expect(client.query("UPDATE audit_events SET action = 'x'")).rejects.toMatchObject(
        INSUFFICIENT_PRIVILEGE,
      );
    } finally {
      await client.end();
    }
  });
});

describe('migrations 0032 to 0035 apply', () => {
  it('create every operator table, none keyed by tenant', async () => {
    const tables = await sql<{ table_name: string }>`
      SELECT table_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name LIKE 'operator%'
      GROUP BY table_name
      HAVING bool_or(column_name = 'tenant_id') = (table_name = 'operator_events')
      ORDER BY table_name`.execute(t.deps.db);
    expect(tables.rows.map((row) => row.table_name)).toEqual([
      'operator_events',
      'operator_links',
      'operator_login_failures',
      'operator_outbox_emails',
      'operator_sessions',
      'operators',
    ]);
  });
});
