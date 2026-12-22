import { sql } from 'kysely';
import { beforeEach, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { blockedOrSettled, heldOpen } from '../../../test/support/lock-waiters.ts';
import {
  addActiveOperator,
  addInvitedOwnerLast,
  addOperatorWithLink,
  authenticatorCode,
  clearOperators,
  operatorFailureCount,
  operatorSnapshot,
  secretOfUri,
} from '../../../test/support/operators.ts';
import { TEST_PASSWORD } from '../../../test/support/tenant.ts';
import { verifyPassword } from '../../auth/password.ts';
import { hashToken } from '../../auth/verification-token.ts';
import { Refusal } from '../../core/refusal.ts';
import { open } from '../../platform/crypto/seal.ts';
import { createDb } from '../../platform/db/db.ts';
import { stepAt } from '../core/totp.ts';
import { lockOperatorLoginCountsOf, lockOperatorStatus } from '../queries.ts';
import { deactivateOperator } from './deactivate-operator.ts';
import { finishOperatorEnrolment } from './finish-operator-enrolment.ts';
import { OPERATOR_ACCOUNT_FAILURE_LIMIT } from './reserve-operator-attempt.ts';
import { startOperatorEnrolment } from './start-operator-enrolment.ts';

let current = DEMO_INSTANT;
const t = useTestDeps({ now: () => current });
const IP = '203.0.113.7';
const NEW_PASSWORD = 'a-brand-new-passphrase';

beforeEach(async () => {
  current = DEMO_INSTANT;
  await clearOperators(t.ownerUrl);
});

const snapshot = () => operatorSnapshot(t.deps.db);
const failureCount = () => operatorFailureCount(t.deps.db);

async function start(token: string) {
  const reply = await startOperatorEnrolment(t.deps, { token });
  return { ...reply, secret: secretOfUri(reply.otpauthUri) };
}

const finish = (token: string, password: string, code: string) =>
  finishOperatorEnrolment(t.deps, { token, password, code, ip: IP });

async function refusal(run: Promise<unknown>) {
  const error = await run.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof Refusal)) throw new Error(`expected a Refusal, got ${String(error)}`);
  return error;
}

