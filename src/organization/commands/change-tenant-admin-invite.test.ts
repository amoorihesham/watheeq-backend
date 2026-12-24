import { beforeEach, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, liveDay, useTestDeps } from '../../../test/support/deps.ts';
import { blockedOrSettled, heldOpen } from '../../../test/support/lock-waiters.ts';
import {
  addActiveOperator,
  clearOperators,
  runWhileActorChanges,
} from '../../../test/support/operators.ts';
import { makeBareTenant, makeTenant } from '../../../test/support/tenant.ts';
import {
  ACCEPT_PASSWORD,
  makeInvitedTenant,
  newestInviteToken,
} from '../../../test/support/tenant-admin-invite.ts';
import {
  deletionDay,
  endDateOnDay,
  endInFlight,
  markDeleted,
  openSuspensionRow,
  setEndsOn,
  suspendInFlight,
} from '../../../test/support/tenant-lifecycle.ts';
import { acceptInvite } from '../../auth/commands/accept-invite.ts';
import { Refusal } from '../../core/refusal.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { changeTenantAdminInvite } from './change-tenant-admin-invite.ts';

const t = useTestDeps();
beforeEach(() => clearOperators(t.ownerUrl));

async function refusal(run: Promise<unknown>) {
  const error = await run.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof Refusal)) throw new Error(`expected a Refusal, got ${String(error)}`);
  return error;
}

const accept = (token: string) =>
  acceptInvite(t.deps, { token, name: 'Layla', password: ACCEPT_PASSWORD, locale: 'en' });

const asOwner = (operatorId: string) => ({ operatorId, role: 'owner' as const });

