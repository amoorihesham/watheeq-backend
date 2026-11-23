import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/platform/db/db.ts';
import { DEMO_INSTANT, useTestDeps } from './support/deps.ts';

/**
 * The tenancy rules the database itself enforces (ADR 0003, ADR 0005, FR-R8), proven against a
 * real Postgres: each must hold even when application code gets it wrong.
 */

const t = useTestDeps();
const at = DEMO_INSTANT;

/** Postgres error codes, the stable part of a database refusal. */
const FOREIGN_KEY_VIOLATION = { code: '23503' };
const UNIQUE_VIOLATION = { code: '23505' };
const INSUFFICIENT_PRIVILEGE = { code: '42501' };

async function tenantWithUser(db: Db, name: string) {
  const tenant = await db
    .insertInto('tenants')
    .values({ name, created_at: at })
    .returning('id')
    .executeTakeFirstOrThrow();
  const user = await db
    .insertInto('users')
    .values({
      tenant_id: tenant.id,
      email: `someone@${name.toLowerCase()}.sa`,
      name: 'Someone',
      status: 'active',
      created_at: at,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return { tenantId: tenant.id, userId: user.id };
}

let acme: Awaited<ReturnType<typeof tenantWithUser>>;
let globex: Awaited<ReturnType<typeof tenantWithUser>>;

beforeAll(async () => {
  acme = await tenantWithUser(t.deps.db, 'Acme');
  globex = await tenantWithUser(t.deps.db, 'Globex');
});

describe('composite foreign keys', () => {
  it('accepts a role grant for a user of the same tenant', async () => {
    await t.deps.db
      .insertInto('role_grants')
      .values({ tenant_id: acme.tenantId, user_id: acme.userId, role: 'requester', granted_at: at })
      .execute();
  });

  it("refuses a role grant in one tenant for another tenant's user", async () => {
    const crossTenant = t.deps.db
      .insertInto('role_grants')
      .values({ tenant_id: acme.tenantId, user_id: globex.userId, role: 'handler', granted_at: at })
      .execute();
    await expect(crossTenant).rejects.toMatchObject(FOREIGN_KEY_VIOLATION);
  });

  it("refuses a role granted by another tenant's user", async () => {
    const crossTenant = t.deps.db
      .insertInto('role_grants')
      .values({
        tenant_id: acme.tenantId,
        user_id: acme.userId,
        role: 'it_admin',
        granted_by: globex.userId,
        granted_at: at,
      })
      .execute();
    await expect(crossTenant).rejects.toMatchObject(FOREIGN_KEY_VIOLATION);
  });

  it("refuses an audit event whose actor is another tenant's user", async () => {
    const crossTenant = t.deps.db
      .insertInto('audit_events')
      .values({
        tenant_id: acme.tenantId,
        actor_id: globex.userId,
        action: 'role.granted',
        target_type: 'user',
        target_id: acme.userId,
        at,
      })
      .execute();
    await expect(crossTenant).rejects.toMatchObject(FOREIGN_KEY_VIOLATION);
  });

  // The session hook takes the actor's tenant from this row, so a session pairing one tenant with
  // another tenant's user would let that user act inside the first tenant.
  const session = (tenantId: string, userId: string) =>
    t.deps.db
      .insertInto('sessions')
      .values({
        id_hash: randomBytes(32),
        tenant_id: tenantId,
        user_id: userId,
        created_at: at,
        last_seen_at: at,
      })
      .execute();

  it('accepts a session for a user of the same tenant', async () => {
    await session(acme.tenantId, acme.userId);
  });

  it("refuses a session in one tenant for another tenant's user", async () => {
    await expect(session(acme.tenantId, globex.userId)).rejects.toMatchObject(
      FOREIGN_KEY_VIOLATION,
    );
  });
});

describe('system-wide uniqueness', () => {
  it('refuses an email already used in another tenant', async () => {
    const duplicate = t.deps.db
      .insertInto('users')
      .values({
        tenant_id: globex.tenantId,
        email: 'someone@acme.sa',
        status: 'active',
        created_at: at,
      })
      .execute();
    await expect(duplicate).rejects.toMatchObject(UNIQUE_VIOLATION);
  });

  it('refuses a domain already registered by another tenant', async () => {
    await t.deps.db
      .insertInto('email_domains')
      .values({ tenant_id: acme.tenantId, domain: 'acme.sa', created_at: at })
      .execute();
    const duplicate = t.deps.db
      .insertInto('email_domains')
      .values({ tenant_id: globex.tenantId, domain: 'acme.sa', created_at: at })
      .execute();
    await expect(duplicate).rejects.toMatchObject(UNIQUE_VIOLATION);
  });
});

describe('one active GC per tenant', () => {
  it('refuses a second GC in the same tenant, and allows one in another tenant', async () => {
    const second = await t.deps.db
      .insertInto('users')
      .values({
        tenant_id: acme.tenantId,
        email: 'second@acme.sa',
        status: 'active',
        created_at: at,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const grantGc = (tenantId: string, userId: string) =>
      t.deps.db
        .insertInto('role_grants')
        .values({ tenant_id: tenantId, user_id: userId, role: 'gc', granted_at: at })
        .execute();

    await grantGc(acme.tenantId, acme.userId);
    await expect(grantGc(acme.tenantId, second.id)).rejects.toMatchObject(UNIQUE_VIOLATION);
    await grantGc(globex.tenantId, globex.userId);
  });
});

describe('audit events are append-only', () => {
  let eventId: string;

  beforeAll(async () => {
    const event = await t.deps.db
      .insertInto('audit_events')
      .values({
        tenant_id: acme.tenantId,
        actor_id: acme.userId,
        action: 'role.granted',
        target_type: 'user',
        target_id: acme.userId,
        data: { role: 'requester' },
        at,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    eventId = event.id;
  });

  it('refuses an update', async () => {
    const update = t.deps.db
      .updateTable('audit_events')
      .set({ action: 'role.removed' })
      .where('id', '=', eventId)
      .execute();
    await expect(update).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
  });

  it('refuses a delete', async () => {
    const remove = t.deps.db.deleteFrom('audit_events').where('id', '=', eventId).execute();
    await expect(remove).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
  });

  it('refuses a truncate', async () => {
    const truncate = sql`TRUNCATE audit_events`.execute(t.deps.db);
    await expect(truncate).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
  });

  it('still holds the event unchanged', async () => {
    const event = await t.deps.db
      .selectFrom('audit_events')
      .select(['action', 'data'])
      .where('id', '=', eventId)
      .executeTakeFirstOrThrow();
    expect(event).toEqual({ action: 'role.granted', data: { role: 'requester' } });
  });
});