describe('finishOperatorEnrolment: first invite', () => {
  it('makes the operator active with the password, the sealed secret, and one session', async () => {
    const { token, operatorId, email } = await addOperatorWithLink(t.deps.db, {
      purpose: 'enrol',
      at: DEMO_INSTANT,
    });
    const { secret } = await start(token);

    const done = await finish(token, NEW_PASSWORD, authenticatorCode(secret, DEMO_INSTANT));

    expect(done.operator).toEqual({ id: operatorId, email, name: 'Reem', role: 'support' });
    const operator = await t.deps.db
      .selectFrom('operators')
      .selectAll()
      .where('id', '=', operatorId)
      .executeTakeFirstOrThrow();
    expect(operator.status).toBe('active');
    expect(await verifyPassword(NEW_PASSWORD, operator.password_hash ?? '')).toBe(true);
    expect(open(operator.totp_secret ?? '', t.deps.config.OPERATOR_SECRET_KEY)).toBe(secret);
    expect(Number(operator.totp_last_step)).toBe(stepAt(DEMO_INSTANT));
    expect(await t.deps.db.selectFrom('operator_links').selectAll().execute()).toEqual([]);
    const sessions = await t.deps.db.selectFrom('operator_sessions').selectAll().execute();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.id_hash.equals(hashToken(done.sessionId))).toBe(true);
    expect(sessions[0]).toMatchObject({ operator_id: operatorId, created_at: DEMO_INSTANT });
  });

  it('accepts a code one step either side and refuses two', async () => {
    for (const [steps, accepted] of [
      [-1, true],
      [1, true],
      [-2, false],
      [2, false],
    ] as const) {
      await clearOperators(t.ownerUrl);
      const { token } = await addOperatorWithLink(t.deps.db, {
        purpose: 'enrol',
        at: DEMO_INSTANT,
      });
      const { secret } = await start(token);
      const run = finish(token, NEW_PASSWORD, authenticatorCode(secret, DEMO_INSTANT, steps));
      if (accepted) await run;
      else expect(await refusal(run)).toMatchObject({ code: 'invalid_credentials' });
    }
  });

  it('refuses a short or common new password with 422, counts nothing, and leaves the link', async () => {
    const { token } = await addOperatorWithLink(t.deps.db, { purpose: 'enrol', at: DEMO_INSTANT });
    const { secret } = await start(token);
    const code = authenticatorCode(secret, DEMO_INSTANT);
    const before = await snapshot();

    const short = await refusal(finish(token, 'too-short', code));
    expect(short.errors).toEqual([{ field: 'password', code: 'too_short' }]);
    const common = await refusal(finish(token, 'Qwerty123456', code));
    expect(common.errors).toEqual([{ field: 'password', code: 'password_too_common' }]);

    expect(await snapshot()).toBe(before);
    expect(await failureCount()).toBe(0);
  });

  it('leaves the link usable after a wrong code, and counts the failure', async () => {
    const { token } = await addOperatorWithLink(t.deps.db, { purpose: 'enrol', at: DEMO_INSTANT });
    const { secret } = await start(token);
    const right = authenticatorCode(secret, DEMO_INSTANT);
    const wrong = right === '000000' ? '000001' : '000000';
    const before = await snapshot();

    expect(await refusal(finish(token, NEW_PASSWORD, wrong))).toMatchObject({
      kind: 'unauthenticated',
      code: 'invalid_credentials',
    });
    expect(await snapshot()).toBe(before);
    expect(await failureCount()).toBe(1);

    await finish(token, NEW_PASSWORD, right);
    expect(await t.deps.db.selectFrom('operator_sessions').selectAll().execute()).toHaveLength(1);
    expect(await failureCount()).toBe(0);
  });

  it('refuses a finish on a link that never started, as a wrong code', async () => {
    const { token } = await addOperatorWithLink(t.deps.db, { purpose: 'enrol', at: DEMO_INSTANT });
    const before = await snapshot();
    expect(await refusal(finish(token, NEW_PASSWORD, '123456'))).toMatchObject({
      code: 'invalid_credentials',
    });
    expect(await snapshot()).toBe(before);
  });

  it('answers 429 after the limit, even for the right code, and writes nothing more', async () => {
    const { token } = await addOperatorWithLink(t.deps.db, { purpose: 'enrol', at: DEMO_INSTANT });
    const { secret } = await start(token);
    const right = authenticatorCode(secret, DEMO_INSTANT);
    const wrong = right === '000000' ? '000001' : '000000';
    for (let i = 0; i < OPERATOR_ACCOUNT_FAILURE_LIMIT; i++) {
      await refusal(finish(token, NEW_PASSWORD, wrong));
    }
    const before = await snapshot();

    const limited = await refusal(finish(token, NEW_PASSWORD, right));
    expect(limited).toMatchObject({ kind: 'rate_limited', code: 'too_many_attempts' });
    expect(limited.retryAfterSeconds).toBe(15 * 60);
    expect(await snapshot()).toBe(before);
    expect(await failureCount()).toBe(OPERATOR_ACCOUNT_FAILURE_LIMIT);
  });

  it('is token_invalid for an expired link, a used link, and a deactivated operator, writing nothing', async () => {
    const expired = await addOperatorWithLink(t.deps.db, { purpose: 'enrol', at: DEMO_INSTANT });
    const deactivated = await addOperatorWithLink(t.deps.db, {
      purpose: 'enrol',
      at: DEMO_INSTANT,
      status: 'deactivated',
    });
    const used = await addOperatorWithLink(t.deps.db, { purpose: 'enrol', at: DEMO_INSTANT });
    const { secret } = await start(used.token);
    await finish(used.token, NEW_PASSWORD, authenticatorCode(secret, DEMO_INSTANT));
    const before = await snapshot();

    expect(await refusal(finish(used.token, NEW_PASSWORD, '123456'))).toMatchObject({
      code: 'token_invalid',
    });
    expect(await refusal(finish(deactivated.token, NEW_PASSWORD, '123456'))).toMatchObject({
      code: 'token_invalid',
    });
    current = new Date(DEMO_INSTANT.getTime() + 7 * 24 * 3_600_000 + 1);
    expect(await refusal(finish(expired.token, NEW_PASSWORD, '123456'))).toMatchObject({
      code: 'token_invalid',
    });
    expect(await snapshot()).toBe(before);
    expect(await failureCount()).toBe(0);
  });

  it('is token_invalid for an active operator holding an enrol link, and sets no password (guard: the invited condition of the write)', async () => {
    const { token } = await addOperatorWithLink(t.deps.db, {
      purpose: 'enrol',
      at: DEMO_INSTANT,
      status: 'active',
    });
    const { secret } = await start(token);
    const code = authenticatorCode(secret, DEMO_INSTANT);
    const before = await snapshot();

    expect(await refusal(finish(token, NEW_PASSWORD, code))).toMatchObject({
      code: 'token_invalid',
    });
    expect(await snapshot()).toBe(before);
  });
});

