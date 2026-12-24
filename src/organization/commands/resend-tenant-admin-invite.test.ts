import { beforeEach, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, liveDay, useTestDeps } from '../../../test/support/deps.ts';
import { blockedOrSettled, heldOpen } from '../../../test/support/lock-waiters.ts';
import {
  addActiveOperator,
  clearOperators,
  runWhileActorChanges,
} from '../../../test/support/operators.ts';
import { makeBareTenant } from '../../../test/support/tenant.ts';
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
import { resendTenantAdminInvite } from './resend-tenant-admin-invite.ts';

const asOwner = (operatorId: string) => ({ operatorId, role: 'owner' as const });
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

async function writesOf(tenantId: string) {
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
  ]);
}

const inviteEvents = (tenantId: string) =>
  t.deps.db
    .selectFrom('audit_events')
    .select(['action', 'actor_id', 'actor_kind', 'target_type', 'target_id', 'data'])
    .where('tenant_id', '=', tenantId)
    .where('action', '=', 'user.invited')
    .orderBy('id')
    .execute();

describe('resendTenantAdminInvite', () => {
  it('sends a new link to the same address, kills the old one, and writes both records', async () => {
    const { tenantId, adminId, operator } = await makeInvitedTenant(t.deps);
    const oldToken = await newestInviteToken(t.deps.db, adminId);

    await resendTenantAdminInvite(
      t.deps,
      { operatorId: operator.operatorId, role: 'owner' },
      tenantId,
    );

    const newToken = await newestInviteToken(t.deps.db, adminId);
    expect(newToken).not.toBe(oldToken);
    expect(await refusal(accept(oldToken))).toMatchObject({
      kind: 'bad_request',
      code: 'token_invalid',
    });
    await accept(newToken);
    const status = await t.deps.db
      .selectFrom('users')
      .select('status')
      .where('id', '=', adminId)
      .executeTakeFirstOrThrow();
    expect(status.status).toBe('active');

    const [first, again] = await inviteEvents(tenantId);
    expect(first?.target_id).toBe(adminId);
    expect(again).toEqual({
      action: 'user.invited',
      actor_id: null,
      actor_kind: 'watheeq',
      target_type: 'user',
      target_id: adminId,
      data: { userId: adminId, roles: ['tenant_admin'], outsideDomains: false },
    });
    const events = await t.deps.db
      .selectFrom('operator_events')
      .select(['action', 'operator_id', 'target_type', 'target_id', 'data'])
      .where('tenant_id', '=', tenantId)
      .where('action', '=', 'tenant.admin_invite_resent')
      .execute();
    expect(events).toEqual([
      {
        action: 'tenant.admin_invite_resent',
        operator_id: operator.operatorId,
        target_type: 'user',
        target_id: adminId,
        data: {},
      },
    ]);
  });

  it('works again after the link expired and was purged', async () => {
    const { tenantId, adminId, operator } = await makeInvitedTenant(t.deps);
    await t.deps.db.deleteFrom('invitations').where('user_id', '=', adminId).execute();

    await resendTenantAdminInvite(
      t.deps,
      { operatorId: operator.operatorId, role: 'owner' },
      tenantId,
    );

    await accept(await newestInviteToken(t.deps.db, adminId));
  });

  it('still works when the app clock is behind the stored link, so skew cannot make it fail', async () => {
    const ahead = { ...t.deps, now: fixedNow(new Date(DEMO_INSTANT.getTime() + 3_600_000)) };
    const { tenantId, adminId, operator } = await makeInvitedTenant(ahead);

    await resendTenantAdminInvite(
      t.deps,
      { operatorId: operator.operatorId, role: 'owner' },
      tenantId,
    );

    await accept(await newestInviteToken(t.deps.db, adminId));
  });

  it('drops the unsent email of the dead link, so one email waits', async () => {
    const { tenantId, adminId, operator } = await makeInvitedTenant(t.deps);

    await resendTenantAdminInvite(
      t.deps,
      { operatorId: operator.operatorId, role: 'owner' },
      tenantId,
    );

    const pending = await t.deps.db
      .selectFrom('outbox_emails')
      .select('id')
      .where('user_id', '=', adminId)
      .where('status', '=', 'pending')
      .execute();
    expect(pending).toHaveLength(1);
  });

  it('is 409 invite_accepted once the invite is accepted, writing nothing', async () => {
    const { tenantId, adminId, operator } = await makeInvitedTenant(t.deps);
    await accept(await newestInviteToken(t.deps.db, adminId));
    const before = await writesOf(tenantId);

    const refused = await refusal(
      resendTenantAdminInvite(t.deps, { operatorId: operator.operatorId, role: 'owner' }, tenantId),
    );

    expect(refused).toMatchObject({ kind: 'conflict', code: 'invite_accepted' });
    expect(await writesOf(tenantId)).toBe(before);
  });

  it('is 404 for a tenant Watheeq did not create, whose Tenant-Admin it never invited', async () => {
    const { tenantId } = await makeBareTenant(t.deps);
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });

    const refused = await refusal(
      resendTenantAdminInvite(
        t.deps,
        { operatorId: operator.operatorId, role: 'support' },
        tenantId,
      ),
    );

    expect(refused).toMatchObject({ kind: 'not_found' });
  });

  it('is 403 for Billing and 404 for no tenant, writing nothing', async () => {
    const { tenantId } = await makeInvitedTenant(t.deps);
    const billing = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'billing' });
    const support = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });
    const before = await writesOf(tenantId);

    const forbidden = await refusal(
      resendTenantAdminInvite(
        t.deps,
        { operatorId: billing.operatorId, role: 'billing' },
        tenantId,
      ),
    );
    const missing = await refusal(
      resendTenantAdminInvite(
        t.deps,
        { operatorId: support.operatorId, role: 'support' },
        '00000000-0000-7000-8000-000000000000',
      ),
    );

    expect(forbidden).toMatchObject({ kind: 'forbidden' });
    expect(missing).toMatchObject({ kind: 'not_found' });
    expect(await writesOf(tenantId)).toBe(before);
  });

  it('refuses a Billing actor before any lock, though the stored row is an Owner (guard: requireOperatorPermission in resendTenantAdminInvite)', async () => {
    const { tenantId, operator } = await makeInvitedTenant(t.deps);
    const before = await writesOf(tenantId);

    const refused = await refusal(
      resendTenantAdminInvite(
        t.deps,
        { operatorId: operator.operatorId, role: 'billing' },
        tenantId,
      ),
    );

    expect(refused).toMatchObject({ kind: 'forbidden' });
    expect(await writesOf(tenantId)).toBe(before);
  });

  it.each([
    ['was erased', { email: null, name: null, erased_at: DEMO_INSTANT }],
    ['is deactivated', { status: 'deactivated', deactivated_at: DEMO_INSTANT }],
  ] as const)(
    'is 404 when the account Watheeq invited %s (guard: the erased and deactivated check of lockTenantAdminInvite)',
    async (_name, change) => {
      const { tenantId, adminId, operator } = await makeInvitedTenant(t.deps);
      await t.deps.db.updateTable('users').set(change).where('id', '=', adminId).execute();
      const before = await writesOf(tenantId);

      const refused = await refusal(
        resendTenantAdminInvite(t.deps, asOwner(operator.operatorId), tenantId),
      );

      expect(refused).toMatchObject({ kind: 'not_found' });
      expect(await writesOf(tenantId)).toBe(before);
    },
  );

  it.each([
    ['deactivated', 'unauthenticated'],
    ['moved_to_billing', 'forbidden'],
  ] as const)(
    'refuses a caller %s while the resend waits, writing nothing (guard: lockOperatorCaller in resendTenantAdminInvite)',
    async (change, kind) => {
      const { tenantId } = await makeInvitedTenant(t.deps);
      const before = await writesOf(tenantId);

      const { where, error } = await runWhileActorChanges(t.deps, change, DEMO_INSTANT, (actor) =>
        resendTenantAdminInvite(t.deps, actor, tenantId),
      );

      expect(where).toBe('blocked');
      expect(error).toMatchObject({ kind });
      expect(await writesOf(tenantId)).toBe(before);
    },
  );

  describe('against the Tenant-Admin accepting the old link at the same moment', () => {
    /** Holds the Tenant-Admin's invitation row, so each side waits on it with its own locks held. */
    const holdInvitation = (adminId: string) =>
      heldOpen(t.deps.db, (tx) =>
        tx
          .selectFrom('invitations')
          .select('user_id')
          .where('user_id', '=', adminId)
          .forUpdate()
          .execute(),
      );

    it('accept first: the accept succeeds and the resend is 409 invite_accepted (guard: lockInvitedAccount in lockTenantAdminInvite)', async () => {
      const { tenantId, adminId, operator } = await makeInvitedTenant(t.deps);
      const token = await newestInviteToken(t.deps.db, adminId);
      const holder = await holdInvitation(adminId);

      const accepting = accept(token).then(
        () => null,
        (e: unknown) => e,
      );
      expect(await blockedOrSettled(t.deps.db, 1, accepting)).toBe('blocked');
      const resending = resendTenantAdminInvite(
        t.deps,
        { operatorId: operator.operatorId, role: 'owner' },
        tenantId,
      ).then(
        () => null,
        (e: unknown) => e,
      );
      expect(await blockedOrSettled(t.deps.db, 2, resending)).toBe('blocked');
      holder.release();
      await holder.done;

      expect(await accepting).toBeNull();
      expect(await resending).toMatchObject({ code: 'invite_accepted' });
      const live = await t.deps.db
        .selectFrom('invitations')
        .select('user_id')
        .where('user_id', '=', adminId)
        .execute();
      expect(live).toEqual([]);
      expect(await inviteEvents(tenantId)).toHaveLength(1);
    });

    it('resend first: the resend kills the link and the accept fails with token_invalid', async () => {
      const { tenantId, adminId, operator } = await makeInvitedTenant(t.deps);
      const token = await newestInviteToken(t.deps.db, adminId);
      const holder = await holdInvitation(adminId);

      const resending = resendTenantAdminInvite(
        t.deps,
        { operatorId: operator.operatorId, role: 'owner' },
        tenantId,
      ).then(
        () => null,
        (e: unknown) => e,
      );
      expect(await blockedOrSettled(t.deps.db, 1, resending)).toBe('blocked');
      const accepting = accept(token).then(
        () => null,
        (e: unknown) => e,
      );
      expect(await blockedOrSettled(t.deps.db, 2, accepting)).toBe('blocked');
      holder.release();
      await holder.done;

      expect(await resending).toBeNull();
      expect(await accepting).toMatchObject({ code: 'token_invalid' });
      await accept(await newestInviteToken(t.deps.db, adminId));
    });
  });
});

