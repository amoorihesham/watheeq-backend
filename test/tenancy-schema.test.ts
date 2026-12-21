import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';
import { addCalendarDay } from '../src/organization/commands/add-calendar-day.ts';
import { addEmailDomain } from '../src/organization/commands/add-email-domain.ts';
import { removeCalendarDay } from '../src/organization/commands/remove-calendar-day.ts';
import { removeEmailDomain } from '../src/organization/commands/remove-email-domain.ts';
import { updateCalendar } from '../src/organization/commands/update-calendar.ts';
import { updateCalendarDay } from '../src/organization/commands/update-calendar-day.ts';
import { updateSlaPolicy } from '../src/organization/commands/update-sla-policy.ts';
import type { Db } from '../src/platform/db/db.ts';
import { appointGc } from '../src/users/commands/appoint-gc.ts';
import { grantRole } from '../src/users/commands/grant-role.ts';
import { inviteUser } from '../src/users/commands/invite-user.ts';
import { removeRole } from '../src/users/commands/remove-role.ts';
import { testActor } from './support/actors.ts';
import { DEMO_INSTANT, useTestDeps } from './support/deps.ts';
import { addUser, makeTenantWithoutGc } from './support/tenant.ts';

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
        actor_kind: 'user',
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

describe('one outgoing GC per tenant', () => {
  const outgoing = (tenantId: string, userId: string) =>
    t.deps.db
      .insertInto('role_grants')
      .values({
        tenant_id: tenantId,
        user_id: userId,
        role: 'outgoing_gc',
        granted_at: at,
        ends_at: new Date(at.getTime() + 30 * 24 * 3600 * 1000),
      })
      .execute();

  it('refuses a second outgoing GC grant in one tenant', async () => {
    const second = await t.deps.db
      .insertInto('users')
      .values({
        tenant_id: acme.tenantId,
        email: 'later@acme.sa',
        name: 'Later',
        status: 'active',
        created_at: at,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await outgoing(acme.tenantId, acme.userId);
    await expect(outgoing(acme.tenantId, second.id)).rejects.toMatchObject(UNIQUE_VIOLATION);
  });

  it('allows one outgoing GC grant in each of two tenants', async () => {
    await outgoing(globex.tenantId, globex.userId);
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
        actor_kind: 'user',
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

  it('no operation of T4 to T13 changes an earlier event', async () => {
    const tenant = await makeTenantWithoutGc(t.deps);
    const admin = testActor(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']);
    const person = await addUser(t.deps, tenant, 'Appended', 'requester');
    const day = {
      kind: 'holiday' as const,
      label: 'day',
      startDate: '2031-05-04',
      endDate: '2031-05-04',
      hours: null,
    };
    const rows = () =>
      t.deps.db
        .selectFrom('audit_events')
        .selectAll()
        .where('tenant_id', '=', tenant.tenantId)
        .orderBy('id')
        .execute();
    // Each step is one operation of T4 to T13; after it, every earlier row is exactly as it was.
    let domainId = '';
    let dayId = '';
    const steps: (() => Promise<unknown>)[] = [
      async () => {
        domainId = await addEmailDomain(t.deps, admin, { domain: 'schema-proof.sa' });
      },
      () => removeEmailDomain(t.deps, admin, { domainId }),
      () =>
        updateCalendar(t.deps, admin, {
          timezone: 'Asia/Dubai',
          workDays: ['sunday'],
          workingHours: { start: '09:00', end: '15:00' },
        }),
      async () => {
        dayId = await addCalendarDay(t.deps, admin, day);
      },
      () => updateCalendarDay(t.deps, admin, { dayId, ...day, label: 'moved' }),
      () => removeCalendarDay(t.deps, admin, { dayId }),
      () =>
        updateSlaPolicy(t.deps, admin, {
          serviceType: 'legal_opinion',
          priority: 'normal',
          slaWorkingDays: 4,
          noticeWorkingHours: 3,
        }),
      () =>
        inviteUser(t.deps, admin, {
          email: `new@${tenant.domain}`,
          name: 'New',
          roles: ['handler'],
        }),
      () => grantRole(t.deps, admin, person.id, 'handler'),
      () => removeRole(t.deps, admin, person.id, 'handler'),
      () => appointGc(t.deps, admin, tenant.handlerOne.id),
    ];

    let before = await rows();
    for (const step of steps) {
      await step();
      const after = await rows();
      expect(after.length).toBeGreaterThan(before.length);
      for (const earlier of before) {
        expect(after.find((row) => row.id === earlier.id)).toEqual(earlier);
      }
      before = after;
    }
    // Not vacuous: eleven operations left eleven events behind.
    expect(before).toHaveLength(steps.length);
  });
});