describe('finishOperatorEnrolment: relink', () => {
  it('keeps the password, replaces the secret, and starts a session', async () => {
    const { token, operatorId } = await addOperatorWithLink(t.deps.db, {
      purpose: 'relink',
      at: DEMO_INSTANT,
    });
    const hashBefore = (
      await t.deps.db.selectFrom('operators').select('password_hash').executeTakeFirstOrThrow()
    ).password_hash;
    const { secret, purpose } = await start(token);
    expect(purpose).toBe('relink');

    const done = await finish(token, TEST_PASSWORD, authenticatorCode(secret, DEMO_INSTANT));

    const operator = await t.deps.db
      .selectFrom('operators')
      .selectAll()
      .where('id', '=', operatorId)
      .executeTakeFirstOrThrow();
    expect(operator.status).toBe('active');
    expect(operator.password_hash).toBe(hashBefore);
    expect(open(operator.totp_secret ?? '', t.deps.config.OPERATOR_SECRET_KEY)).toBe(secret);
    expect(done.sessionId).not.toBe('');
    expect(await t.deps.db.selectFrom('operator_sessions').selectAll().execute()).toHaveLength(1);
    expect(await t.deps.db.selectFrom('operator_links').selectAll().execute()).toEqual([]);
  });

  it('refuses a wrong password with 401, leaves the link usable, and counts the failure', async () => {
    const { token } = await addOperatorWithLink(t.deps.db, { purpose: 'relink', at: DEMO_INSTANT });
    const { secret } = await start(token);
    const code = authenticatorCode(secret, DEMO_INSTANT);
    const before = await snapshot();

    expect(await refusal(finish(token, 'not-the-password-123', code))).toMatchObject({
      code: 'invalid_credentials',
    });
    expect(await snapshot()).toBe(before);
    expect(await failureCount()).toBe(1);

    await finish(token, TEST_PASSWORD, code);
    expect(await t.deps.db.selectFrom('operator_sessions').selectAll().execute()).toHaveLength(1);
  });

  it('is token_invalid for a deactivated operator and an expired link, writing nothing', async () => {
    const deactivated = await addOperatorWithLink(t.deps.db, {
      purpose: 'relink',
      at: DEMO_INSTANT,
      status: 'deactivated',
    });
    const expired = await addOperatorWithLink(t.deps.db, { purpose: 'relink', at: DEMO_INSTANT });
    const before = await snapshot();

    expect(await refusal(finish(deactivated.token, TEST_PASSWORD, '123456'))).toMatchObject({
      code: 'token_invalid',
    });
    current = new Date(DEMO_INSTANT.getTime() + 24 * 3_600_000 + 1);
    expect(await refusal(finish(expired.token, TEST_PASSWORD, '123456'))).toMatchObject({
      code: 'token_invalid',
    });
    expect(await snapshot()).toBe(before);
  });
});