const userRow = (id: string) =>
  t.deps.db
    .selectFrom('users')
    .select(['email', 'status', 'outside_domains'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();

/** Everything a change can write, so a refusal can be shown to have written nothing. */
async function writesOf(tenantId: string, adminId: string) {
  const count = async (table: 'audit_events' | 'operator_events' | 'outbox_emails') =>
    (await t.deps.db.selectFrom(table).select('id').where('tenant_id', '=', tenantId).execute())
      .length;
  const invitations = await t.deps.db
    .selectFrom('invitations')
    .select(['user_id', 'token_hash'])
    .where('tenant_id', '=', tenantId)
    .execute();
  return JSON.stringify([
    await count('audit_events'),
    await count('operator_events'),
    await count('outbox_emails'),
    invitations.map((i) => [i.user_id, i.token_hash.toString('hex')]),
    await userRow(adminId),
  ]);
}

describe('changeTenantAdminInvite', () => {
  it('moves the unaccepted invite: the person keeps their ID, the old link dies, the new one works', async () => {
    const { tenantId, adminId, domain, operator } = await makeInvitedTenant(t.deps);
    const oldToken = await newestInviteToken(t.deps.db, adminId);

    await changeTenantAdminInvite(t.deps, asOwner(operator.operatorId), tenantId, {
      adminEmail: `New.Admin@${domain}`,
    });

    expect(await userRow(adminId)).toMatchObject({
      email: `new.admin@${domain}`,
      status: 'invited',
      outside_domains: false,
    });
    expect(await refusal(accept(oldToken))).toMatchObject({
      kind: 'bad_request',
      code: 'token_invalid',
    });
    await accept(await newestInviteToken(t.deps.db, adminId));
    expect((await userRow(adminId)).status).toBe('active');
  });

  it('writes user.invite_changed with the ID only, as Watheeq, and the operator event', async () => {
    const { tenantId, adminId, domain, operator } = await makeInvitedTenant(t.deps);

    await changeTenantAdminInvite(t.deps, asOwner(operator.operatorId), tenantId, {
      adminEmail: `moved@${domain}`,
    });

    const [event] = await t.deps.db
      .selectFrom('audit_events')
      .select(['action', 'actor_id', 'actor_kind', 'target_type', 'target_id', 'data'])
      .where('tenant_id', '=', tenantId)
      .where('action', '=', 'user.invite_changed')
      .execute();
    expect(event).toEqual({
      action: 'user.invite_changed',
      actor_id: null,
      actor_kind: 'watheeq',
      target_type: 'user',
      target_id: adminId,
      data: { userId: adminId },
    });
    expect(JSON.stringify(event)).not.toContain('moved@');
    const events = await t.deps.db
      .selectFrom('operator_events')
      .select(['action', 'operator_id', 'target_type', 'target_id', 'data'])
      .where('tenant_id', '=', tenantId)
      .where('action', '=', 'tenant.admin_invite_changed')
      .execute();
    expect(events).toEqual([
      {
        action: 'tenant.admin_invite_changed',
        operator_id: operator.operatorId,
        target_type: 'user',
        target_id: adminId,
        data: {},
      },
    ]);
  });

  it("treats a change to the person's current address as a resend: user.invited and tenant.admin_invite_resent, no change events", async () => {
    const { tenantId, adminId, adminEmail, operator } = await makeInvitedTenant(t.deps);
    const oldToken = await newestInviteToken(t.deps.db, adminId);

    await changeTenantAdminInvite(t.deps, asOwner(operator.operatorId), tenantId, {
      adminEmail: adminEmail.toUpperCase(),
    });

    const actionsOf = async (table: 'audit_events' | 'operator_events') =>
      (
        await t.deps.db
          .selectFrom(table)
          .select('action')
          .where('tenant_id', '=', tenantId)
          .orderBy('id')
          .execute()
      ).map((row) => row.action);
    expect(await actionsOf('audit_events')).toEqual([
      'tenant.created',
      'user.invited',
      'user.invited',
    ]);
    expect(await actionsOf('operator_events')).toEqual([
      'tenant.created',
      'tenant.admin_invite_resent',
    ]);
    expect(await userRow(adminId)).toMatchObject({ email: adminEmail, status: 'invited' });
    expect(await refusal(accept(oldToken))).toMatchObject({ code: 'token_invalid' });
    await accept(await newestInviteToken(t.deps.db, adminId));
  });

  it('queues one email, to the new address only: the unsent one of the old link is dropped', async () => {
    const { tenantId, adminId, domain, operator } = await makeInvitedTenant(t.deps);

    await changeTenantAdminInvite(t.deps, asOwner(operator.operatorId), tenantId, {
      adminEmail: `moved@${domain}`,
    });

    const pending = await t.deps.db
      .selectFrom('outbox_emails')
      .select('link_path')
      .where('user_id', '=', adminId)
      .where('status', '=', 'pending')
      .execute();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.link_path).toContain(await newestInviteToken(t.deps.db, adminId));
  });

  it("treats the address like inviteUser does: outside the domains when no registered domain holds it, 422 on another tenant's domain", async () => {
    const { tenantId, adminId, operator } = await makeInvitedTenant(t.deps);
    const other = await makeTenant(t.deps);
    const before = await writesOf(tenantId, adminId);

    const refused = await refusal(
      changeTenantAdminInvite(t.deps, asOwner(operator.operatorId), tenantId, {
        adminEmail: `someone@${other.domain}`,
      }),
    );
    expect(refused).toMatchObject({
      kind: 'invalid',
      errors: [{ field: 'adminEmail', code: 'domain_not_registered' }],
    });
    expect(await writesOf(tenantId, adminId)).toBe(before);

    await changeTenantAdminInvite(t.deps, asOwner(operator.operatorId), tenantId, {
      adminEmail: 'layla@unregistered-example.sa',
    });
    expect(await userRow(adminId)).toMatchObject({
      email: 'layla@unregistered-example.sa',
      outside_domains: true,
    });
  });

  it('is 422 for an address that breaks the rules, before 409 email_taken, writing nothing', async () => {
    const { tenantId, adminId, operator } = await makeInvitedTenant(t.deps);
    const before = await writesOf(tenantId, adminId);

    const refused = await refusal(
      changeTenantAdminInvite(t.deps, asOwner(operator.operatorId), tenantId, {
        adminEmail: 'not-an-address',
      }),
    );

    expect(refused).toMatchObject({
      kind: 'invalid',
      errors: [{ field: 'adminEmail', code: 'invalid_format' }],
    });
    expect(await writesOf(tenantId, adminId)).toBe(before);
  });

  it('is 409 email_taken for an address that has an account in any tenant, writing nothing', async () => {
    const { tenantId, adminId, operator } = await makeInvitedTenant(t.deps);
    const other = await makeBareTenant(t.deps);
    const taken = await t.deps.db
      .selectFrom('users')
      .select('email')
      .where('id', '=', other.tenantAdmin.id)
      .executeTakeFirstOrThrow();
    const before = await writesOf(tenantId, adminId);

    const refused = await refusal(
      changeTenantAdminInvite(t.deps, asOwner(operator.operatorId), tenantId, {
        adminEmail: taken.email?.toUpperCase() ?? '',
      }),
    );

    expect(refused).toMatchObject({ kind: 'conflict', code: 'email_taken' });
    expect(await writesOf(tenantId, adminId)).toBe(before);
  });

  it('is 409 invite_accepted once accepted, before the address is judged, writing nothing', async () => {
    const { tenantId, adminId, operator } = await makeInvitedTenant(t.deps);
    await accept(await newestInviteToken(t.deps.db, adminId));
    const before = await writesOf(tenantId, adminId);

    const refused = await refusal(
      changeTenantAdminInvite(t.deps, asOwner(operator.operatorId), tenantId, {
        adminEmail: 'not-an-address',
      }),
    );

    expect(refused).toMatchObject({ kind: 'conflict', code: 'invite_accepted' });
    expect(await writesOf(tenantId, adminId)).toBe(before);
  });

  it('is 403 for Billing before anything else, and 404 for no tenant, writing nothing', async () => {
    const { tenantId, adminId, domain } = await makeInvitedTenant(t.deps);
    const billing = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'billing' });
    const support = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });
    const before = await writesOf(tenantId, adminId);

    const forbidden = await refusal(
      changeTenantAdminInvite(
        t.deps,
        { operatorId: billing.operatorId, role: 'billing' },
        tenantId,
        { adminEmail: `x@${domain}` },
      ),
    );
    const missing = await refusal(
      changeTenantAdminInvite(
        t.deps,
        { operatorId: support.operatorId, role: 'support' },
        '00000000-0000-7000-8000-000000000000',
        { adminEmail: `x@${domain}` },
      ),
    );

    expect(forbidden).toMatchObject({ kind: 'forbidden' });
    expect(missing).toMatchObject({ kind: 'not_found' });
    expect(await writesOf(tenantId, adminId)).toBe(before);
  });

  it('refuses a Billing actor before any lock, though the stored row is an Owner (guard: requireOperatorPermission in changeTenantAdminInvite)', async () => {
    const { tenantId, adminId, domain, operator } = await makeInvitedTenant(t.deps);
    const before = await writesOf(tenantId, adminId);

    const refused = await refusal(
      changeTenantAdminInvite(
        t.deps,
        { operatorId: operator.operatorId, role: 'billing' },
        tenantId,
        { adminEmail: `x@${domain}` },
      ),
    );

    expect(refused).toMatchObject({ kind: 'forbidden' });
    expect(await writesOf(tenantId, adminId)).toBe(before);
  });

  it.each([
    ['was erased', { email: null, name: null, erased_at: DEMO_INSTANT }],
    ['is deactivated', { status: 'deactivated', deactivated_at: DEMO_INSTANT }],
  ] as const)(
    'is 404 when the account Watheeq invited %s (guard: the erased and deactivated check of lockTenantAdminInvite)',
    async (_name, change) => {
      const { tenantId, adminId, domain, operator } = await makeInvitedTenant(t.deps);
      await t.deps.db.updateTable('users').set(change).where('id', '=', adminId).execute();
      const before = await writesOf(tenantId, adminId);

      const refused = await refusal(
        changeTenantAdminInvite(t.deps, asOwner(operator.operatorId), tenantId, {
          adminEmail: `late@${domain}`,
        }),
      );

      expect(refused).toMatchObject({ kind: 'not_found' });
      expect(await writesOf(tenantId, adminId)).toBe(before);
    },
  );

  it('is 404 for a tenant Watheeq did not create', async () => {
    const { tenantId } = await makeBareTenant(t.deps);
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });

    const refused = await refusal(
      changeTenantAdminInvite(
        t.deps,
        { operatorId: operator.operatorId, role: 'support' },
        tenantId,
        { adminEmail: 'someone@unregistered-example.sa' },
      ),
    );

    expect(refused).toMatchObject({ kind: 'not_found' });
  });

  it.each([
    ['deactivated', 'unauthenticated'],
    ['moved_to_billing', 'forbidden'],
  ] as const)(
    'refuses a caller %s while the change waits, writing nothing (guard: lockOperatorCaller in changeTenantAdminInvite)',
    async (change, kind) => {
      const { tenantId, adminId, domain } = await makeInvitedTenant(t.deps);
      const before = await writesOf(tenantId, adminId);

      const { where, error } = await runWhileActorChanges(t.deps, change, DEMO_INSTANT, (actor) =>
        changeTenantAdminInvite(t.deps, actor, tenantId, { adminEmail: `late@${domain}` }),
      );

      expect(where).toBe('blocked');
      expect(error).toMatchObject({ kind });
      expect(await writesOf(tenantId, adminId)).toBe(before);
    },
  );

  describe('against another call at the same moment', () => {
    const holdInvitation = (adminId: string) =>
      heldOpen(t.deps.db, (tx) =>
        tx
          .selectFrom('invitations')
          .select('user_id')
          .where('user_id', '=', adminId)
          .forUpdate()
          .execute(),
      );
    const settle = <T>(run: Promise<T>) =>
      run.then(
        () => null,
        (e: unknown) => e,
      );

    it('accept first: the accept succeeds and the change is 409 invite_accepted, the address unmoved (guard: lockInvitedAccount in lockTenantAdminInvite)', async () => {
      const { tenantId, adminId, adminEmail, domain, operator } = await makeInvitedTenant(t.deps);
      const token = await newestInviteToken(t.deps.db, adminId);
      const holder = await holdInvitation(adminId);

      const accepting = settle(accept(token));
      expect(await blockedOrSettled(t.deps.db, 1, accepting)).toBe('blocked');
      const changing = settle(
        changeTenantAdminInvite(t.deps, asOwner(operator.operatorId), tenantId, {
          adminEmail: `late@${domain}`,
        }),
      );
      expect(await blockedOrSettled(t.deps.db, 2, changing)).toBe('blocked');
      holder.release();
      await holder.done;

      expect(await accepting).toBeNull();
      expect(await changing).toMatchObject({ code: 'invite_accepted' });
      expect(await userRow(adminId)).toMatchObject({ email: adminEmail, status: 'active' });
    });

    it('change first: the change kills the link and the accept fails with token_invalid', async () => {
      const { tenantId, adminId, domain, operator } = await makeInvitedTenant(t.deps);
      const token = await newestInviteToken(t.deps.db, adminId);
      const holder = await holdInvitation(adminId);

      const changing = settle(
        changeTenantAdminInvite(t.deps, asOwner(operator.operatorId), tenantId, {
          adminEmail: `first@${domain}`,
        }),
      );
      expect(await blockedOrSettled(t.deps.db, 1, changing)).toBe('blocked');
      const accepting = settle(accept(token));
      expect(await blockedOrSettled(t.deps.db, 2, accepting)).toBe('blocked');
      holder.release();
      await holder.done;

      expect(await changing).toBeNull();
      expect(await accepting).toMatchObject({ code: 'token_invalid' });
      expect((await userRow(adminId)).status).toBe('invited');
    });

    it('two changes at once end with one address, one live link for it, and one email waiting (guard: cancelPendingInviteEmails in changeTenantAdminInvite)', async () => {
      const { tenantId, adminId, domain, operator } = await makeInvitedTenant(t.deps);
      const second = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });
      const holder = await heldOpen(t.deps.db, (tx) =>
        tx.selectFrom('users').select('id').where('id', '=', adminId).forNoKeyUpdate().execute(),
      );

      const racing = Promise.all([
        settle(
          changeTenantAdminInvite(t.deps, asOwner(operator.operatorId), tenantId, {
            adminEmail: `one@${domain}`,
          }),
        ),
        settle(
          changeTenantAdminInvite(
            t.deps,
            { operatorId: second.operatorId, role: 'support' },
            tenantId,
            { adminEmail: `two@${domain}` },
          ),
        ),
      ]);
      expect(await blockedOrSettled(t.deps.db, 2, racing)).toBe('blocked');
      holder.release();
      await holder.done;

      expect(await racing).toEqual([null, null]);
      const { email } = await userRow(adminId);
      expect([`one@${domain}`, `two@${domain}`]).toContain(email);
      const pending = await t.deps.db
        .selectFrom('outbox_emails')
        .select('link_path')
        .where('user_id', '=', adminId)
        .where('status', '=', 'pending')
        .execute();
      expect(pending).toHaveLength(1);
      const token = await newestInviteToken(t.deps.db, adminId);
      expect(pending[0]?.link_path).toContain(token);
      await accept(token);
      expect(await userRow(adminId)).toMatchObject({ email, status: 'active' });
      const events = await t.deps.db
        .selectFrom('audit_events')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('action', '=', 'user.invite_changed')
        .execute();
      expect(events).toHaveLength(2);
    });
  });
});

