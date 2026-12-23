import { beforeEach, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { blockedOrSettled, heldOpen } from '../../../test/support/lock-waiters.ts';
import {
  addActiveOperator,
  clearOperators,
  runWhileActorChanges,
} from '../../../test/support/operators.ts';
import { makeBareTenant } from '../../../test/support/tenant.ts';
import {
  addCustomerContact,
  endsOnOf,
  markDeleted,
  openSuspensionRow,
  setEndsOn,
} from '../../../test/support/tenant-lifecycle.ts';
import { Refusal } from '../../core/refusal.ts';
import { addDays, riyadhDate } from '../core/tenant-lifecycle.ts';
import { findTenantAccess } from '../tenant-access.ts';
import { cancelTenantEnd } from './cancel-tenant-end.ts';
import { setTenantEndDate } from './set-tenant-end-date.ts';

const t = useTestDeps();
beforeEach(() => clearOperators(t.ownerUrl));

const TODAY = riyadhDate(DEMO_INSTANT);

async function refusal(run: Promise<unknown>) {
  const error = await run.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof Refusal)) throw new Error(`expected a Refusal, got ${String(error)}`);
  return error;
}

const actionsOf = async (table: 'audit_events' | 'operator_events', tenantId: string) =>
  (
    await t.deps.db
      .selectFrom(table)
      .select('action')
      .where('tenant_id', '=', tenantId)
      .orderBy('id')
      .execute()
  ).map((r) => r.action);

function assertNoDb(): never {
  throw new Error('the database was used before the permission check');
}

async function setUp(role: 'owner' | 'billing' | 'support' = 'owner') {
  const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role });
  const tenant = await makeBareTenant(t.deps);
  await addCustomerContact(t.deps.db, tenant.tenantId, DEMO_INSTANT);
  return { actor: { operatorId: operator.operatorId, role }, tenantId: tenant.tenantId };
}

async function expectNothingWritten(tenantId: string) {
  expect(await actionsOf('audit_events', tenantId)).toEqual([]);
  expect(await actionsOf('operator_events', tenantId)).toEqual([]);
}

