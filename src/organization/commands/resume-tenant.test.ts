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
  openSuspensionRow,
  setEndsOn,
  suspensionRows,
} from '../../../test/support/tenant-lifecycle.ts';
import { Refusal } from '../../core/refusal.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { riyadhDate } from '../core/tenant-lifecycle.ts';
import { resumeTenant } from './resume-tenant.ts';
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

const actionsOf = async (table: 'audit_events' | 'operator_events', tenantId: string) =>
  (
    await t.deps.db
      .selectFrom(table)
      .select('action')
      .where('tenant_id', '=', tenantId)
      .orderBy('id')
      .execute()
  ).map((row) => row.action);

describe('resumeTenant', () => {
  it('closes the suspension and writes tenant.resumed in both records, as Watheeq in the tenant record', async () => {
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'billing' });
    const actor = { operatorId: operator.operatorId, role: 'billing' as const };
    const tenant = await makeBareTenant(t.deps);
    await suspendTenant(t.deps, actor, tenant.tenantId);
    const later = new Date(DEMO_INSTANT.getTime() + 3_600_000);

    await resumeTenant({ ...t.deps, now: fixedNow(later) }, actor, tenant.tenantId);

    expect(await suspensionRows(t.deps.db, tenant.tenantId)).toEqual([
      { started_at: DEMO_INSTANT, ended_at: later },
    ]);
    expect(await actionsOf('audit_events', tenant.tenantId)).toEqual([
      'tenant.suspended',
      'tenant.resumed',
    ]);
    expect(await actionsOf('operator_events', tenant.tenantId)).toEqual([
      'tenant.suspended',
      'tenant.resumed',
    ]);
    const resumed = await t.deps.db
      .selectFrom('audit_events')
      .select(['actor_id', 'actor_kind', 'target_type', 'target_id', 'data'])
      .where('tenant_id', '=', tenant.tenantId)
      .where('action', '=', 'tenant.resumed')
      .executeTakeFirstOrThrow();
    expect(resumed).toEqual({
      actor_id: null,
      actor_kind: 'watheeq',
      target_type: 'tenant',
      target_id: tenant.tenantId,
      data: {},
    });
  });

  it('answers a resume of a tenant that is not suspended without writing anything', async () => {
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const tenant = await makeBareTenant(t.deps);

    await resumeTenant(t.deps, { operatorId: operator.operatorId, role: 'owner' }, tenant.tenantId);

    expect(await actionsOf('audit_events', tenant.tenantId)).toEqual([]);
    expect(await actionsOf('operator_events', tenant.tenantId)).toEqual([]);
    expect(await suspensionRows(t.deps.db, tenant.tenantId)).toEqual([]);
  });

  it('is 403 for Support, 404 for no tenant, writing nothing', async () => {
    const support = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });
    const owner = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const tenant = await makeBareTenant(t.deps);
    await openSuspensionRow(t.deps.db, tenant.tenantId, DEMO_INSTANT);

    const forbidden = await refusal(
      resumeTenant(t.deps, { operatorId: support.operatorId, role: 'support' }, tenant.tenantId),
    );
    const missing = await refusal(
      resumeTenant(
        t.deps,
        { operatorId: owner.operatorId, role: 'owner' },
        '00000000-0000-7000-8000-000000000000',
      ),
    );

    expect(forbidden).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
    expect(missing).toMatchObject({ kind: 'not_found', code: 'not_found' });
    expect(await suspensionRows(t.deps.db, tenant.tenantId)).toEqual([
      { started_at: DEMO_INSTANT, ended_at: null },
    ]);
    expect(await actionsOf('operator_events', tenant.tenantId)).toEqual([]);
  });

  it('is 409 invalid_transition for an ended tenant even with a suspension still owed, writing nothing', async () => {
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const tenant = await makeBareTenant(t.deps);
    await openSuspensionRow(t.deps.db, tenant.tenantId, DEMO_INSTANT);
    await setEndsOn(t.deps.db, tenant.tenantId, riyadhDate(DEMO_INSTANT));

    const refused = await refusal(
      resumeTenant(t.deps, { operatorId: operator.operatorId, role: 'owner' }, tenant.tenantId),
    );

    expect(refused).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
    expect(await suspensionRows(t.deps.db, tenant.tenantId)).toEqual([
      { started_at: DEMO_INSTANT, ended_at: null },
    ]);
    expect(await actionsOf('operator_events', tenant.tenantId)).toEqual([]);
    expect(await actionsOf('audit_events', tenant.tenantId)).toEqual([]);
  });

  it('writes one event pair when two resumes race (guard: findTenantRowForUpdate in changeTenantSuspension)', async () => {
    const a = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const b = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'billing' });
    const tenant = await makeBareTenant(t.deps);
    await openSuspensionRow(t.deps.db, tenant.tenantId, DEMO_INSTANT);
    // Both callers' rows are held, so both resumes are certainly in flight before either runs.
    const holder = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('operators')
        .select('id')
        .where('id', 'in', [a.operatorId, b.operatorId])
        .forUpdate()
        .execute(),
    );
    const racing = Promise.allSettled([
      resumeTenant(t.deps, { operatorId: a.operatorId, role: 'owner' }, tenant.tenantId),
      resumeTenant(t.deps, { operatorId: b.operatorId, role: 'billing' }, tenant.tenantId),
    ]);
    const where = await blockedOrSettled(t.deps.db, 2, racing);
    holder.release();
    await holder.done;
    const results = await racing;

    expect(where).toBe('blocked');
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await suspensionRows(t.deps.db, tenant.tenantId)).toEqual([
      { started_at: DEMO_INSTANT, ended_at: DEMO_INSTANT },
    ]);
    expect(await actionsOf('audit_events', tenant.tenantId)).toEqual(['tenant.resumed']);
    expect(await actionsOf('operator_events', tenant.tenantId)).toEqual(['tenant.resumed']);
  });

  it.each([
    ['deactivated', 'unauthenticated'],
    ['demoted', 'forbidden'],
  ] as const)(
    'refuses a caller %s while the resume waits, writing nothing (guard: lockOperatorCaller in changeTenantSuspension)',
    async (change, kind) => {
      const tenant = await makeBareTenant(t.deps);
      await openSuspensionRow(t.deps.db, tenant.tenantId, DEMO_INSTANT);
      const { where, error } = await runWhileActorChanges(t.deps, change, DEMO_INSTANT, (actor) =>
        resumeTenant(t.deps, actor, tenant.tenantId),
      );

      expect(where).toBe('blocked');
      expect(error).toMatchObject({ kind });
      expect(await suspensionRows(t.deps.db, tenant.tenantId)).toEqual([
        { started_at: DEMO_INSTANT, ended_at: null },
      ]);
      expect(await actionsOf('operator_events', tenant.tenantId)).toEqual([]);
      expect(await actionsOf('audit_events', tenant.tenantId)).toEqual([]);
    },
  );
});
