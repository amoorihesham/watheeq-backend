import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import {
  blockedOrSettled,
  heldOpen,
  waitForLockWaiters,
} from '../../../test/support/lock-waiters.ts';
import { addUser, makeTenant, makeTenantWithoutSection } from '../../../test/support/tenant.ts';
import { Refusal } from '../../core/refusal.ts';
import { appointGc } from './appoint-gc.ts';
import { endOutgoingGc } from './end-outgoing-gc.ts';
import { grantRole } from './grant-role.ts';

const t = useTestDeps();
let tenant: Awaited<ReturnType<typeof makeTenant>>;
let itAdmin: Awaited<ReturnType<typeof addUser>>;

beforeAll(async () => {
  tenant = await makeTenant(t.deps);
  itAdmin = await addUser(t.deps, tenant, 'Hind', 'it_admin');
});

const gc = () => testActor(tenant.tenantId, tenant.gc.id, ['gc']);
const tenantAdmin = () => testActor(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']);
const itAdminActor = () => testActor(tenant.tenantId, itAdmin.id, ['it_admin']);

/** A fresh active requester, so each test grants to its own person. */
const person = () => addUser(t.deps, tenant, `P${randomUUID().slice(0, 8)}`, 'requester');

const refusalOf = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Refusal);
  return error as Refusal;
};

/** The user's roles, sorted by name here, since the database sorts an enum by its declaration. */
const rolesOf = async (userId: string) =>
  (await t.deps.db.selectFrom('role_grants').select('role').where('user_id', '=', userId).execute())
    .map((r) => r.role)
    .sort();

const eventsOf = (userId: string) =>
  t.deps.db
    .selectFrom('audit_events')
    .select(['action', 'actor_id', 'target_type', 'data'])
    .where('tenant_id', '=', tenant.tenantId)
    .where('target_id', '=', userId)
    .orderBy('at')
    .orderBy('id')
    .execute();

const gcAlerts = async () => ({
  notifications: await t.deps.db
    .selectFrom('notifications')
    .select('kind')
    .where('user_id', '=', tenant.gc.id)
    .where('kind', '=', 'role_granted_by_other')
    .execute(),
  emails: await t.deps.db
    .selectFrom('outbox_emails')
    .select(['template', 'link_path'])
    .where('user_id', '=', tenant.gc.id)
    .where('template', '=', 'role_granted_by_other')
    .execute(),
});