describe('finishOperatorEnrolment: races', () => {
  it('leaves a deactivated operator deactivated with no session (guard: the status condition of the finish write)', async () => {
    const { token, operatorId } = await addOperatorWithLink(t.deps.db, {
      purpose: 'enrol',
      at: DEMO_INSTANT,
    });
    const { secret } = await start(token);
    const code = authenticatorCode(secret, DEMO_INSTANT);
    // The deactivation has written but not committed: the finish's plain reads still see `invited`.
    const deactivation = await heldOpen(t.deps.db, (tx) =>
      tx
        .updateTable('operators')
        .set({ status: 'deactivated', deactivated_at: DEMO_INSTANT })
        .where('id', '=', operatorId)
        .execute(),
    );
    const racing = refusal(finish(token, NEW_PASSWORD, code));
    const where = await blockedOrSettled(t.deps.db, 1, racing);
    deactivation.release();
    await deactivation.done;

    expect(where).toBe('blocked');
    expect(await racing).toMatchObject({ code: 'token_invalid' });
    const operator = await t.deps.db
      .selectFrom('operators')
      .select(['status', 'password_hash', 'totp_secret'])
      .where('id', '=', operatorId)
      .executeTakeFirstOrThrow();
    expect(operator).toEqual({ status: 'deactivated', password_hash: null, totp_secret: null });
    expect(await t.deps.db.selectFrom('operator_sessions').selectAll().execute()).toEqual([]);
  });

  it.each(['enrol', 'relink'] as const)(
    'ends with one session when two %s finishes use one link at once (guard: the link take)',
    async (purpose) => {
      const { token, operatorId } = await addOperatorWithLink(t.deps.db, {
        purpose,
        at: DEMO_INSTANT,
      });
      const { secret } = await start(token);
      const code = authenticatorCode(secret, DEMO_INSTANT);
      const password = purpose === 'enrol' ? NEW_PASSWORD : TEST_PASSWORD;
      // Holding the operator row parks both finishes at their first lock, so they certainly overlap.
      const holder = await heldOpen(t.deps.db, (tx) => lockOperatorStatus(tx, operatorId));
      const racing = Promise.allSettled([
        finish(token, password, code),
        finish(token, password, code),
      ]);
      const where = await blockedOrSettled(t.deps.db, 2, racing);
      holder.release();
      await holder.done;
      const results = await racing;

      expect(where).toBe('blocked');
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(rejected).toHaveLength(1);
      expect(rejected[0]?.reason).toMatchObject({ code: 'token_invalid' });
      const sessions = await t.deps.db
        .selectFrom('operator_sessions')
        .selectAll()
        .where('operator_id', '=', operatorId)
        .execute();
      expect(sessions).toHaveLength(1);
    },
  );

  it('waits for a deactivation that holds the operator row, then finds the link gone (guard: the operator-row lock)', async () => {
    const { token, operatorId } = await addOperatorWithLink(t.deps.db, {
      purpose: 'enrol',
      at: DEMO_INSTANT,
    });
    const { secret } = await start(token);
    const code = authenticatorCode(secret, DEMO_INSTANT);
    const actor = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const parked = await addInvitedOwnerLast(t.deps.db, DEMO_INSTANT);
    // The real deactivation locks the operator row, then waits for the parked Owner row: it holds
    // the operator row while the finish runs. Without the finish's own lock on that row, the
    // finish takes the link first and waits for the row, and the deactivation then waits for the
    // link: a circle (40P01).
    const holder = await heldOpen(t.deps.db, (tx) => lockOperatorStatus(tx, parked));
    const deactivation = deactivateOperator(
      t.deps,
      { operatorId: actor.operatorId, role: 'owner' },
      operatorId,
    );
    const deactivationParked = await blockedOrSettled(t.deps.db, 1, deactivation);
    const racing = refusal(finish(token, NEW_PASSWORD, code));
    const bothParked = await blockedOrSettled(t.deps.db, 2, racing);
    holder.release();
    await holder.done;

    expect([deactivationParked, bothParked]).toEqual(['blocked', 'blocked']);
    expect((await deactivation).status).toBe('deactivated');
    expect(await racing).toMatchObject({ code: 'token_invalid' });
    expect(await t.deps.db.selectFrom('operator_sessions').selectAll().execute()).toEqual([]);
    const operator = await t.deps.db
      .selectFrom('operators')
      .select(['status', 'password_hash'])
      .where('id', '=', operatorId)
      .executeTakeFirstOrThrow();
    expect(operator).toEqual({ status: 'deactivated', password_hash: null });
  });

  it('answers invalid_credentials when a start replaced the secret after the code was read', async () => {
    const { token } = await addOperatorWithLink(t.deps.db, { purpose: 'enrol', at: DEMO_INSTANT });
    const { secret } = await start(token);
    const code = authenticatorCode(secret, DEMO_INSTANT);
    // The new start has written but not committed: the finish's plain reads still see the old secret.
    const replacement = await heldOpen(t.deps.db, (tx) =>
      startOperatorEnrolment({ ...t.deps, db: tx }, { token }),
    );
    const racing = refusal(finish(token, NEW_PASSWORD, code));
    const where = await blockedOrSettled(t.deps.db, 1, racing);
    replacement.release();
    await replacement.done;

    expect(where).toBe('blocked');
    expect(await racing).toMatchObject({ kind: 'unauthenticated', code: 'invalid_credentials' });
    expect(await t.deps.db.selectFrom('operator_sessions').selectAll().execute()).toEqual([]);
    expect(await t.deps.db.selectFrom('operator_links').selectAll().execute()).toHaveLength(1);
  });

  it('counts exactly 5 of 10 simultaneous wrong codes and refuses the rest (guard: the login-count lock)', async () => {
    const { token, email } = await addOperatorWithLink(t.deps.db, {
      purpose: 'enrol',
      at: DEMO_INSTANT,
    });
    const { secret } = await start(token);
    const right = authenticatorCode(secret, DEMO_INSTANT);
    const wrong = right === '000000' ? '000001' : '000000';
    // Holding the counts' lock parks all ten attempts before any of them counts. The holder and the
    // observer use their own pool, since the ten attempts take every connection of the test's pool.
    const holderDb = createDb({ DATABASE_URL: t.url });
    const holder = await heldOpen(holderDb, (tx) => lockOperatorLoginCountsOf(tx, email, IP));
    const racing = Promise.allSettled(
      Array.from({ length: 10 }, () => finish(token, NEW_PASSWORD, wrong)),
    );
    const where = await blockedOrSettled(holderDb, 10, racing);
    holder.release();
    await holder.done;
    await holderDb.destroy();
    const results = await racing;

    expect(where).toBe('blocked');
    const codes = results.map((r) =>
      r.status === 'rejected' ? (r.reason as Refusal).code : 'fulfilled',
    );
    expect(codes.filter((c) => c === 'invalid_credentials')).toHaveLength(5);
    expect(codes.filter((c) => c === 'too_many_attempts')).toHaveLength(5);
    const counted = await t.deps.db
      .selectFrom('operator_login_failures')
      .select(sql<number>`count(*)`.as('n'))
      .where('email', '=', email)
      .executeTakeFirstOrThrow();
    expect(Number(counted.n)).toBe(OPERATOR_ACCOUNT_FAILURE_LIMIT);
  });
});

