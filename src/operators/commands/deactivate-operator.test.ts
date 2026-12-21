import { beforeEach, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { blockedOrSettled, heldOpen } from '../../../test/support/lock-waiters.ts';
import {
  addActiveOperator,
  addInvitedOwnerLast,
  addOperatorWithLink,
  clearOperators,
  operatorSnapshot,
} from '../../../test/support/operators.ts';
import type { OperatorActor } from '../../core/operator-actor.ts';
import { Refusal } from '../../core/refusal.ts';
import { insertOperatorSession } from '../queries.ts';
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

const actions = async () =>
  (await t.deps.db.selectFrom('operator_events').select('action').execute()).map((e) => e.action);

describe('deactivateOperator', () => {
  it('deactivates, deletes the sessions and the live link, and records the event', async () => {
    const owner = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const { operatorId } = await addOperatorWithLink(t.deps.db, {
      purpose: 'relink',
      at: DEMO_INSTANT,
    });
    await insertOperatorSession(t.deps.db, {
      idHash: Buffer.alloc(32, 1),
      operatorId,
      at: DEMO_INSTANT,
    });

    const reply = await deactivateOperator(t.deps, asOwner(owner.operatorId), operatorId);

    expect(reply).toMatchObject({
      id: operatorId,
      status: 'deactivated',
      deactivatedAt: DEMO_INSTANT.toISOString(),
    });
    expect(await t.deps.db.selectFrom('operator_links').selectAll().execute()).toEqual([]);
    expect(await t.deps.db.selectFrom('operator_sessions').selectAll().execute()).toEqual([]);
    const events = await t.deps.db.selectFrom('operator_events').selectAll().execute();
    expect(events).toMatchObject([
      {
        action: 'operator.deactivated',
        operator_id: owner.operatorId,
        target_type: 'operator',
        target_id: operatorId,
        data: {},
      },
    ]);
  });

  it('answers an operator already deactivated unchanged and writes nothing', async () => {
    const owner = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const gone = await addActiveOperator(t.deps, { at: DEMO_INSTANT });
    await deactivateOperator(t.deps, asOwner(owner.operatorId), gone.operatorId);
    const before = await operatorSnapshot(t.deps.db);

    const again = await deactivateOperator(t.deps, asOwner(owner.operatorId), gone.operatorId);

    expect(again.status).toBe('deactivated');
    expect(await operatorSnapshot(t.deps.db)).toBe(before);
  });

  it('refuses the last active Owner, even beside an Owner who is not active, writing nothing', async () => {
    const only = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    await addInvitedOwnerLast(t.deps.db, DEMO_INSTANT);
    const before = await operatorSnapshot(t.deps.db);

    const refused = await refusal(
      deactivateOperator(t.deps, asOwner(only.operatorId), only.operatorId),
    );

    expect(refused).toMatchObject({ kind: 'conflict', code: 'is_last_owner' });
    expect(await operatorSnapshot(t.deps.db)).toBe(before);
  });

  it('refuses an unknown operator and a Support or Billing caller, writing nothing', async () => {
    const owner = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const target = await addActiveOperator(t.deps, { at: DEMO_INSTANT });
    const before = await operatorSnapshot(t.deps.db);

    expect(
      await refusal(
        deactivateOperator(
          t.deps,
          asOwner(owner.operatorId),
          '019e0000-0000-7000-8000-000000000000',
        ),
      ),
    ).toMatchObject({ code: 'not_found' });
    for (const role of ['support', 'billing'] as const) {
      expect(
        await refusal(
          deactivateOperator(t.deps, { operatorId: owner.operatorId, role }, target.operatorId),
        ),
      ).toMatchObject({ code: 'forbidden' });
    }
    expect(await operatorSnapshot(t.deps.db)).toBe(before);
  });
});

describe('deactivateOperator: races', () => {
  it('ends with one active Owner when two Owners are deactivated at once (guard: the Owner-rows lock of deactivateOperator)', async () => {
    const a = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const b = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const parked = await addInvitedOwnerLast(t.deps.db, DEMO_INSTANT);
    // Holding the third Owner row with FOR UPDATE parks both commands: with the Owner rows locked
    // they wait for it before counting; without that lock they count, write, and wait for it at the
    // event's foreign key, so both would have counted the other as still active.
    const holder = await heldOpen(t.deps.db, (tx) =>
      tx.selectFrom('operators').select('id').where('id', '=', parked).forUpdate().execute(),
    );
    const racing = Promise.allSettled([
      deactivateOperator(t.deps, asOwner(parked), a.operatorId),
      deactivateOperator(t.deps, asOwner(parked), b.operatorId),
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
    const active = await t.deps.db
      .selectFrom('operators')
      .select('id')
      .where('status', '=', 'active')
      .execute();
    expect(active).toHaveLength(1);
    expect(await actions()).toEqual(['operator.deactivated']);
  });
});
