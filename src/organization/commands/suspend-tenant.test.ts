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
  deletionDay,
  endDateOnDay,
  lastReadOnlyDay,
  markDeleted,
  openSuspensionRow,
  setEndsOn,
  suspensionRows,
} from '../../../test/support/tenant-lifecycle.ts';
import { Refusal } from '../../core/refusal.ts';
import { riyadhDate } from '../core/tenant-lifecycle.ts';
import { suspendTenant } from './suspend-tenant.ts';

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

const records = async (tenantId: string) => ({
  audit: await t.deps.db
    .selectFrom('audit_events')
    .select(['action', 'actor_id', 'actor_kind', 'target_type', 'target_id', 'data'])
    .where('tenant_id', '=', tenantId)
    .execute(),
  operator: await t.deps.db
    .selectFrom('operator_events')
    .select(['action', 'operator_id', 'target_type', 'target_id', 'data'])
    .where('tenant_id', '=', tenantId)
    .execute(),
});

async function expectNothingWritten(tenantId: string, rows = 0) {
  expect(await records(tenantId)).toEqual({ audit: [], operator: [] });
  expect(await suspensionRows(t.deps.db, tenantId)).toHaveLength(rows);
}

describe('suspendTenant', () => {
  it.each(['owner', 'billing'] as const)(
    'opens a suspension for %s and writes tenant.suspended in both records',
    async (role) => {
      const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role });
      const tenant = await makeBareTenant(t.deps);

      await suspendTenant(t.deps, { operatorId: operator.operatorId, role }, tenant.tenantId);

      expect(await suspensionRows(t.deps.db, tenant.tenantId)).toEqual([
        { started_at: DEMO_INSTANT, ended_at: null },
      ]);
      const event = {
        action: 'tenant.suspended',
        target_type: 'tenant',
        target_id: tenant.tenantId,
        data: {},
      };
      expect(await records(tenant.tenantId)).toEqual({
        audit: [{ ...event, actor_id: null, actor_kind: 'watheeq' }],
        operator: [{ ...event, operator_id: operator.operatorId }],
      });
    },
  );

  it('answers a second suspend without writing anything more', async () => {
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const actor = { operatorId: operator.operatorId, role: 'owner' as const };
    const tenant = await makeBareTenant(t.deps);
    await suspendTenant(t.deps, actor, tenant.tenantId);
    const before = await records(tenant.tenantId);

    await suspendTenant(t.deps, actor, tenant.tenantId);

    expect(await records(tenant.tenantId)).toEqual(before);
    expect(await suspensionRows(t.deps.db, tenant.tenantId)).toHaveLength(1);
  });

  it('is 403 for Support before the tenant is judged, writing nothing', async () => {
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });
    const tenant = await makeBareTenant(t.deps);

    const refused = await refusal(
      suspendTenant(t.deps, { operatorId: operator.operatorId, role: 'support' }, tenant.tenantId),
    );

    expect(refused).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
    await expectNothingWritten(tenant.tenantId);
  });

  it('is 404 for a tenant that does not exist, writing no event', async () => {
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const missing = '00000000-0000-7000-8000-000000000000';

    const refused = await refusal(
      suspendTenant(t.deps, { operatorId: operator.operatorId, role: 'owner' }, missing),
    );

    expect(refused).toMatchObject({ kind: 'not_found', code: 'not_found' });
    expect((await records(missing)).operator).toEqual([]);
  });

  it.each([
    ['read-only (day 1)', (d: string) => setEndsOn(t.ownerDb, d, riyadhDate(DEMO_INSTANT))],
    [
      'read-only (its last day)',
      (d: string) =>
        setEndsOn(t.ownerDb, d, endDateOnDay(riyadhDate(DEMO_INSTANT), lastReadOnlyDay)),
    ],
    [
      'deleting (from the deletion day)',
      (d: string) => setEndsOn(t.ownerDb, d, endDateOnDay(riyadhDate(DEMO_INSTANT), deletionDay)),
    ],
    [
      'deleted',
      async (d: string) => {
        await setEndsOn(t.ownerDb, d, endDateOnDay(riyadhDate(DEMO_INSTANT), deletionDay + 12));
        await markDeleted(t.deps.db, d, DEMO_INSTANT);
      },
    ],
  ])('is 409 invalid_transition for an ended tenant, %s, writing nothing', async (_name, end) => {
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const tenant = await makeBareTenant(t.deps);
    await end(tenant.tenantId);

    const refused = await refusal(
      suspendTenant(t.deps, { operatorId: operator.operatorId, role: 'owner' }, tenant.tenantId),
    );

    expect(refused).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
    await expectNothingWritten(tenant.tenantId);
  });

  it('leaves one open suspension and one event pair when two suspends race (guard: findTenantRowForUpdate in changeTenantSuspension)', async () => {
    const a = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const b = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'billing' });
    const tenant = await makeBareTenant(t.deps);
    // Both callers' rows are held, so both suspends are certainly in flight before either runs.
    const holder = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('operators')
        .select('id')
        .where('id', 'in', [a.operatorId, b.operatorId])
        .forUpdate()
        .execute(),
    );
    const racing = Promise.allSettled([
      suspendTenant(t.deps, { operatorId: a.operatorId, role: 'owner' }, tenant.tenantId),
      suspendTenant(t.deps, { operatorId: b.operatorId, role: 'billing' }, tenant.tenantId),
    ]);
    const where = await blockedOrSettled(t.deps.db, 2, racing);
    holder.release();
    await holder.done;
    const results = await racing;

    expect(where).toBe('blocked');
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await suspensionRows(t.deps.db, tenant.tenantId)).toHaveLength(1);
    const written = await records(tenant.tenantId);
    expect(written.audit).toHaveLength(1);
    expect(written.operator).toHaveLength(1);
  });

  it.each([
    ['deactivated', 'unauthenticated'],
    ['demoted', 'forbidden'],
  ] as const)(
    'refuses a caller %s while the suspend waits, writing nothing (guard: lockOperatorCaller in changeTenantSuspension)',
    async (change, kind) => {
      const tenant = await makeBareTenant(t.deps);
      const { where, error } = await runWhileActorChanges(t.deps, change, DEMO_INSTANT, (actor) =>
        suspendTenant(t.deps, actor, tenant.tenantId),
      );

      expect(where).toBe('blocked');
      expect(error).toMatchObject({ kind });
      await expectNothingWritten(tenant.tenantId);
    },
  );

  it('suspends a tenant a suspension row already closed before', async () => {
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const tenant = await makeBareTenant(t.deps);
    await openSuspensionRow(t.deps.db, tenant.tenantId, new Date(DEMO_INSTANT.getTime() - 1000));
    await t.deps.db
      .updateTable('tenant_suspensions')
      .set({ ended_at: DEMO_INSTANT })
      .where('tenant_id', '=', tenant.tenantId)
      .execute();

    await suspendTenant(
      t.deps,
      { operatorId: operator.operatorId, role: 'owner' },
      tenant.tenantId,
    );

    const rows = await suspensionRows(t.deps.db, tenant.tenantId);
    expect(rows.map((r) => r.ended_at)).toEqual([DEMO_INSTANT, null]);
  });
});