describe('the operator record of a finished enrolment', () => {
  const eventsOf = () =>
    t.deps.db
      .selectFrom('operator_events')
      .select(['operator_id', 'action', 'target_type', 'target_id', 'tenant_id', 'data', 'at'])
      .execute();

  it('writes operator.enrolled for a first invite, by the operator on themselves', async () => {
    const { token, operatorId } = await addOperatorWithLink(t.deps.db, {
      purpose: 'enrol',
      at: DEMO_INSTANT,
    });
    const { secret } = await start(token);
    await finish(token, NEW_PASSWORD, authenticatorCode(secret, DEMO_INSTANT));

    expect(await eventsOf()).toEqual([
      {
        operator_id: operatorId,
        action: 'operator.enrolled',
        target_type: 'operator',
        target_id: operatorId,
        tenant_id: null,
        data: {},
        at: DEMO_INSTANT,
      },
    ]);
  });

  it('writes operator.relinked for a relink', async () => {
    const { token, operatorId } = await addOperatorWithLink(t.deps.db, {
      purpose: 'relink',
      at: DEMO_INSTANT,
    });
    const { secret } = await start(token);
    await finish(token, TEST_PASSWORD, authenticatorCode(secret, DEMO_INSTANT));

    const events = await eventsOf();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ operator_id: operatorId, action: 'operator.relinked' });
  });
});
