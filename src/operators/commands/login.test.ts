import { sql } from 'kysely';
import { beforeEach, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { blockedOrSettled, heldOpen } from '../../../test/support/lock-waiters.ts';
import {
  addActiveOperator,
  authenticatorCode,
  clearOperators,
} from '../../../test/support/operators.ts';
import { TEST_PASSWORD } from '../../../test/support/tenant.ts';
import { hashToken } from '../../auth/verification-token.ts';
import { Refusal } from '../../core/refusal.ts';
import { createDb } from '../../platform/db/db.ts';
import { stepAt } from '../core/totp.ts';
import { insertOperatorSession, lockOperatorLoginCountsOf } from '../queries.ts';
import { deactivateOperator } from './deactivate-operator.ts';
import { operatorLogin } from './login.ts';
import {
  OPERATOR_ACCOUNT_FAILURE_LIMIT,
  OPERATOR_IP_FAILURE_LIMIT,
} from './reserve-operator-attempt.ts';
import { resetOperatorFactor } from './reset-operator-factor.ts';

let current = DEMO_INSTANT;
const t = useTestDeps({ now: () => current });
const IP = '203.0.113.7';

beforeEach(async () => {
  current = DEMO_INSTANT;
  await clearOperators(t.ownerUrl);
});

const signIn = (email: string, password: string, code: string, ip = IP) =>
  operatorLogin(t.deps, { email, password, code, ip });

async function refusal(run: Promise<unknown>) {
  const error = await run.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof Refusal)) throw new Error(`expected a Refusal, got ${String(error)}`);
  return error;
}

/** Every row a refused sign-in must not add; the failure count is the one thing it does write. */
async function written() {
  const count = async (table: 'operator_sessions' | 'operator_events' | 'audit_events') =>
    Number(
      (
        await t.deps.db
          .selectFrom(table)
          .select(sql<number>`count(*)`.as('n'))
          .executeTakeFirstOrThrow()
      ).n,
    );
  return {
    sessions: await count('operator_sessions'),
    operatorEvents: await count('operator_events'),
    auditEvents: await count('audit_events'),
  };
}