describe('resendTenantAdminInvite on a tenant that cannot accept', () => {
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
    'is 409 when the tenant is %s, writing nothing and leaving the old link alive (guard: requireTenantCanAcceptInvite in resendTenantAdminInvite)',
    async (_state, code, put) => {
      const { tenantId, adminId, operator } = await makeInvitedTenant(t.deps);
      const token = await newestInviteToken(t.deps.db, adminId);
      const day = await liveDay(t.deps.db);
      const deps = { ...t.deps, now: fixedNow(day.instant) };
      await put(tenantId, day.date);
      const before = await writesOf(tenantId);

      const refused = await refusal(
        resendTenantAdminInvite(deps, { operatorId: operator.operatorId, role: 'owner' }, tenantId),
      );

      expect(refused).toMatchObject({ kind: 'conflict', code });
      expect(await writesOf(tenantId)).toBe(before);
      expect(token).toBe(await newestInviteToken(t.deps.db, adminId));
    },
  );

  it('waits for a suspension in flight and then refuses (guard: lockTenantRowShared in requireTenantCanAcceptInvite)', async () => {
    const { tenantId, adminId, operator } = await makeInvitedTenant(t.deps);
    const token = await newestInviteToken(t.deps.db, adminId);
    const suspension = await suspendInFlight(t.deps, tenantId);

    const running = resendTenantAdminInvite(
      t.deps,
      { operatorId: operator.operatorId, role: 'owner' },
      tenantId,
    ).then(
      () => null,
      (e: unknown) => e,
    );
    // The suspend and the resend both wait: the resend on the tenant row the suspend holds.
    const where = await blockedOrSettled(t.deps.db, 2, running);
    await suspension.finish();

    expect(where).toBe('blocked');
    expect(await running).toMatchObject({ kind: 'conflict', code: 'tenant_suspended' });
    expect(token).toBe(await newestInviteToken(t.deps.db, adminId));
  });

  it('waits for an end in flight and then refuses with tenant_ended (guard: lockTenantRowShared in requireTenantCanAcceptInvite, against a real setTenantEndDate)', async () => {
    const { tenantId, adminId, operator } = await makeInvitedTenant(t.deps);
    const token = await newestInviteToken(t.deps.db, adminId);
    // The end date is today by the database's clock, so the app clock is pinned to that day too.
    const deps = { ...t.deps, now: fixedNow((await liveDay(t.deps.db)).instant) };
    const ending = await endInFlight(deps, tenantId);

    const running = resendTenantAdminInvite(
      deps,
      { operatorId: operator.operatorId, role: 'owner' },
      tenantId,
    ).then(
      () => null,
      (e: unknown) => e,
    );
    // The set has paused before committing; the command waits on the tenant row it holds.
    const where = await blockedOrSettled(t.deps.db, 1, running);
    await ending.finish();

    expect(where).toBe('blocked');
    expect(await running).toMatchObject({ kind: 'conflict', code: 'tenant_ended' });
    expect(token).toBe(await newestInviteToken(t.deps.db, adminId));
  });
});