describe('changeTenantAdminInvite on a tenant that cannot accept', () => {
  // End dates are the database's own day: the database judges deleting on its date, not the app's.
  const cases = [
    [
      'suspended',
      'tenant_suspended',
      (id: string) => openSuspensionRow(t.deps.db, id, DEMO_INSTANT),
    ],
    [
      'ended and read-only',
      'tenant_ended',
      (id: string, today: string) => setEndsOn(t.ownerDb, id, today),
    ],
    [
      'suspended and ended',
      'tenant_ended',
      async (id: string, today: string) => {
        await openSuspensionRow(t.deps.db, id, DEMO_INSTANT);
        await setEndsOn(t.ownerDb, id, today);
      },
    ],
    [
      'deleting',
      'invalid_transition',
      (id: string, today: string) => setEndsOn(t.ownerDb, id, endDateOnDay(today, deletionDay)),
    ],
    [
      'deleted',
      'invalid_transition',
      async (id: string, today: string) => {
        await setEndsOn(t.ownerDb, id, endDateOnDay(today, deletionDay + 12));
        await markDeleted(t.deps.db, id, DEMO_INSTANT);
      },
    ],
  ] as const;

  it.each(cases)(
    'is 409 when the tenant is %s, writing nothing and leaving the old link alive (guard: requireTenantCanAcceptInvite in changeTenantAdminInvite)',
    async (_state, code, put) => {
      const { tenantId, adminId, domain, operator } = await makeInvitedTenant(t.deps);
      const token = await newestInviteToken(t.deps.db, adminId);
      const day = await liveDay(t.deps.db);
      const deps = { ...t.deps, now: fixedNow(day.instant) };
      await put(tenantId, day.date);
      const before = await writesOf(tenantId, adminId);

      const refused = await refusal(
        changeTenantAdminInvite(deps, asOwner(operator.operatorId), tenantId, {
          adminEmail: `moved@${domain}`,
        }),
      );

      expect(refused).toMatchObject({ kind: 'conflict', code });
      expect(await writesOf(tenantId, adminId)).toBe(before);
      expect(token).toBe(await newestInviteToken(t.deps.db, adminId));
    },
  );

  it('waits for a suspension in flight and then refuses (guard: lockTenantRowShared in requireTenantCanAcceptInvite)', async () => {
    const { tenantId, adminId, operator, domain } = await makeInvitedTenant(t.deps);
    const suspension = await suspendInFlight(t.deps, tenantId);

    const running = changeTenantAdminInvite(t.deps, asOwner(operator.operatorId), tenantId, {
      adminEmail: `moved@${domain}`,
    }).then(
      () => null,
      (e: unknown) => e,
    );
    // The suspend and the change both wait: the change on the tenant row the suspend holds.
    const where = await blockedOrSettled(t.deps.db, 2, running);
    await suspension.finish();

    expect(where).toBe('blocked');
    expect(await running).toMatchObject({ kind: 'conflict', code: 'tenant_suspended' });
    expect((await userRow(adminId)).status).toBe('invited');
  });

  it('waits for an end in flight and then refuses with tenant_ended (guard: lockTenantRowShared in requireTenantCanAcceptInvite, against a real setTenantEndDate)', async () => {
    const { tenantId, adminId, operator, domain } = await makeInvitedTenant(t.deps);
    // The end date is today by the database's clock, so the app clock is pinned to that day too.
    const deps = { ...t.deps, now: fixedNow((await liveDay(t.deps.db)).instant) };
    const ending = await endInFlight(deps, tenantId);

    const running = changeTenantAdminInvite(deps, asOwner(operator.operatorId), tenantId, {
      adminEmail: `moved@${domain}`,
    }).then(
      () => null,
      (e: unknown) => e,
    );
    // The set has paused before committing; the command waits on the tenant row it holds.
    const where = await blockedOrSettled(t.deps.db, 1, running);
    await ending.finish();

    expect(where).toBe('blocked');
    expect(await running).toMatchObject({ kind: 'conflict', code: 'tenant_ended' });
    expect((await userRow(adminId)).status).toBe('invited');
  });
});