async function failureCount() {
  const row = await t.deps.db
    .selectFrom('operator_login_failures')
    .select(sql<number>`count(*)`.as('n'))
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

const NOTHING = { sessions: 0, operatorEvents: 0, auditEvents: 0 };
const wrongCodeFor = (secret: string, at = DEMO_INSTANT) => {
  const near = [-1, 0, 1].map((n) => authenticatorCode(secret, at, n));
  return ['000000', '000001', '000002'].find((c) => !near.includes(c)) ?? '999999';
};

describe('operatorLogin', () => {
  it('starts one session and returns the operator, taking back its failure count', async () => {
    const { operatorId, email, secret } = await addActiveOperator(t.deps, { at: DEMO_INSTANT });

    const done = await signIn(email, TEST_PASSWORD, authenticatorCode(secret, DEMO_INSTANT));

    expect(done.operator).toEqual({ id: operatorId, email, name: 'Reem', role: 'support' });
    const sessions = await t.deps.db.selectFrom('operator_sessions').selectAll().execute();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.id_hash.equals(hashToken(done.sessionId))).toBe(true);
    expect(sessions[0]).toMatchObject({ operator_id: operatorId, created_at: DEMO_INSTANT });
    expect(await failureCount()).toBe(0);
    const events = await t.deps.db.selectFrom('operator_events').selectAll().execute();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      operator_id: operatorId,
      action: 'operator.signed_in',
      target_type: 'operator',
      target_id: operatorId,
      tenant_id: null,
      at: DEMO_INSTANT,
    });
    const row = await t.deps.db
      .selectFrom('operators')
      .select('totp_last_step')
      .executeTakeFirstOrThrow();
    expect(Number(row.totp_last_step)).toBe(stepAt(DEMO_INSTANT));
  });

  it('matches the email whatever its case', async () => {
    const { email, secret } = await addActiveOperator(t.deps, { at: DEMO_INSTANT });
    const done = await signIn(
      email.toUpperCase(),
      TEST_PASSWORD,
      authenticatorCode(secret, DEMO_INSTANT),
    );
    expect(done.sessionId).not.toBe('');
  });

  it('refuses a password without a code, a wrong code, and a wrong password, all as invalid_credentials', async () => {
    const { email, secret } = await addActiveOperator(t.deps, { at: DEMO_INSTANT });
    const right = authenticatorCode(secret, DEMO_INSTANT);

    for (const [password, code] of [
      [TEST_PASSWORD, ''],
      [TEST_PASSWORD, wrongCodeFor(secret)],
      ['not-the-password-at-all', right],
    ] as const) {
      expect(await refusal(signIn(email, password, code))).toMatchObject({
        code: 'invalid_credentials',
      });
    }
    expect(await written()).toEqual(NOTHING);
    expect(await failureCount()).toBe(3);
  });

  it('refuses a code already used, and a code from before the last used step', async () => {
    const { email, secret } = await addActiveOperator(t.deps, { at: DEMO_INSTANT });
    const code = authenticatorCode(secret, DEMO_INSTANT);
    await signIn(email, TEST_PASSWORD, code);

    expect(await refusal(signIn(email, TEST_PASSWORD, code))).toMatchObject({
      code: 'invalid_credentials',
    });
    expect(
      await refusal(signIn(email, TEST_PASSWORD, authenticatorCode(secret, DEMO_INSTANT, -1))),
    ).toMatchObject({ code: 'invalid_credentials' });
    expect((await written()).sessions).toBe(1);
    expect(await failureCount()).toBe(2);
    // The next step's code is still good.
    const next = await signIn(email, TEST_PASSWORD, authenticatorCode(secret, DEMO_INSTANT, 1));
    expect(next.sessionId).not.toBe('');
  });

  it('refuses an unknown email, an invited operator, and a deactivated one the same way, writing nothing', async () => {
    const active = await addActiveOperator(t.deps, { at: DEMO_INSTANT });
    const code = authenticatorCode(active.secret, DEMO_INSTANT);
    await t.deps.db
      .insertInto('operators')
      .values({
        email: 'invited@watheeq.sa',
        name: 'I',
        role: 'support',
        status: 'invited',
        created_at: DEMO_INSTANT,
      })
      .execute();
    const gone = await addActiveOperator(t.deps, { at: DEMO_INSTANT });
    const owner = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    await deactivateOperator(
      t.deps,
      { operatorId: owner.operatorId, role: 'owner' },
      gone.operatorId,
    );
    const before = await written();

    for (const email of ['nobody@watheeq.sa', 'invited@watheeq.sa', gone.email]) {
      expect(await refusal(signIn(email, TEST_PASSWORD, code))).toMatchObject({
        code: 'invalid_credentials',
      });
    }
    expect(before).toEqual({ ...NOTHING, operatorEvents: 1 });
    expect(await written()).toEqual(before);
  });

  it('refuses the sixth failure for one email in 15 minutes, even with the right password and code', async () => {
    const { email, secret } = await addActiveOperator(t.deps, { at: DEMO_INSTANT });
    for (let i = 0; i < OPERATOR_ACCOUNT_FAILURE_LIMIT; i++) {
      await refusal(signIn(email, 'not-the-password-at-all', '000000'));
    }

    const locked = await refusal(
      signIn(email, TEST_PASSWORD, authenticatorCode(secret, DEMO_INSTANT)),
    );

    expect(locked).toMatchObject({ code: 'too_many_attempts' });
    expect(await written()).toEqual(NOTHING);
    current = new Date(DEMO_INSTANT.getTime() + 15 * 60_000 + 1);
    const later = await signIn(email, TEST_PASSWORD, authenticatorCode(secret, current));
    expect(later.sessionId).not.toBe('');
  });

  it('refuses the thirty-first failure from one IP across emails', async () => {
    const { email, secret } = await addActiveOperator(t.deps, { at: DEMO_INSTANT });
    for (let i = 0; i < OPERATOR_IP_FAILURE_LIMIT; i++) {
      await refusal(signIn(`nobody-${i}@watheeq.sa`, 'x', '000000'));
    }

    expect(
      await refusal(signIn(email, TEST_PASSWORD, authenticatorCode(secret, DEMO_INSTANT))),
    ).toMatchObject({ code: 'too_many_attempts' });
    const otherIp = await signIn(
      email,
      TEST_PASSWORD,
      authenticatorCode(secret, DEMO_INSTANT),
      '203.0.113.99',
    );
    expect(otherIp.sessionId).not.toBe('');
  });

  it('refuses a tenant user, whose email and password are not an operator', async () => {
    const { makeTenant } = await import('../../../test/support/tenant.ts');
    const tenant = await makeTenant(t.deps);
    expect(await refusal(signIn(tenant.gc.email, TEST_PASSWORD, '123456'))).toMatchObject({
      code: 'invalid_credentials',
    });
    expect(await written()).toEqual(NOTHING);
  });
});