describe('cancelTenantEnd', () => {
  it('clears the end date and writes tenant.end_cancelled in both records, as Watheeq in the tenant record', async () => {
    const { actor, tenantId } = await setUp();
    await setTenantEndDate(t.deps, actor, tenantId, { endsOn: TODAY });
    expect(await findTenantAccess(t.deps.db, tenantId, DEMO_INSTANT)).toBe('read_only');

    await cancelTenantEnd(t.deps, actor, tenantId);

    expect(await endsOnOf(t.deps.db, tenantId)).toBeNull();
    expect(await findTenantAccess(t.deps.db, tenantId, DEMO_INSTANT)).toBe('open');
    expect(await actionsOf('audit_events', tenantId)).toEqual([
      'tenant.end_set',
      'tenant.end_cancelled',
    ]);
    expect(await actionsOf('operator_events', tenantId)).toEqual([
      'tenant.end_set',
      'tenant.end_cancelled',
    ]);
    const audit = await t.deps.db
      .selectFrom('audit_events')
      .select(['actor_id', 'actor_kind', 'data'])
      .where('tenant_id', '=', tenantId)
      .where('action', '=', 'tenant.end_cancelled')
      .executeTakeFirstOrThrow();
    expect(audit).toEqual({ actor_id: null, actor_kind: 'watheeq', data: {} });
  });

  it('returns a suspended tenant to suspended, nothing lost', async () => {
    const { actor, tenantId } = await setUp();
    await openSuspensionRow(t.deps.db, tenantId, DEMO_INSTANT);
    await setTenantEndDate(t.deps, actor, tenantId, { endsOn: TODAY });

    await cancelTenantEnd(t.deps, actor, tenantId);

    expect(await findTenantAccess(t.deps.db, tenantId, DEMO_INSTANT)).toBe('suspended');
    const contacts = await t.deps.db
      .selectFrom('customer_contacts')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .execute();
    expect(contacts).toHaveLength(1);
  });

  it('works on day 28 of the window', async () => {
    const { actor, tenantId } = await setUp();
    await setEndsOn(t.deps.db, tenantId, addDays(TODAY, -27));

    await cancelTenantEnd(t.deps, actor, tenantId);

    expect(await endsOnOf(t.deps.db, tenantId)).toBeNull();
  });

  it.each([
    ['deleting (day 29)', addDays(TODAY, -28), false],
    ['deleting (day 30)', addDays(TODAY, -29), false],
    ['deleted', addDays(TODAY, -40), true],
  ] as const)(
    'refuses a tenant that is %s with 409 invalid_transition, writing nothing (guard: the day 29 check)',
    async (_name, endsOn, deleted) => {
      const { actor, tenantId } = await setUp();
      await setEndsOn(t.deps.db, tenantId, endsOn);
      if (deleted) await markDeleted(t.deps.db, tenantId, DEMO_INSTANT);

      const error = await refusal(cancelTenantEnd(t.deps, actor, tenantId));

      expect(error).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
      expect(await endsOnOf(t.deps.db, tenantId)).toBe(endsOn);
      await expectNothingWritten(tenantId);
    },
  );

  it('answers a tenant with no end date without writing anything', async () => {
    const { actor, tenantId } = await setUp();

    await cancelTenantEnd(t.deps, actor, tenantId);

    await expectNothingWritten(tenantId);
  });

  it.each(['billing', 'support'] as const)(
    'refuses %s with 403, writing nothing (guard: the Owner-only permission)',
    async (role) => {
      const { actor, tenantId } = await setUp(role);
      await setEndsOn(t.deps.db, tenantId, addDays(TODAY, 5));

      const error = await refusal(cancelTenantEnd(t.deps, actor, tenantId));

      expect(error.kind).toBe('forbidden');
      expect(await endsOnOf(t.deps.db, tenantId)).toBe(addDays(TODAY, 5));
      await expectNothingWritten(tenantId);
    },
  );

  it.each(['billing', 'support'] as const)(
    'refuses %s with 403 before any database use (guard: requireOperatorPermission in cancelTenantEnd)',
    async (role) => {
      const { actor } = await setUp(role);
      const noDb = new Proxy({}, { get: () => assertNoDb() }) as typeof t.deps.db;

      const error = await refusal(
        cancelTenantEnd(
          { db: noDb, now: t.deps.now },
          actor,
          '00000000-0000-7000-8000-000000000000',
        ),
      );

      expect(error.kind).toBe('forbidden');
    },
  );

  it('refuses an unknown tenant with 404', async () => {
    const { actor } = await setUp();
    const error = await refusal(
      cancelTenantEnd(t.deps, actor, '00000000-0000-7000-8000-000000000000'),
    );
    expect(error.kind).toBe('not_found');
  });

  async function twoOwnersAndATenant(endsOn: string) {
    const a = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const b = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const tenant = await makeBareTenant(t.deps);
    await addCustomerContact(t.deps.db, tenant.tenantId, DEMO_INSTANT);
    await setEndsOn(t.deps.db, tenant.tenantId, endsOn);
    return {
      tenantId: tenant.tenantId,
      first: { operatorId: a.operatorId, role: 'owner' } as const,
      second: { operatorId: b.operatorId, role: 'owner' } as const,
      holdBoth: () =>
        heldOpen(t.deps.db, (tx) =>
          tx
            .selectFrom('operators')
            .select('id')
            .where('id', 'in', [a.operatorId, b.operatorId])
            .forUpdate()
            .execute(),
        ),
    };
  }

  it('records one cancel when two Owners cancel at once (guard: findTenantRowForUpdate in cancelTenantEnd)', async () => {
    const { tenantId, first, second, holdBoth } = await twoOwnersAndATenant(addDays(TODAY, 5));
    const holder = await holdBoth();
    const racing = Promise.allSettled([
      cancelTenantEnd(t.deps, first, tenantId),
      cancelTenantEnd(t.deps, second, tenantId),
    ]);
    const where = await blockedOrSettled(t.deps.db, 2, racing);
    holder.release();
    await holder.done;
    const results = await racing;

    expect(where).toBe('blocked');
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await endsOnOf(t.deps.db, tenantId)).toBeNull();
    for (const table of ['audit_events', 'operator_events'] as const) {
      expect(await actionsOf(table, tenantId)).toEqual(['tenant.end_cancelled']);
    }
  });

  it('keeps the stored date equal to the last event when a set races a cancel (a consistency check, not a guard proof)', async () => {
    const { tenantId, first, second, holdBoth } = await twoOwnersAndATenant(addDays(TODAY, 5));
    const newDate = addDays(TODAY, 20);
    const holder = await holdBoth();
    const racing = Promise.allSettled([
      setTenantEndDate(t.deps, first, tenantId, { endsOn: newDate }),
      cancelTenantEnd(t.deps, second, tenantId),
    ]);
    const where = await blockedOrSettled(t.deps.db, 2, racing);
    holder.release();
    await holder.done;
    const results = await racing;

    expect(where).toBe('blocked');
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    const events = await t.deps.db
      .selectFrom('operator_events')
      .select(['action', 'data'])
      .where('tenant_id', '=', tenantId)
      .orderBy('id')
      .execute();
    expect(events).toHaveLength(2);
    const last = events.at(-1);
    expect(await endsOnOf(t.deps.db, tenantId)).toBe(
      last?.action === 'tenant.end_set' ? newDate : null,
    );
  });

  it.each([
    ['deactivated', 'unauthenticated'],
    ['demoted', 'forbidden'],
  ] as const)(
    'refuses a caller %s while the cancel waits, writing nothing (guard: lockOperatorCaller in cancelTenantEnd)',
    async (change, kind) => {
      const tenant = await makeBareTenant(t.deps);
      await setEndsOn(t.deps.db, tenant.tenantId, addDays(TODAY, 5));
      const { where, error } = await runWhileActorChanges(t.deps, change, DEMO_INSTANT, (actor) =>
        cancelTenantEnd(t.deps, actor, tenant.tenantId),
      );

      expect(where).toBe('blocked');
      expect(error).toMatchObject({ kind });
      expect(await endsOnOf(t.deps.db, tenant.tenantId)).toBe(addDays(TODAY, 5));
      await expectNothingWritten(tenant.tenantId);
    },
  );
});