describe('grantRole', () => {
  it('grants a role, recording who gave it and one role.granted event', async () => {
    const sara = await person();

    await grantRole(t.deps, gc(), sara.id, 'handler');

    expect(await rolesOf(sara.id)).toEqual(['handler', 'requester']);
    const grant = await t.deps.db
      .selectFrom('role_grants')
      .select('granted_by')
      .where('user_id', '=', sara.id)
      .where('role', '=', 'handler')
      .executeTakeFirstOrThrow();
    expect(grant.granted_by).toBe(tenant.gc.id);
    expect(await eventsOf(sara.id)).toEqual([
      {
        action: 'role.granted',
        actor_id: tenant.gc.id,
        target_type: 'user',
        data: { userId: sara.id, role: 'handler' },
      },
    ]);
  });

  it('writes one event and no second alert when a held role is granted twice', async () => {
    const sara = await person();
    const before = (await gcAlerts()).notifications.length;

    await grantRole(t.deps, tenantAdmin(), sara.id, 'handler');
    await grantRole(t.deps, tenantAdmin(), sara.id, 'handler');

    expect(await eventsOf(sara.id)).toHaveLength(1);
    expect((await gcAlerts()).notifications.length - before).toBe(1);
  });

  it('tells the GC once, in-app and by email, when a Tenant-Admin grants themselves handler (FR-R7)', async () => {
    const admin = await addUser(t.deps, tenant, `Adm${randomUUID().slice(0, 6)}`, 'tenant_admin');
    const before = await gcAlerts();

    await grantRole(
      t.deps,
      testActor(tenant.tenantId, admin.id, ['tenant_admin']),
      admin.id,
      'handler',
    );

    const after = await gcAlerts();
    expect(after.notifications.length - before.notifications.length).toBe(1);
    expect(after.emails.length - before.emails.length).toBe(1);
    expect(after.emails.at(-1)?.link_path).toBe('/team');
  });

  it('alerts the GC for section_manager from a Tenant-Admin, and for no other role', async () => {
    const sara = await person();
    const before = (await gcAlerts()).notifications.length;

    await grantRole(t.deps, tenantAdmin(), sara.id, 'section_manager');
    await grantRole(t.deps, tenantAdmin(), sara.id, 'it_admin');
    await grantRole(t.deps, gc(), (await person()).id, 'requester');

    expect((await gcAlerts()).notifications.length - before).toBe(1);
  });

  it('alerts nobody when the GC grants a handler', async () => {
    const sara = await person();
    const before = await gcAlerts();

    await grantRole(t.deps, gc(), sara.id, 'handler');

    expect(await gcAlerts()).toEqual(before);
  });

  it('alerts nobody when the tenant has no GC', async () => {
    const bare = await makeTenant(t.deps);
    await t.deps.db
      .deleteFrom('role_grants')
      .where('tenant_id', '=', bare.tenantId)
      .where('role', '=', 'gc')
      .execute();
    const sara = await addUser(t.deps, bare, 'Sara', 'requester');

    await grantRole(
      t.deps,
      testActor(bare.tenantId, bare.tenantAdmin.id, ['tenant_admin']),
      sara.id,
      'handler',
    );

    const alerts = await t.deps.db
      .selectFrom('notifications')
      .select('id')
      .where('tenant_id', '=', bare.tenantId)
      .where('kind', '=', 'role_granted_by_other')
      .execute();
    expect(alerts).toEqual([]);
  });

  // Hand-written: the contract's table on the `users` tag, by role given and by who gives it.
  it.each([
    ['gc', 'handler', true],
    ['gc', 'section_manager', true],
    ['gc', 'requester', true],
    ['gc', 'it_admin', false],
    ['gc', 'tenant_admin', false],
    ['tenant_admin', 'it_admin', true],
    ['tenant_admin', 'tenant_admin', true],
    ['it_admin', 'requester', true],
    ['it_admin', 'handler', false],
    ['it_admin', 'it_admin', false],
    ['handler', 'requester', false],
  ] as const)('%s granting %s: allowed is %s', async (holder, role, allowed) => {
    const sara = await person();
    const actors = {
      gc: gc(),
      tenant_admin: tenantAdmin(),
      it_admin: itAdminActor(),
      handler: testActor(tenant.tenantId, tenant.handlerOne.id, ['handler']),
    };

    const run = grantRole(t.deps, actors[holder], sara.id, role);

    if (allowed) {
      await run;
      expect(await rolesOf(sara.id)).toContain(role);
    } else {
      expect((await refusalOf(run)).kind).toBe('forbidden');
      expect(await rolesOf(sara.id)).toEqual(['requester']);
      expect(await eventsOf(sara.id)).toEqual([]);
    }
  });

  it('refuses gc and outgoing_gc to everyone, since appointGc alone gives them', async () => {
    const sara = await person();

    for (const role of ['gc', 'outgoing_gc'] as const) {
      expect((await refusalOf(grantRole(t.deps, tenantAdmin(), sara.id, role))).kind).toBe(
        'forbidden',
      );
    }
    expect(await rolesOf(sara.id)).toEqual(['requester']);
  });

  it("answers 404 for another tenant's user and changes nothing", async () => {
    const other = await makeTenant(t.deps);

    const refusal = await refusalOf(grantRole(t.deps, gc(), other.handlerOne.id, 'requester'));

    expect(refusal.kind).toBe('not_found');
    expect(await eventsOf(other.handlerOne.id)).toEqual([]);
  });

  it('answers 409 invalid_transition for a deactivated user', async () => {
    const sara = await person();
    await t.deps.db
      .updateTable('users')
      .set({ status: 'deactivated', deactivated_at: DEMO_INSTANT })
      .where('id', '=', sara.id)
      .execute();

    const refusal = await refusalOf(grantRole(t.deps, gc(), sara.id, 'handler'));

    expect([refusal.kind, refusal.code]).toEqual(['conflict', 'invalid_transition']);
    expect(await rolesOf(sara.id)).toEqual(['requester']);
  });

  it('answers 409 invalid_transition for an erased user', async () => {
    const sara = await person();
    await t.deps.db
      .updateTable('users')
      .set({ name: null, email: null, password_hash: null, erased_at: DEMO_INSTANT })
      .where('id', '=', sara.id)
      .execute();

    const refusal = await refusalOf(grantRole(t.deps, gc(), sara.id, 'handler'));

    expect([refusal.kind, refusal.code]).toEqual(['conflict', 'invalid_transition']);
  });

  it.each(['invited', 'prepared', 'pending_verification'] as const)(
    'grants a role to a %s user, who gets it when sign-up ends',
    async (status) => {
      const sara = await person();
      await t.deps.db
        .updateTable('users')
        .set({ status, password_hash: null })
        .where('id', '=', sara.id)
        .execute();

      await grantRole(t.deps, gc(), sara.id, 'handler');

      expect(await rolesOf(sara.id)).toEqual(['handler', 'requester']);
    },
  );

  it('refuses when deactivation commits first, because the user row is locked FOR UPDATE', async () => {
    const sara = await person();
    // Another transaction is deactivating Sara: it holds her row until `release`.
    const deactivation = await heldOpen(t.deps.db, (tx) =>
      tx
        .updateTable('users')
        .set({ status: 'deactivated', deactivated_at: DEMO_INSTANT })
        .where('id', '=', sara.id)
        .execute(),
    );

    const grant = grantRole(t.deps, gc(), sara.id, 'handler').then(
      () => null,
      (e: unknown) => e,
    );
    // The grant must be waiting on Sara's row, not finished: an unlocked read would not wait.
    const first = await Promise.race([
      waitForLockWaiters(t.deps.db, 1).then(() => 'waiting'),
      grant.then(() => 'finished'),
    ]);
    deactivation.release();
    await deactivation.done;
    expect(first).toBe('waiting');

    const error = await grant;
    expect(error).toBeInstanceOf(Refusal);
    expect((error as Refusal).code).toBe('invalid_transition');
    expect(await rolesOf(sara.id)).toEqual(['requester']);
  });
});

