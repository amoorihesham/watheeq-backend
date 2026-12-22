import { beforeEach, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { blockedOrSettled, heldOpen } from '../../../test/support/lock-waiters.ts';
import {
  addActiveOperator,
  addInvitedOwnerLast,
  addOperatorWithLink,
  clearOperators,
  operatorSnapshot,
  runWhileActorChanges,
} from '../../../test/support/operators.ts';
import type { OperatorActor } from '../../core/operator-actor.ts';
import { Refusal } from '../../core/refusal.ts';
import { insertOperatorSession } from '../queries.ts';
import { deactivateOperator } from './deactivate-operator.ts';

const t = useTestDeps();
const asOwner = (operatorId: string): OperatorActor => ({ operatorId, role: 'owner' });

beforeEach(() => clearOperators(t.ownerUrl));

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

  it('lets an Owner deactivate their own account while another active Owner remains', async () => {
    const a = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });

    const reply = await deactivateOperator(t.deps, asOwner(a.operatorId), a.operatorId);

    expect(reply.status).toBe('deactivated');
    expect(await actions()).toEqual(['operator.deactivated']);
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
  // Holding the parked Owner row with FOR UPDATE parks every command that locks the Owner rows
  // after the two active Owners: both queue behind it holding or awaiting the active Owners' rows.
  async function parkedOwners() {
    const a = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const b = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const parked = await addInvitedOwnerLast(t.deps.db, DEMO_INSTANT);
    const holder = await heldOpen(t.deps.db, (tx) =>
      tx.selectFrom('operators').select('id').where('id', '=', parked).forUpdate().execute(),
    );
    return { a: a.operatorId, b: b.operatorId, holder };
  }

  const activeOwners = () =>
    t.deps.db
      .selectFrom('operators')
      .select('id')
      .where('status', '=', 'active')
      .where('role', '=', 'owner')
      .execute();

  it('ends with one active Owner when two Owners deactivate themselves at once (guard: the Owner-rows lock of deactivateOperator)', async () => {
    const { a, b, holder } = await parkedOwners();
    const racing = Promise.allSettled([
      deactivateOperator(t.deps, asOwner(a), a),
      deactivateOperator(t.deps, asOwner(b), b),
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
    expect(await activeOwners()).toHaveLength(1);
    expect(await actions()).toEqual(['operator.deactivated']);
  });

  it('refuses the Owner deactivated by the other while both deactivate each other (guard: the actor check of deactivateOperator)', async () => {
    const { a, b, holder } = await parkedOwners();
    const racing = Promise.allSettled([
      deactivateOperator(t.deps, asOwner(b), a),
      deactivateOperator(t.deps, asOwner(a), b),
    ]);
    const where = await blockedOrSettled(t.deps.db, 2, racing);
    holder.release();
    await holder.done;
    const results = await racing;

    expect(where).toBe('blocked');
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toMatchObject({ kind: 'unauthenticated' });
    expect(await activeOwners()).toHaveLength(1);
    expect(await actions()).toEqual(['operator.deactivated']);
  });

  it.each([
    ['deactivated', 'unauthenticated'],
    ['demoted', 'forbidden'],
  ] as const)(
    'refuses a caller %s while the command waits, writing nothing (guard: the actor check of deactivateOperator)',
    async (change, kind) => {
      await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
      const target = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });

      const { where, error } = await runWhileActorChanges(t.deps, change, DEMO_INSTANT, (actor) =>
        deactivateOperator(t.deps, actor, target.operatorId),
      );

      expect(where).toBe('blocked');
      expect(error).toMatchObject({ kind });
      expect(
        await t.deps.db
          .selectFrom('operators')
          .select('status')
          .where('id', '=', target.operatorId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ status: 'active' });
      expect(await actions()).toEqual([]);
    },
  );
});
