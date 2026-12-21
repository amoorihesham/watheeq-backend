import { sql } from 'kysely';
import { beforeEach, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { blockedOrSettled, heldOpen } from '../../../test/support/lock-waiters.ts';
import {
  addOperatorWithLink,
  authenticatorCode,
  clearOperators,
  secretOfUri,
} from '../../../test/support/operators.ts';
import { TEST_PASSWORD } from '../../../test/support/tenant.ts';
import { verifyPassword } from '../../auth/password.ts';
import { hashToken } from '../../auth/verification-token.ts';
import { Refusal } from '../../core/refusal.ts';
import { open } from '../../platform/crypto/seal.ts';
import { stepAt } from '../core/totp.ts';
import { finishOperatorEnrolment } from './finish-enrolment.ts';
import { OPERATOR_ACCOUNT_FAILURE_LIMIT } from './reserve-operator-attempt.ts';
import { startOperatorEnrolment } from './start-enrolment.ts';

let current = DEMO_INSTANT;
const t = useTestDeps({ now: () => current });
const IP = '203.0.113.7';
const NEW_PASSWORD = 'a-brand-new-passphrase';

beforeEach(async () => {
  current = DEMO_INSTANT;
  await clearOperators(t.deps.db);
});

/** Every operator-side row a refusal must leave as it was, and the audit rows it must not add. */
async function snapshot() {
  const { db } = t.deps;
  const rows = async (table: 'operators' | 'operator_links' | 'operator_sessions') =>
    db.selectFrom(table).selectAll().orderBy(sql`1`).execute();
  const count = async (table: 'operator_events' | 'audit_events' | 'operator_outbox_emails') =>
    Number(
      (await db.selectFrom(table).select(sql<number>`count(*)`.as('n')).executeTakeFirstOrThrow())
        .n,
    );
  return JSON.stringify({
    operators: await rows('operators'),
    links: await rows('operator_links'),
    sessions: await rows('operator_sessions'),
    operatorEvents: await count('operator_events'),
    auditEvents: await count('audit_events'),
    outbox: await count('operator_outbox_emails'),
  });
}

async function failureCount() {
  const row = await t.deps.db
    .selectFrom('operator_login_failures')
    .select(sql<number>`count(*)`.as('n'))
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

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

describe('startOperatorEnrolment', () => {
  it('returns the purpose, the email, and a URI whose secret is held sealed on the link', async () => {
    const { token, email } = await addOperatorWithLink(t.deps.db, {
      purpose: 'enrol',
      at: DEMO_INSTANT,
    });
    const first = await start(token);
    expect(first).toMatchObject({ purpose: 'enrol', email });
    expect(first.otpauthUri).toMatch(/^otpauth:\/\/totp\/Watheeq:/);

    const held = await t.deps.db
      .selectFrom('operator_links')
      .select('pending_secret')
      .executeTakeFirstOrThrow();
    expect(held.pending_secret).not.toContain(first.secret);
    expect(open(held.pending_secret ?? '', t.deps.config.OPERATOR_SECRET_KEY)).toBe(first.secret);

    const second = await start(token);
    expect(second.secret).not.toBe(first.secret);
  });

  it('answers token_invalid for an unknown, expired, or deactivated operator link, and writes nothing', async () => {
    const live = await addOperatorWithLink(t.deps.db, { purpose: 'enrol', at: DEMO_INSTANT });
    const relinkOfDeactivated = await addOperatorWithLink(t.deps.db, {
      purpose: 'relink',
      at: DEMO_INSTANT,
      status: 'deactivated',
    });
    const enrolOfDeactivated = await addOperatorWithLink(t.deps.db, {
      purpose: 'enrol',
      at: DEMO_INSTANT,
      status: 'deactivated',
    });
    const before = await snapshot();

    for (const token of ['unknown', relinkOfDeactivated.token, enrolOfDeactivated.token]) {
      expect(await refusal(start(token))).toMatchObject({ code: 'token_invalid' });
    }
    current = new Date(DEMO_INSTANT.getTime() + 7 * 24 * 3_600_000 + 1);
    expect(await refusal(start(live.token))).toMatchObject({ code: 'token_invalid' });
    expect(await snapshot()).toBe(before);
  });
});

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
      await clearOperators(t.deps.db);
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

  it('ends with one session when two finishes use one link at once (guard: the link take)', async () => {
    const { token, operatorId } = await addOperatorWithLink(t.deps.db, {
      purpose: 'enrol',
      at: DEMO_INSTANT,
    });
    const { secret } = await start(token);
    const code = authenticatorCode(secret, DEMO_INSTANT);

    const results = await Promise.allSettled([
      finish(token, NEW_PASSWORD, code),
      finish(token, NEW_PASSWORD, code),
    ]);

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