/** The Postgres code (such as 40P01) or message of a rejected result, null for a fulfilled one. */
const failureOf = (r: PromiseSettledResult<unknown> | undefined) =>
  r?.status === 'rejected' ? ((r.reason as { code?: string }).code ?? String(r.reason)) : null;

describe('grantRole, two Tenant-Admins granting each other at once (FOR NO KEY UPDATE, users/queries.ts)', () => {
  it('both succeed: the grant row and event of each point at the other, who holds the row', async () => {
    // Each grant locks its target's user row, then writes `granted_by` and the audit actor, which
    // ask for a share of the other admin's row. With `FOR UPDATE` that is a circle (40P01); the
    // window is short, so the pair is raced several times, each on two fresh users.
    for (let round = 0; round < 12; round++) {
      const ana = await person();
      const bader = await person();
      const asAna = testActor(tenant.tenantId, ana.id, ['tenant_admin']);
      const asBader = testActor(tenant.tenantId, bader.id, ['tenant_admin']);

      const outcomes = await Promise.allSettled([
        grantRole(t.deps, asAna, bader.id, 'handler'),
        grantRole(t.deps, asBader, ana.id, 'handler'),
      ]);

      expect(outcomes.map(failureOf)).toEqual([null, null]);
      expect(await rolesOf(ana.id)).toEqual(['handler', 'requester']);
      expect(await rolesOf(bader.id)).toEqual(['handler', 'requester']);
    }
  });
});

