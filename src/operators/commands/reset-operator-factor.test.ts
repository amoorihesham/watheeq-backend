import { beforeEach, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { blockedOrSettled, heldOpen } from '../../../test/support/lock-waiters.ts';
import {
  addActiveOperator,
  addInvitedOwnerLast,
  addOperatorWithLink,
  authenticatorCode,
  clearOperators,
  operatorSnapshot,
  runWhileActorChanges,
  secretOfUri,
} from '../../../test/support/operators.ts';
import { TEST_PASSWORD } from '../../../test/support/tenant.ts';
import type { OperatorActor } from '../../core/operator-actor.ts';
import { Refusal } from '../../core/refusal.ts';
import { lockOperatorStatus } from '../queries.ts';
import { deactivateOperator } from './deactivate-operator.ts';
import { finishOperatorEnrolment } from './finish-operator-enrolment.ts';
import { operatorLogin } from './login.ts';
import { resetOperatorFactor } from './reset-operator-factor.ts';
import { startOperatorEnrolment } from './start-operator-enrolment.ts';

const t = useTestDeps();
const IP = '203.0.113.7';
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

const outbox = () =>
  t.deps.db
    .selectFrom('operator_outbox_emails')
    .select(['operator_id', 'template', 'link_path'])
    .execute();

describe('resetOperatorFactor', () => {
  it('clears the secret, ends the sessions, emails a 24-hour relink link, and records the event', async () => {
    const owner = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const target = await addActiveOperator(t.deps, { at: DEMO_INSTANT });
    await t.deps.db
      .updateTable('operators')
      .set({ totp_last_step: 5 })
      .where('id', '=', target.operatorId)
      .execute();
    await t.deps.db
      .insertInto('operator_sessions')
      .values({
        id_hash: Buffer.alloc(32, 1),
        operator_id: target.operatorId,
        created_at: DEMO_INSTANT,
        last_seen_at: DEMO_INSTANT,
      })
      .execute();

    const reply = await resetOperatorFactor(t.deps, asOwner(owner.operatorId), target.operatorId);

    expect(reply).toMatchObject({
      id: target.operatorId,
      status: 'active',
      authenticatorLinked: false,
    });
    const row = await t.deps.db
      .selectFrom('operators')
      .select(['totp_secret', 'totp_last_step', 'password_hash'])
      .where('id', '=', target.operatorId)
      .executeTakeFirstOrThrow();
    expect(row.totp_secret).toBeNull();
    expect(row.totp_last_step).toBeNull();
    expect(row.password_hash).not.toBeNull();
    expect(await t.deps.db.selectFrom('operator_sessions').selectAll().execute()).toEqual([]);
    const link = await t.deps.db
      .selectFrom('operator_links')
      .select(['purpose', 'expires_at'])
      .where('operator_id', '=', target.operatorId)
      .executeTakeFirstOrThrow();
    expect(link.purpose).toBe('relink');
    expect(link.expires_at).toEqual(new Date(DEMO_INSTANT.getTime() + 24 * 3_600_000));
    const emails = await outbox();
    expect(emails).toMatchObject([{ operator_id: target.operatorId, template: 'operator_relink' }]);
    expect(emails[0]?.link_path).toMatch(/^\/relink\?token=/);
    expect(
      await t.deps.db
        .selectFrom('operator_events')
        .select(['action', 'operator_id', 'target_id', 'data'])
        .execute(),
    ).toEqual([
      {
        action: 'operator.factor_reset',
        operator_id: owner.operatorId,
        target_id: target.operatorId,
        data: {},
      },
    ]);
  });

  it('refuses the old authenticator afterwards, and the emailed link relinks a new one', async () => {
    const owner = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const target = await addActiveOperator(t.deps, { at: DEMO_INSTANT });
    await resetOperatorFactor(t.deps, asOwner(owner.operatorId), target.operatorId);

    const oldCode = authenticatorCode(target.secret, DEMO_INSTANT);
    expect(
      await refusal(
        operatorLogin(t.deps, {
          email: target.email,
          password: TEST_PASSWORD,
          code: oldCode,
          ip: IP,
        }),
      ),
    ).toMatchObject({ code: 'invalid_credentials' });

    const path = (await outbox())[0]?.link_path ?? '';
    const token = new URL(path, 'http://x').searchParams.get('token') ?? '';
    const started = await startOperatorEnrolment(t.deps, { token });
    expect(started).toMatchObject({ purpose: 'relink', email: target.email });
    const newSecret = secretOfUri(started.otpauthUri);
    const finished = await finishOperatorEnrolment(t.deps, {
      token,
      password: TEST_PASSWORD,
      code: authenticatorCode(newSecret, DEMO_INSTANT),
      ip: IP,
    });
    expect(finished.operator.id).toBe(target.operatorId);
    expect(
      (
        await operatorLogin(t.deps, {
          email: target.email,
          password: TEST_PASSWORD,
          code: authenticatorCode(newSecret, DEMO_INSTANT, 1),
          ip: IP,
        })
      ).operator.id,
    ).toBe(target.operatorId);
  });

  it('replaces the operator earlier link, so only the newest link works', async () => {
    const owner = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const { operatorId, token: first } = await addOperatorWithLink(t.deps.db, {
      purpose: 'relink',
      at: DEMO_INSTANT,
    });

    await resetOperatorFactor(t.deps, asOwner(owner.operatorId), operatorId);

    expect(await refusal(startOperatorEnrolment(t.deps, { token: first }))).toMatchObject({
      code: 'token_invalid',
    });
    expect(await t.deps.db.selectFrom('operator_links').selectAll().execute()).toHaveLength(1);
  });

  it('refuses an invited, a deactivated, and an unknown operator, and Support, writing nothing', async () => {
    const owner = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    await addInvitedOwnerLast(t.deps.db, DEMO_INSTANT);
    const invited = await addOperatorWithLink(t.deps.db, { purpose: 'enrol', at: DEMO_INSTANT });
    const gone = await addActiveOperator(t.deps, { at: DEMO_INSTANT });
    await deactivateOperator(t.deps, asOwner(owner.operatorId), gone.operatorId);
    const before = await operatorSnapshot(t.deps.db);
    const reset = (actor: OperatorActor, id: string) =>
      refusal(resetOperatorFactor(t.deps, actor, id));

    for (const id of [invited.operatorId, gone.operatorId]) {
      expect(await reset(asOwner(owner.operatorId), id)).toMatchObject({
        kind: 'conflict',
        code: 'invalid_transition',
      });
    }
    expect(
      await reset(asOwner(owner.operatorId), '019e0000-0000-7000-8000-000000000000'),
    ).toMatchObject({ code: 'not_found' });
    expect(
      await reset({ operatorId: owner.operatorId, role: 'billing' }, gone.operatorId),
    ).toMatchObject({ code: 'forbidden' });
    expect(await operatorSnapshot(t.deps.db)).toBe(before);
  });
});

describe('resetOperatorFactor: the caller own account', () => {
  it('is 409 invalid_transition, writing nothing (an own reset would end the only session able to undo it)', async () => {
    const owner = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    await t.deps.db
      .insertInto('operator_sessions')
      .values({
        id_hash: Buffer.alloc(32, 1),
        operator_id: owner.operatorId,
        created_at: DEMO_INSTANT,
        last_seen_at: DEMO_INSTANT,
      })
      .execute();
    const before = await operatorSnapshot(t.deps.db);

    const refused = await refusal(
      resetOperatorFactor(t.deps, asOwner(owner.operatorId), owner.operatorId),
    );

    expect(refused).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
    expect(await operatorSnapshot(t.deps.db)).toBe(before);
  });
});

describe('resetOperatorFactor: races', () => {
  it('waits for a deactivation of the same operator, then refuses (guard: the operator-row lock of resetOperatorFactor)', async () => {
    const target = await addActiveOperator(t.deps, { at: DEMO_INSTANT });
    const actor = (await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' })).operatorId;
    const parked = await addInvitedOwnerLast(t.deps.db, DEMO_INSTANT);
    // The deactivation locks its target, then waits for the parked Owner row: it holds the target
    // row while the reset arrives, so the reset certainly overlaps it.
    const holder = await heldOpen(t.deps.db, (tx) => lockOperatorStatus(tx, parked));
    const deactivation = deactivateOperator(t.deps, asOwner(actor), target.operatorId);
    const first = await blockedOrSettled(t.deps.db, 1, deactivation);
    const reset = refusal(resetOperatorFactor(t.deps, asOwner(actor), target.operatorId));
    const both = await blockedOrSettled(t.deps.db, 2, reset);
    holder.release();
    await holder.done;

    expect([first, both]).toEqual(['blocked', 'blocked']);
    expect((await deactivation).status).toBe('deactivated');
    expect(await reset).toMatchObject({ code: 'invalid_transition' });
    expect(await t.deps.db.selectFrom('operator_links').selectAll().execute()).toEqual([]);
    expect(await outbox()).toEqual([]);
    expect(
      (await t.deps.db.selectFrom('operator_events').select('action').execute()).map(
        (e) => e.action,
      ),
    ).toEqual(['operator.deactivated']);
  });

  it.each([
    ['deactivated', 'unauthenticated'],
    ['demoted', 'forbidden'],
  ] as const)(
    'refuses a caller %s while the reset waits, writing nothing (guard: the actor check of resetOperatorFactor)',
    async (change, kind) => {
      const target = await addActiveOperator(t.deps, { at: DEMO_INSTANT });

      const { where, error } = await runWhileActorChanges(t.deps, change, DEMO_INSTANT, (actor) =>
        resetOperatorFactor(t.deps, actor, target.operatorId),
      );

      expect(where).toBe('blocked');
      expect(error).toMatchObject({ kind });
      expect(
        await t.deps.db
          .selectFrom('operators')
          .select('totp_secret')
          .where('id', '=', target.operatorId)
          .executeTakeFirstOrThrow(),
      ).not.toEqual({ totp_secret: null });
      expect(await t.deps.db.selectFrom('operator_links').selectAll().execute()).toEqual([]);
      expect(await outbox()).toEqual([]);
      expect(await t.deps.db.selectFrom('operator_events').selectAll().execute()).toEqual([]);
    },
  );
});
