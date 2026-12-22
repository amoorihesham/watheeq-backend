import { beforeEach, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { blockedOrSettled, heldOpen } from '../../../test/support/lock-waiters.ts';
import {
  addActiveOperator,
  clearOperators,
  operatorSnapshot,
  runWhileActorChanges,
} from '../../../test/support/operators.ts';
import type { OperatorActor } from '../../core/operator-actor.ts';
import { Refusal } from '../../core/refusal.ts';
import { inviteOperator } from './invite-operator.ts';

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

describe('inviteOperator', () => {
  it('creates an invited operator with a 7-day enrol link, the email, and the event', async () => {
    const owner = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });

    const reply = await inviteOperator(t.deps, asOwner(owner.operatorId), {
      email: 'Reem@Watheeq.sa',
      name: 'Reem Al-Harbi',
      role: 'billing',
    });

    expect(reply).toMatchObject({
      email: 'reem@watheeq.sa',
      name: 'Reem Al-Harbi',
      role: 'billing',
      status: 'invited',
      authenticatorLinked: false,
      deactivatedAt: null,
    });
    const link = await t.deps.db
      .selectFrom('operator_links')
      .select(['purpose', 'expires_at'])
      .where('operator_id', '=', reply.id)
      .executeTakeFirstOrThrow();
    expect(link.purpose).toBe('enrol');
    expect(link.expires_at).toEqual(new Date(DEMO_INSTANT.getTime() + 7 * 24 * 3_600_000));
    expect(
      await t.deps.db
        .selectFrom('operator_outbox_emails')
        .select(['operator_id', 'template'])
        .execute(),
    ).toEqual([{ operator_id: reply.id, template: 'operator_invited' }]);
    expect(
      await t.deps.db
        .selectFrom('operator_events')
        .select(['action', 'operator_id', 'target_id', 'data'])
        .execute(),
    ).toEqual([
      {
        action: 'operator.invited',
        operator_id: owner.operatorId,
        target_id: reply.id,
        data: { role: 'billing' },
      },
    ]);
  });

  it('is 409 email_taken for an address an operator holds, in any case, writing nothing', async () => {
    const owner = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const before = await operatorSnapshot(t.deps.db);

    const refused = await refusal(
      inviteOperator(t.deps, asOwner(owner.operatorId), {
        email: owner.email.toUpperCase(),
        name: 'Copy',
        role: 'support',
      }),
    );

    expect(refused).toMatchObject({ kind: 'conflict', code: 'email_taken' });
    expect(await operatorSnapshot(t.deps.db)).toBe(before);
  });

  it('is 422 for a bad email or name, and 403 for Support, writing nothing', async () => {
    const owner = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const before = await operatorSnapshot(t.deps.db);
    const invite = (actor: OperatorActor, email: string, name: string) =>
      refusal(inviteOperator(t.deps, actor, { email, name, role: 'support' }));

    expect(await invite(asOwner(owner.operatorId), 'not-an-email', 'Reem')).toMatchObject({
      code: 'validation_failed',
      errors: [{ field: 'email', code: 'invalid_format' }],
    });
    expect(await invite(asOwner(owner.operatorId), 'a@watheeq.sa', '   ')).toMatchObject({
      code: 'validation_failed',
      errors: [{ field: 'name', code: 'invalid_format' }],
    });
    expect(
      await invite({ operatorId: owner.operatorId, role: 'support' }, 'a@watheeq.sa', 'A'),
    ).toMatchObject({ code: 'forbidden' });
    expect(await operatorSnapshot(t.deps.db)).toBe(before);
  });

  it('ends with one account when two Owners invite one address at once (guard: the on-conflict clause of insertInvitedOperator)', async () => {
    const a = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const b = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    // Both callers' rows are held, so both invitations are certainly in flight before either runs.
    const holder = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('operators')
        .select('id')
        .where('id', 'in', [a.operatorId, b.operatorId])
        .forUpdate()
        .execute(),
    );
    const invite = (owner: { operatorId: string }) =>
      inviteOperator(t.deps, asOwner(owner.operatorId), {
        email: 'twice@watheeq.sa',
        name: 'Twice',
        role: 'support',
      });
    const racing = Promise.allSettled([invite(a), invite(b)]);
    const where = await blockedOrSettled(t.deps.db, 2, racing);
    holder.release();
    await holder.done;
    const results = await racing;

    expect(where).toBe('blocked');
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(
      results
        .filter((r) => r.status === 'rejected')
        .map((r) => (r as PromiseRejectedResult).reason),
    ).toMatchObject([{ kind: 'conflict', code: 'email_taken' }]);
    expect(
      await t.deps.db
        .selectFrom('operators')
        .select('id')
        .where('email', '=', 'twice@watheeq.sa')
        .execute(),
    ).toHaveLength(1);
    expect(await t.deps.db.selectFrom('operator_links').selectAll().execute()).toHaveLength(1);
    expect(await t.deps.db.selectFrom('operator_outbox_emails').selectAll().execute()).toHaveLength(
      1,
    );
    expect(await t.deps.db.selectFrom('operator_events').select('action').execute()).toEqual([
      { action: 'operator.invited' },
    ]);
  });

  it.each([
    ['deactivated', 'unauthenticated'],
    ['demoted', 'forbidden'],
  ] as const)(
    'refuses a caller %s while the invitation waits, writing nothing (guard: the actor check of inviteOperator)',
    async (change, kind) => {
      const { where, error } = await runWhileActorChanges(t.deps, change, DEMO_INSTANT, (actor) =>
        inviteOperator(t.deps, actor, { email: 'late@watheeq.sa', name: 'Late', role: 'support' }),
      );

      expect(where).toBe('blocked');
      expect(error).toMatchObject({ kind });
      expect(
        await t.deps.db
          .selectFrom('operators')
          .select('id')
          .where('email', '=', 'late@watheeq.sa')
          .execute(),
      ).toEqual([]);
      expect(await t.deps.db.selectFrom('operator_outbox_emails').selectAll().execute()).toEqual(
        [],
      );
      expect(await t.deps.db.selectFrom('operator_events').selectAll().execute()).toEqual([]);
    },
  );
});
