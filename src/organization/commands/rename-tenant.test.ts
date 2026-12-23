import { beforeEach, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { blockedOrSettled, heldOpen } from '../../../test/support/lock-waiters.ts';
import {
  addActiveOperator,
  clearOperators,
  runWhileActorChanges,
} from '../../../test/support/operators.ts';
import { makeBareTenant } from '../../../test/support/tenant.ts';
import { getMe } from '../../auth/me.ts';
import type { OperatorActor } from '../../core/operator-actor.ts';
import { Refusal } from '../../core/refusal.ts';
import { renameTenant } from './rename-tenant.ts';

const t = useTestDeps();
const asSupport = (operatorId: string): OperatorActor => ({ operatorId, role: 'support' });

beforeEach(() => clearOperators(t.ownerUrl));

async function refusal(run: Promise<unknown>) {
  const error = await run.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof Refusal)) throw new Error(`expected a Refusal, got ${String(error)}`);
  return error;
}

const nameOf = async (tenantId: string) =>
  (
    await t.deps.db
      .selectFrom('tenants')
      .select('name')
      .where('id', '=', tenantId)
      .executeTakeFirst()
  )?.name;

const tenantEvents = (tenantId: string) =>
  t.deps.db
    .selectFrom('audit_events')
    .select(['action', 'actor_id', 'actor_kind', 'target_type', 'target_id', 'data'])
    .where('tenant_id', '=', tenantId)
    .where('action', '=', 'tenant.renamed')
    .execute();

const operatorEvents = (tenantId: string) =>
  t.deps.db
    .selectFrom('operator_events')
    .select(['action', 'operator_id', 'target_type', 'target_id', 'data'])
    .where('tenant_id', '=', tenantId)
    .execute();

async function expectUntouched(tenantId: string, name: string) {
  expect(await nameOf(tenantId)).toBe(name);
  expect(await tenantEvents(tenantId)).toEqual([]);
  expect(await operatorEvents(tenantId)).toEqual([]);
}

describe('renameTenant', () => {
  it('renames the tenant, shows the new name to its users, and writes tenant.renamed in both records', async () => {
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });
    const tenant = await makeBareTenant(t.deps, { name: 'Old Name' });

    await renameTenant(t.deps, asSupport(operator.operatorId), tenant.tenantId, {
      name: '  New Name ',
    });

    expect(await nameOf(tenant.tenantId)).toBe('New Name');
    const me = await getMe(t.deps.db, DEMO_INSTANT, {
      tenantId: tenant.tenantId,
      userId: tenant.tenantAdmin.id,
    });
    expect(me?.tenant).toEqual({
      id: tenant.tenantId,
      name: 'New Name',
      state: 'active',
      deletesOn: null,
    });
    expect(await tenantEvents(tenant.tenantId)).toEqual([
      {
        action: 'tenant.renamed',
        actor_id: null,
        actor_kind: 'watheeq',
        target_type: 'tenant',
        target_id: tenant.tenantId,
        data: { fromName: 'Old Name', toName: 'New Name' },
      },
    ]);
    expect(await operatorEvents(tenant.tenantId)).toEqual([
      {
        action: 'tenant.renamed',
        operator_id: operator.operatorId,
        target_type: 'tenant',
        target_id: tenant.tenantId,
        data: { fromName: 'Old Name', toName: 'New Name' },
      },
    ]);
  });

  it('writes nothing when the name is the same, even with spaces around it', async () => {
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const tenant = await makeBareTenant(t.deps, { name: 'Same Name' });

    await renameTenant(
      t.deps,
      { operatorId: operator.operatorId, role: 'owner' },
      tenant.tenantId,
      {
        name: ' Same Name ',
      },
    );

    await expectUntouched(tenant.tenantId, 'Same Name');
  });

  it('is 403 for Billing, before the name or the tenant is judged, writing nothing', async () => {
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'billing' });
    const tenant = await makeBareTenant(t.deps, { name: 'Billing Target' });

    const refused = await refusal(
      renameTenant(t.deps, { operatorId: operator.operatorId, role: 'billing' }, tenant.tenantId, {
        name: '   ',
      }),
    );

    expect(refused).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
    await expectUntouched(tenant.tenantId, 'Billing Target');
  });

  it('is 422 invalid_format for a blank name, writing nothing', async () => {
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });
    const tenant = await makeBareTenant(t.deps, { name: 'Blank Target' });

    const refused = await refusal(
      renameTenant(t.deps, asSupport(operator.operatorId), tenant.tenantId, { name: '   ' }),
    );

    expect(refused).toMatchObject({
      kind: 'invalid',
      code: 'validation_failed',
      errors: [{ field: 'name', code: 'invalid_format' }],
    });
    await expectUntouched(tenant.tenantId, 'Blank Target');
  });

  it('is 404 for a tenant that does not exist, writing no event', async () => {
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });
    const missing = '00000000-0000-7000-8000-000000000000';

    const refused = await refusal(
      renameTenant(t.deps, asSupport(operator.operatorId), missing, { name: 'Nobody' }),
    );

    expect(refused).toMatchObject({ kind: 'not_found', code: 'not_found' });
    expect(await operatorEvents(missing)).toEqual([]);
  });

  it.each([
    ['deactivated', 'unauthenticated'],
    ['moved_to_billing', 'forbidden'],
  ] as const)(
    'refuses a caller %s while the rename waits, writing nothing (guard: lockOperatorCaller in renameTenant)',
    async (change, kind) => {
      const tenant = await makeBareTenant(t.deps, { name: `Late ${change}` });
      const { where, error } = await runWhileActorChanges(t.deps, change, DEMO_INSTANT, (actor) =>
        renameTenant(t.deps, actor, tenant.tenantId, { name: `Renamed ${change}` }),
      );

      expect(where).toBe('blocked');
      expect(error).toMatchObject({ kind });
      await expectUntouched(tenant.tenantId, `Late ${change}`);
    },
  );

  it('records the real from and to sequence when two renames race (guard: findTenantRowForUpdate in renameTenant)', async () => {
    const a = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });
    const b = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const tenant = await makeBareTenant(t.deps, { name: 'Race Start' });
    // Both callers' rows are held, so both renames are certainly in flight before either runs.
    const holder = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('operators')
        .select('id')
        .where('id', 'in', [a.operatorId, b.operatorId])
        .forUpdate()
        .execute(),
    );
    const racing = Promise.all([
      renameTenant(t.deps, asSupport(a.operatorId), tenant.tenantId, { name: 'Race One' }),
      renameTenant(t.deps, { operatorId: b.operatorId, role: 'owner' }, tenant.tenantId, {
        name: 'Race Two',
      }),
    ]);
    const where = await blockedOrSettled(t.deps.db, 2, racing);
    holder.release();
    await holder.done;
    await racing;

    expect(where).toBe('blocked');
    const events = (await tenantEvents(tenant.tenantId)).map(
      (e) => e.data as Record<string, string>,
    );
    expect(events).toHaveLength(2);
    const first = events.find((e) => e.fromName === 'Race Start');
    const second = events.find((e) => e.fromName !== 'Race Start');
    expect(first).toBeDefined();
    expect(second).toMatchObject({ fromName: first?.toName });
    expect(new Set([first?.toName, second?.toName])).toEqual(new Set(['Race One', 'Race Two']));
    expect(await nameOf(tenant.tenantId)).toBe(second?.toName);
    expect(await operatorEvents(tenant.tenantId)).toHaveLength(2);
  });
});