describe('operatorLogin: races', () => {
  it('leaves a deactivated operator with no session (guard: the status condition of the session write)', async () => {
    const { operatorId, email, secret } = await addActiveOperator(t.deps, { at: DEMO_INSTANT });
    const owner = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const code = authenticatorCode(secret, DEMO_INSTANT);
    const idHash = Buffer.alloc(32, 7);
    await insertOperatorSession(t.deps.db, { idHash, operatorId, at: DEMO_INSTANT });
    // The real deactivation marks the operator, then waits to delete the session row the holder
    // has locked: it holds the operator row uncommitted while the sign-in's plain reads still see
    // `active`, and the sign-in then waits on the operator row.
    const holder = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('operator_sessions')
        .select('id_hash')
        .where('id_hash', '=', idHash)
        .forUpdate()
        .execute(),
    );
    const deactivation = deactivateOperator(
      t.deps,
      { operatorId: owner.operatorId, role: 'owner' },
      operatorId,
    );
    const deactivationParked = await blockedOrSettled(t.deps.db, 1, deactivation);
    const racing = refusal(signIn(email, TEST_PASSWORD, code));
    const bothParked = await blockedOrSettled(t.deps.db, 2, racing);
    holder.release();
    await holder.done;

    expect([deactivationParked, bothParked]).toEqual(['blocked', 'blocked']);
    expect((await deactivation).status).toBe('deactivated');
    expect(await racing).toMatchObject({ code: 'invalid_credentials' });
    expect(await written()).toEqual({ ...NOTHING, operatorEvents: 1 });
    const row = await t.deps.db
      .selectFrom('operators')
      .select(['status', 'totp_last_step'])
      .where('id', '=', operatorId)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ status: 'deactivated', totp_last_step: null });
  });

  it('refuses a code of a secret an Owner reset meanwhile (guard: the secret test of the step write)', async () => {
    const { operatorId, email, secret } = await addActiveOperator(t.deps, { at: DEMO_INSTANT });
    const owner = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const code = authenticatorCode(secret, DEMO_INSTANT);
    const idHash = Buffer.alloc(32, 7);
    await insertOperatorSession(t.deps.db, { idHash, operatorId, at: DEMO_INSTANT });
    // The real reset clears the secret, then waits to delete the session row the holder has
    // locked: the sign-in has read the old secret and waits on the operator row at its step write.
    const holder = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('operator_sessions')
        .select('id_hash')
        .where('id_hash', '=', idHash)
        .forUpdate()
        .execute(),
    );
    const reset = resetOperatorFactor(
      t.deps,
      { operatorId: owner.operatorId, role: 'owner' },
      operatorId,
    );
    const resetParked = await blockedOrSettled(t.deps.db, 1, reset);
    const racing = refusal(signIn(email, TEST_PASSWORD, code));
    const bothParked = await blockedOrSettled(t.deps.db, 2, racing);
    holder.release();
    await holder.done;

    expect([resetParked, bothParked]).toEqual(['blocked', 'blocked']);
    expect((await reset).authenticatorLinked).toBe(false);
    expect(await racing).toMatchObject({ code: 'invalid_credentials' });
    expect(await written()).toEqual({ ...NOTHING, operatorEvents: 1 });
  });

  it('ends with one session when two sign-ins use one code at once (guard: the step test of the step write)', async () => {
    const { operatorId, email, secret } = await addActiveOperator(t.deps, { at: DEMO_INSTANT });
    const code = authenticatorCode(secret, DEMO_INSTANT);
    // Both sign-ins pass every check, then queue on the operator row at the step write.
    const holder = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('operators')
        .select('id')
        .where('id', '=', operatorId)
        .forNoKeyUpdate()
        .execute(),
    );
    const racing = Promise.allSettled([
      signIn(email, TEST_PASSWORD, code),
      signIn(email, TEST_PASSWORD, code),
    ]);
    const where = await blockedOrSettled(t.deps.db, 2, racing);
    holder.release();
    await holder.done;
    const results = await racing;

    expect(where).toBe('blocked');
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({
      reason: { code: 'invalid_credentials' },
    });
    expect((await written()).sessions).toBe(1);
  });

  it('counts exactly five of ten simultaneous wrong passwords (guard: lockOperatorLoginCountsOf)', async () => {
    const { email } = await addActiveOperator(t.deps, { at: DEMO_INSTANT });
    // Holder and observer have their own pool: the ten sign-ins each hold a connection of the
    // test pool while they wait.
    const side = createDb({ DATABASE_URL: t.url });
    try {
      const holder = await heldOpen(side, (tx) => lockOperatorLoginCountsOf(tx, email, IP));
      const racing = Promise.allSettled(
        Array.from({ length: 10 }, () => signIn(email, 'not-the-password-at-all', '000000')),
      );
      const where = await blockedOrSettled(side, 10, racing);
      holder.release();
      await holder.done;
      const results = await racing;

      expect(where).toBe('blocked');
      const codes = results.map((r) =>
        r.status === 'rejected' && r.reason instanceof Refusal ? r.reason.code : 'other',
      );
      expect(codes.filter((c) => c === 'invalid_credentials')).toHaveLength(5);
      expect(codes.filter((c) => c === 'too_many_attempts')).toHaveLength(5);
      expect(await failureCount()).toBe(OPERATOR_ACCOUNT_FAILURE_LIMIT);
    } finally {
      await side.destroy();
    }
  });
});