describe('grantRole to an outgoing GC (Q14, FR-8.9)', () => {
  /** Huda, GC and Tenant-Admin, replaced by Khalid: she is the outgoing GC for a month. */
  async function handedOver() {
    const tn = await makeTenantWithoutSection(t.deps);
    const huda = tn.gc;
    await t.deps.db
      .insertInto('role_grants')
      .values({
        tenant_id: tn.tenantId,
        user_id: huda.id,
        role: 'tenant_admin',
        granted_at: DEMO_INSTANT,
      })
      .onConflict((oc) => oc.doNothing())
      .execute();
    const khalid = await addUser(t.deps, tn, 'Khalid', 'requester');
    const admin = testActor(tn.tenantId, tn.tenantAdmin.id, ['tenant_admin']);
    await appointGc(t.deps, admin, khalid.id);
    return { tn, huda, khalid, admin };
  }

  /** Everything a refused grant must leave alone: her roles, her events, the new GC's alerts. */
  const traces = async (tn: { tenantId: string }, userId: string, gcId: string) => ({
    roles: await rolesOf(userId),
    events: await t.deps.db
      .selectFrom('audit_events')
      .select('id')
      .where('tenant_id', '=', tn.tenantId)
      .where('action', '=', 'role.granted')
      .execute(),
    alerts: await t.deps.db
      .selectFrom('notifications')
      .select('id')
      .where('user_id', '=', gcId)
      .where('kind', '=', 'role_granted_by_other')
      .execute(),
    emails: await t.deps.db
      .selectFrom('outbox_emails')
      .select('id')
      .where('user_id', '=', gcId)
      .where('template', '=', 'role_granted_by_other')
      .execute(),
  });

  // Guard: the `hasLiveOutgoingGcGrant` check in grant-role.ts.
  it('refuses 403 Huda granting herself handler, and writes nothing', async () => {
    const { tn, huda, khalid } = await handedOver();
    const before = await traces(tn, huda.id, khalid.id);

    for (const role of ['handler', 'section_manager'] as const) {
      const error = await refusalOf(
        grantRole(
          t.deps,
          testActor(tn.tenantId, huda.id, ['outgoing_gc', 'tenant_admin']),
          huda.id,
          role,
        ),
      );
      expect(error.kind).toBe('forbidden');
    }

    expect(await traces(tn, huda.id, khalid.id)).toEqual(before);
    expect(before.roles).not.toContain('handler');
  });

  it('refuses 403 another Tenant-Admin granting her handler, and writes nothing', async () => {
    const { tn, huda, khalid, admin } = await handedOver();
    const before = await traces(tn, huda.id, khalid.id);

    expect((await refusalOf(grantRole(t.deps, admin, huda.id, 'handler'))).kind).toBe('forbidden');
    expect(
      (
        await refusalOf(
          grantRole(t.deps, testActor(tn.tenantId, khalid.id, ['gc']), huda.id, 'section_manager'),
        )
      ).kind,
    ).toBe('forbidden');

    expect(await traces(tn, huda.id, khalid.id)).toEqual(before);
  });

  it('still lets her be given a role that is no working role', async () => {
    const { huda, admin } = await handedOver();

    await grantRole(t.deps, admin, huda.id, 'it_admin');

    expect(await rolesOf(huda.id)).toContain('it_admin');
  });

  it('allows the grant once her month is ended', async () => {
    const { huda, admin } = await handedOver();

    await endOutgoingGc(t.deps, admin);
    await grantRole(t.deps, admin, huda.id, 'handler');

    expect(await rolesOf(huda.id)).toContain('handler');
  });

  it('allows the grant once her month has passed, without ending it', async () => {
    const { huda, admin } = await handedOver();
    const later = { ...t.deps, now: () => new Date(DEMO_INSTANT.getTime() + 32 * 86_400_000) };

    await grantRole(later, admin, huda.id, 'handler');

    expect(await rolesOf(huda.id)).toContain('handler');
  });

  // Guard: `lockUserForRoleChange` in grant-role.ts. Khalid's row is held, so the real handover
  // holds Huda's row (the lower ID) and waits; the grant must queue on her row, not read past it.
  it('waits for a handover holding her row, then refuses 403 and writes nothing', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const huda = tn.gc;
    const khalid = await addUser(t.deps, tn, 'Khalid', 'requester');
    expect(huda.id < khalid.id).toBe(true);
    const admin = testActor(tn.tenantId, tn.tenantAdmin.id, ['tenant_admin']);
    const holder = await heldOpen(t.deps.db, (tx) =>
      sql`select 1 from users where id = ${khalid.id} for no key update`.execute(tx),
    );
    const appointing = Promise.allSettled([appointGc(t.deps, admin, khalid.id)]);
    await waitForLockWaiters(t.deps.db, 1);

    const granting = Promise.allSettled([grantRole(t.deps, admin, huda.id, 'handler')]);
    const first = await blockedOrSettled(t.deps.db, 2, granting);
    holder.release();
    await holder.done;
    const [appointed] = await appointing;
    const [granted] = await granting;

    expect(first).toBe('blocked');
    expect(appointed?.status).toBe('fulfilled');
    expect(granted?.status === 'rejected' && granted.reason).toMatchObject({ kind: 'forbidden' });
    // The handover itself changes her roles, so only what the grant writes is compared.
    const after = await traces(tn, huda.id, khalid.id);
    expect([after.events, after.alerts, after.emails]).toEqual([[], [], []]);
    expect(await rolesOf(huda.id)).not.toContain('handler');
  });
});
