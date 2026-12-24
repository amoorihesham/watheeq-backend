import { beforeEach, describe, expect, it } from 'vitest';
import { useLiveDay, useTestDeps } from '../../../test/support/deps.ts';
import { blockedOrSettled, heldOpen } from '../../../test/support/lock-waiters.ts';
import {
  addActiveOperator,
  clearOperators,
  runWhileActorChanges,
} from '../../../test/support/operators.ts';
import { makeBareTenant } from '../../../test/support/tenant.ts';
import {
  addCustomerContact,
  deletionDay,
  endDateOnDay,
  endsOnOf,
  lastReadOnlyDay,
  markDeleted,
  openSuspensionRow,
  setEndsOn,
} from '../../../test/support/tenant-lifecycle.ts';
import { Refusal } from '../../core/refusal.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { addDays } from '../core/tenant-lifecycle.ts';
import { setTenantEndDate } from './set-tenant-end-date.ts';

const day = useLiveDay(() => t.deps.db);
const t = useTestDeps({ now: () => day.instant });
beforeEach(() => clearOperators(t.ownerUrl));

async function refusal(run: Promise<unknown>) {
  const error = await run.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof Refusal)) throw new Error(`expected a Refusal, got ${String(error)}`);
  return error;
}

const records = async (tenantId: string) => ({
  audit: await t.deps.db
    .selectFrom('audit_events')
    .select(['action', 'actor_id', 'actor_kind', 'target_type', 'target_id', 'data'])
    .where('tenant_id', '=', tenantId)
    .orderBy('id')
    .execute(),
  operator: await t.deps.db
    .selectFrom('operator_events')
    .select(['action', 'operator_id', 'target_type', 'target_id', 'data'])
    .where('tenant_id', '=', tenantId)
    .orderBy('id')
    .execute(),
});

function assertNoDb(): never {
  throw new Error('the database was used before the permission check');
}

async function setUp(role: 'owner' | 'billing' | 'support' = 'owner', contact = true) {
  const operator = await addActiveOperator(t.deps, { at: day.instant, role });
  const tenant = await makeBareTenant(t.deps);
  if (contact) await addCustomerContact(t.deps.db, tenant.tenantId, day.instant);
  return { actor: { operatorId: operator.operatorId, role }, tenantId: tenant.tenantId };
}

async function expectUnchanged(tenantId: string, endsOn: string | null = null) {
  expect(await endsOnOf(t.deps.db, tenantId)).toBe(endsOn);
  expect(await records(tenantId)).toEqual({ audit: [], operator: [] });
}

