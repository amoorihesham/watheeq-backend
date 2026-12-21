import { beforeEach, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { blockedOrSettled, heldOpen } from '../../../test/support/lock-waiters.ts';
import {
  addActiveOperator,
  addInvitedOwnerLast,
  clearOperators,
  operatorSnapshot,
} from '../../../test/support/operators.ts';
import type { OperatorActor } from '../../core/operator-actor.ts';
import { Refusal } from '../../core/refusal.ts';
import { changeOperatorRole } from './change-operator-role.ts';
import { deactivateOperator } from './deactivate-operator.ts';

const t = useTestDeps();
const asOwner = (operatorId: string): OperatorActor => ({ operatorId, role: 'owner' });

beforeEach(() => clearOperators(t.deps.db));

async function refusal(run: Promise<unknown>) {
  const error = await run.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof Refusal)) throw new Error(`expected a Refusal, got ${String(error)}`);
  return error;
}

describe('changeOperatorRole', () => {
  it('changes the role and records the old and the new one', async () => {
    const owner = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const target = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });

    const reply = await changeOperatorRole(
      t.deps,
      asOwner(owner.operatorId),
      target.operatorId,
      'billing',
    );

    expect(reply).toMatchObject({ id: target.operatorId, role: 'billing', status: 'active' });
    const events = await t.deps.db.selectFrom('operator_events').selectAll().execute();
    expect(events).toMatchObject([
      {
        action: 'operator.role_changed',
        operator_id: owner.operatorId,
        target_id: target.operatorId,
        data: { fromRole: 'support', toRole: 'billing' },
      },
    ]);
  });

  it('lets an Owner step down while another active Owner remains', async () => {
    const a = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });

    const reply = await changeOperatorRole(t.deps, asOwner(a.operatorId), a.operatorId, 'support');

    expect(reply.role).toBe('support');
  });

  it('answers the same role unchanged and writes nothing', async () => {
    const owner = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const target = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });
    const before = await operatorSnapshot(t.deps.db);

    const reply = await changeOperatorRole(
      t.deps,
      asOwner(owner.operatorId),
      target.operatorId,
      'support',
    );

    expect(reply.role).toBe('support');
    expect(await operatorSnapshot(t.deps.db)).toBe(before);
  });

  it('refuses the last active Owner, a deactivated operator, an unknown one, and Support, writing nothing', async () => {
    const owner = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    await addInvitedOwnerLast(t.deps.db, DEMO_INSTANT);
    const gone = await addActiveOperator(t.deps, { at: DEMO_INSTANT });
    await deactivateOperator(t.deps, asOwner(owner.operatorId), gone.operatorId);
    const before = await operatorSnapshot(t.deps.db);
    const change = (actor: OperatorActor, id: string) =>
      refusal(changeOperatorRole(t.deps, actor, id, 'billing'));

    expect(await change(asOwner(owner.operatorId), owner.operatorId)).toMatchObject({
      kind: 'conflict',
      code: 'is_last_owner',
    });
    expect(await change(asOwner(owner.operatorId), gone.operatorId)).toMatchObject({
      kind: 'conflict',
      code: 'invalid_transition',
    });
    expect(
      await change(asOwner(owner.operatorId), '019e0000-0000-7000-8000-000000000000'),
    ).toMatchObject({ code: 'not_found' });
    expect(
      await change({ operatorId: owner.operatorId, role: 'support' }, gone.operatorId),
    ).toMatchObject({ code: 'forbidden' });
    expect(await operatorSnapshot(t.deps.db)).toBe(before);
  });
});

describe('changeOperatorRole: races', () => {
  it('ends with one active Owner when two Owners step down at once (guard: the Owner-rows lock of changeOperatorRole)', async () => {
    const a = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const b = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const parked = await addInvitedOwnerLast(t.deps.db, DEMO_INSTANT);
    // Holding the third Owner row with FOR UPDATE parks both commands: with the Owner rows locked
    // they wait for it before counting; without that lock they count, write, and wait for it at the
    // event's foreign key, so both would have counted the other as still an Owner.
    const holder = await heldOpen(t.deps.db, (tx) =>
      tx.selectFrom('operators').select('id').where('id', '=', parked).forUpdate().execute(),
    );
    const racing = Promise.allSettled([
      changeOperatorRole(t.deps, asOwner(parked), a.operatorId, 'support'),
      changeOperatorRole(t.deps, asOwner(parked), b.operatorId, 'support'),
    ]);
    const where = await blockedOrSettled(t.deps.db, 2, racing);
    holder.release();
    await holder.done;
    const results = await racing;

    expect(where).toBe('blocked');
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toMatchObject({ code: 'is_last_owner' });
    const owners = await t.deps.db
      .selectFrom('operators')
      .select('id')
      .where('status', '=', 'active')
      .where('role', '=', 'owner')
      .execute();
    expect(owners).toHaveLength(1);
  });
});