describe('setTenantEndDate', () => {
  it('sets the end date and writes tenant.end_set in both records, as Watheeq in the tenant record', async () => {
    const { actor, tenantId } = await setUp();
    const endsOn = addDays(day.date, 30);

    await setTenantEndDate(t.deps, actor, tenantId, { endsOn });

    expect(await endsOnOf(t.deps.db, tenantId)).toBe(endsOn);
    const event = {
      action: 'tenant.end_set',
      target_type: 'tenant',
      target_id: tenantId,
      data: { endsOn },
    };
    expect(await records(tenantId)).toEqual({
      audit: [{ ...event, actor_id: null, actor_kind: 'watheeq' }],
      operator: [{ ...event, operator_id: actor.operatorId }],
    });
  });

  it('accepts today (read-only at once) and the last day 2 years ahead', async () => {
    const a = await setUp();
    await setTenantEndDate(t.deps, a.actor, a.tenantId, { endsOn: day.date });
    expect(await endsOnOf(t.deps.db, a.tenantId)).toBe(day.date);

    const b = await setUp();
    const last = `${Number(day.date.slice(0, 4)) + 2}${day.date.slice(4)}`;
    await setTenantEndDate(t.deps, b.actor, b.tenantId, { endsOn: last });
    expect(await endsOnOf(t.deps.db, b.tenantId)).toBe(last);
  });

  it('uses the Riyadh date: 00:30 Riyadh is the new day, 23:30 UTC the day before is the same one', async () => {
    const { actor, tenantId } = await setUp();
    const lateUtc = new Date(`${addDays(day.date, -1)}T21:30:00Z`); // 00:30 Riyadh of day.date
    const deps = { ...t.deps, now: fixedNow(lateUtc) };

    expect(
      (await refusal(setTenantEndDate(deps, actor, tenantId, { endsOn: addDays(day.date, -1) })))
        .code,
    ).toBe('validation_failed');
    await setTenantEndDate(deps, actor, tenantId, { endsOn: day.date });
    expect(await endsOnOf(t.deps.db, tenantId)).toBe(day.date);
  });

  it("is 422 invalid_value, writing nothing, when the app clock lags and the database's trigger refuses the date (guard: tenants_ends_on_guard through setTenantEndsOn)", async () => {
    const { actor, tenantId } = await setUp();
    const lagging = { ...t.deps, now: fixedNow(new Date(`${addDays(day.date, -1)}T09:00:00Z`)) };

    const error = await refusal(
      setTenantEndDate(lagging, actor, tenantId, { endsOn: addDays(day.date, -1) }),
    );

    expect(error).toMatchObject({
      kind: 'invalid',
      code: 'validation_failed',
      errors: [{ field: 'endsOn', code: 'invalid_value' }],
    });
    await expectUnchanged(tenantId);
  });

  it.each([
    ['a past date', (today: string) => addDays(today, -1)],
    ['a date over 2 years ahead', (today: string) => `${Number(today.slice(0, 4)) + 2}-12-31`],
  ])(
    'refuses %s with 422 invalid_value on endsOn, writing nothing (guard: the date check)',
    async (_name, dateFrom) => {
      const { actor, tenantId } = await setUp();
      const endsOn = dateFrom(day.date);

      const error = await refusal(setTenantEndDate(t.deps, actor, tenantId, { endsOn }));

      expect(error).toMatchObject({
        kind: 'invalid',
        code: 'validation_failed',
        errors: [{ field: 'endsOn', code: 'invalid_value' }],
      });
      await expectUnchanged(tenantId);
    },
  );

  it('refuses a tenant with no customer contact with 409 no_customer_contact, writing nothing (guard: the contact check)', async () => {
    const { actor, tenantId } = await setUp('owner', false);

    const error = await refusal(
      setTenantEndDate(t.deps, actor, tenantId, { endsOn: addDays(day.date, 5) }),
    );

    expect(error).toMatchObject({ kind: 'conflict', code: 'no_customer_contact' });
    await expectUnchanged(tenantId);
  });

  it.each(['billing', 'support'] as const)(
    'refuses %s with 403 before reading anything, writing nothing (guard: the Owner-only permission)',
    async (role) => {
      const { actor, tenantId } = await setUp(role);

      const error = await refusal(
        setTenantEndDate(t.deps, actor, tenantId, { endsOn: addDays(day.date, 5) }),
      );

      expect(error.kind).toBe('forbidden');
      await expectUnchanged(tenantId);
    },
  );

  it.each(['billing', 'support'] as const)(
    'refuses %s with 403 before the date check and before any database use (guard: requireOperatorPermission in setTenantEndDate)',
    async (role) => {
      const { actor } = await setUp(role);
      const noDb = new Proxy({}, { get: () => assertNoDb() }) as typeof t.deps.db;

      const error = await refusal(
        setTenantEndDate(
          { db: noDb, now: t.deps.now },
          actor,
          '00000000-0000-7000-8000-000000000000',
          {
            endsOn: addDays(day.date, -1),
          },
        ),
      );

      expect(error.kind).toBe('forbidden');
    },
  );

  it('refuses an unknown tenant with 404', async () => {
    const { actor } = await setUp();
    const error = await refusal(
      setTenantEndDate(t.deps, actor, '00000000-0000-7000-8000-000000000000', {
        endsOn: addDays(day.date, 5),
      }),
    );
    expect(error.kind).toBe('not_found');
  });

  it('moves an end date that has not started, recording each set', async () => {
    const { actor, tenantId } = await setUp();
    await setTenantEndDate(t.deps, actor, tenantId, { endsOn: addDays(day.date, 10) });

    await setTenantEndDate(t.deps, actor, tenantId, { endsOn: addDays(day.date, 20) });

    expect(await endsOnOf(t.deps.db, tenantId)).toBe(addDays(day.date, 20));
    expect((await records(tenantId)).operator.map((e) => e.data)).toEqual([
      { endsOn: addDays(day.date, 10) },
      { endsOn: addDays(day.date, 20) },
    ]);
  });

  it('answers the same date again without writing anything more', async () => {
    const { actor, tenantId } = await setUp();
    await setTenantEndDate(t.deps, actor, tenantId, { endsOn: addDays(day.date, 10) });
    const before = await records(tenantId);

    await setTenantEndDate(t.deps, actor, tenantId, { endsOn: addDays(day.date, 10) });

    expect(await records(tenantId)).toEqual(before);
  });

  it('answers the same date again on day 1 (read-only) with nothing written (guard: the same-date check runs before the read-only refusal)', async () => {
    const { actor, tenantId } = await setUp();
    await setTenantEndDate(t.deps, actor, tenantId, { endsOn: day.date });
    const before = await records(tenantId);

    await setTenantEndDate(t.deps, actor, tenantId, { endsOn: day.date });

    expect(await endsOnOf(t.deps.db, tenantId)).toBe(day.date);
    expect(await records(tenantId)).toEqual(before);
  });

  it('ends a suspended tenant', async () => {
    const { actor, tenantId } = await setUp();
    await openSuspensionRow(t.deps.db, tenantId, day.instant);

    await setTenantEndDate(t.deps, actor, tenantId, { endsOn: addDays(day.date, 3) });

    expect(await endsOnOf(t.deps.db, tenantId)).toBe(addDays(day.date, 3));
  });

  it.each([
    ['read-only (day 1)', { onDay: 1 }],
    ['read-only (its last day)', { onDay: lastReadOnlyDay }],
    ['deleting (from the deletion day)', { onDay: deletionDay }],
    ['deleted', { onDay: deletionDay + 12, deleted: true }],
  ] as const)(
    'refuses a tenant that is %s with 409 invalid_transition, writing nothing (guard: the state check)',
    async (_name, facts) => {
      const { actor, tenantId } = await setUp();
      const endsOn = endDateOnDay(day.date, facts.onDay);
      await setEndsOn(t.ownerDb, tenantId, endsOn);
      if ('deleted' in facts) await markDeleted(t.deps.db, tenantId, day.instant);

      const error = await refusal(
        setTenantEndDate(t.deps, actor, tenantId, { endsOn: addDays(day.date, 5) }),
      );

      expect(error).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
      await expectUnchanged(tenantId, endsOn);
    },
  );

  it('records a true chain: a set that waits on one in flight sees its date and writes nothing (guard: findTenantRowForUpdate in setTenantEndDate)', async () => {
    const { actor, tenantId } = await setUp();
    const endsOn = addDays(day.date, 10);
    const holder = await heldOpen(t.deps.db, async (tx) => {
      await tx
        .selectFrom('tenants')
        .select('id')
        .where('id', '=', tenantId)
        .forNoKeyUpdate()
        .execute();
      await setEndsOn(tx, tenantId, endsOn);
    });
    const running = setTenantEndDate(t.deps, actor, tenantId, { endsOn });
    const where = await blockedOrSettled(t.deps.db, 1, running);
    holder.release();
    await holder.done;
    await running;

    expect(where).toBe('blocked');
    expect(await endsOnOf(t.deps.db, tenantId)).toBe(endsOn);
    expect(await records(tenantId)).toEqual({ audit: [], operator: [] });
  });

  it('keeps the stored date equal to the last event when two sets of different dates race (a consistency check; it does not fail without the tenant row lock)', async () => {
    const a = await addActiveOperator(t.deps, { at: day.instant, role: 'owner' });
    const b = await addActiveOperator(t.deps, { at: day.instant, role: 'owner' });
    const tenant = await makeBareTenant(t.deps);
    await addCustomerContact(t.deps.db, tenant.tenantId, day.instant);
    const holder = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('operators')
        .select('id')
        .where('id', 'in', [a.operatorId, b.operatorId])
        .forUpdate()
        .execute(),
    );
    const racing = Promise.allSettled([
      setTenantEndDate(t.deps, { operatorId: a.operatorId, role: 'owner' }, tenant.tenantId, {
        endsOn: addDays(day.date, 10),
      }),
      setTenantEndDate(t.deps, { operatorId: b.operatorId, role: 'owner' }, tenant.tenantId, {
        endsOn: addDays(day.date, 20),
      }),
    ]);
    const where = await blockedOrSettled(t.deps.db, 2, racing);
    holder.release();
    await holder.done;
    const results = await racing;

    expect(where).toBe('blocked');
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    const { operator, audit } = await records(tenant.tenantId);
    expect(operator).toHaveLength(2);
    expect(audit.at(-1)?.data).toEqual({ endsOn: await endsOnOf(t.deps.db, tenant.tenantId) });
  });

  it('records one set when two Owners set the same date at once (guard: findTenantRowForUpdate in setTenantEndDate)', async () => {
    const a = await addActiveOperator(t.deps, { at: day.instant, role: 'owner' });
    const b = await addActiveOperator(t.deps, { at: day.instant, role: 'owner' });
    const tenant = await makeBareTenant(t.deps);
    await addCustomerContact(t.deps.db, tenant.tenantId, day.instant);
    const endsOn = addDays(day.date, 10);
    const holder = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('operators')
        .select('id')
        .where('id', 'in', [a.operatorId, b.operatorId])
        .forUpdate()
        .execute(),
    );
    const racing = Promise.allSettled([
      setTenantEndDate(t.deps, { operatorId: a.operatorId, role: 'owner' }, tenant.tenantId, {
        endsOn,
      }),
      setTenantEndDate(t.deps, { operatorId: b.operatorId, role: 'owner' }, tenant.tenantId, {
        endsOn,
      }),
    ]);
    const where = await blockedOrSettled(t.deps.db, 2, racing);
    holder.release();
    await holder.done;
    await racing;

    expect(where).toBe('blocked');
    expect((await records(tenant.tenantId)).operator).toHaveLength(1);
    expect((await records(tenant.tenantId)).audit).toHaveLength(1);
  });

  it.each([
    ['deactivated', 'unauthenticated'],
    ['demoted', 'forbidden'],
  ] as const)(
    'refuses a caller %s while the set waits, writing nothing (guard: lockOperatorCaller in setTenantEndDate)',
    async (change, kind) => {
      const tenant = await makeBareTenant(t.deps);
      await addCustomerContact(t.deps.db, tenant.tenantId, day.instant);
      const { where, error } = await runWhileActorChanges(t.deps, change, day.instant, (actor) =>
        setTenantEndDate(t.deps, actor, tenant.tenantId, { endsOn: addDays(day.date, 5) }),
      );

      expect(where).toBe('blocked');
      expect(error).toMatchObject({ kind });
      await expectUnchanged(tenant.tenantId);
    },
  );
});
