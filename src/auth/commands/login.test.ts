import { randomUUID } from 'node:crypto';
import type { Updateable } from 'kysely';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { heldOpen, withoutWaiting } from '../../../test/support/lock-waiters.ts';
import { addUser, makeTenant, TEST_PASSWORD } from '../../../test/support/tenant.ts';
import { PRODUCTION_PASSWORD_LOG2_N } from '../../platform/config/config.ts';
import type { Users } from '../../platform/db/schema.ts';
import { hashPassword } from '../password.ts';
import { insertLoginFailure, lockLoginCountsOf, recentLoginFailures } from '../queries.ts';
import { hashToken } from '../verification-token.ts';
import { login } from './login.ts';

const t = useTestDeps();
const PASSWORD = TEST_PASSWORD;
const IP = '203.0.113.1';

let tenant: Awaited<ReturnType<typeof makeTenant>>;
let pendingEmail: string;

beforeAll(async () => {
  tenant = await makeTenant(t.deps, { domain: `login-${randomUUID()}.sa` });
  const setUser = (userId: string, values: Updateable<Users>) =>
    t.deps.db
      .updateTable('users')
      .set(values)
      .where('tenant_id', '=', tenant.tenantId)
      .where('id', '=', userId)
      .execute();

  await setUser(tenant.handlerOne.id, { status: 'deactivated', deactivated_at: DEMO_INSTANT });
  // An account that never set a password, as an invited user would be before accepting.
  await setUser(tenant.handlerTwo.id, { password_hash: null });

  pendingEmail = `pending-${randomUUID()}@${tenant.domain}`;
  await t.deps.db
    .insertInto('users')
    .values({
      tenant_id: tenant.tenantId,
      email: pendingEmail,
      name: 'Pending',
      status: 'pending_verification',
      created_at: DEMO_INSTANT,
    })
    .execute();
});

const sessionsOf = (userId: string) =>
  t.deps.db
    .selectFrom('sessions')
    .select(['id_hash', 'tenant_id', 'created_at', 'last_seen_at'])
    .where('tenant_id', '=', tenant.tenantId)
    .where('user_id', '=', userId)
    .execute();

const sessionCount = async () =>
  Number(
    (
      await t.deps.db
        .selectFrom('sessions')
        .select((eb) => eb.fn.countAll().as('n'))
        .executeTakeFirstOrThrow()
    ).n,
  );

const invalidCredentials = { kind: 'unauthenticated', code: 'invalid_credentials' };

describe('login: the right password on an active account', () => {
  it('starts a session that stores only the hash of the returned ID', async () => {
    const result = await login(t.deps, { email: tenant.gc.email, password: PASSWORD, ip: IP });

    expect(result).toMatchObject({ tenantId: tenant.tenantId, userId: tenant.gc.id });
    const sessions = await sessionsOf(tenant.gc.id);
    const mine = sessions.find((s) => s.id_hash.equals(hashToken(result.sessionId)));
    expect(mine).toEqual({
      id_hash: hashToken(result.sessionId),
      tenant_id: tenant.tenantId,
      created_at: DEMO_INSTANT,
      last_seen_at: DEMO_INSTANT,
    });
    expect(sessions.some((s) => s.id_hash.toString('base64url') === result.sessionId)).toBe(false);
  });

  it('accepts the email in any letter case', async () => {
    const result = await login(t.deps, {
      email: tenant.gc.email.toUpperCase(),
      password: PASSWORD,
      ip: IP,
    });

    expect(result.userId).toBe(tenant.gc.id);
  });

  it('gives each login its own session, so two devices can both be logged in', async () => {
    const first = await login(t.deps, { email: tenant.gc.email, password: PASSWORD, ip: IP });
    const second = await login(t.deps, { email: tenant.gc.email, password: PASSWORD, ip: IP });

    expect(first.sessionId).not.toBe(second.sessionId);
  });
});

describe('login: refusals, each starting no session', () => {
  it.each([
    ['a wrong password', () => ({ email: tenant.gc.email, password: 'wrong-password-here' })],
    ['an unknown email', () => ({ email: `nobody@${tenant.domain}`, password: PASSWORD, ip: IP })],
    [
      'an account with no password',
      () => ({ email: tenant.handlerTwo.email, password: PASSWORD, ip: IP }),
    ],
    [
      'a deactivated account, even with the right password',
      () => ({ email: tenant.handlerOne.email, password: PASSWORD, ip: IP }),
    ],
    [
      'an unverified account with a wrong password',
      () => ({ email: pendingEmail, password: 'wrong-password-here' }),
    ],
  ])('answers invalid_credentials for %s', async (_, input) => {
    const before = await sessionCount();

    await expect(login(t.deps, { ...input(), ip: IP })).rejects.toMatchObject(invalidCredentials);
    expect(await sessionCount()).toBe(before);
  });

  it('answers a pending account invalid_credentials whatever the password, as it has none (T25)', async () => {
    const before = await sessionCount();

    await expect(
      login(t.deps, { email: pendingEmail, password: PASSWORD, ip: IP }),
    ).rejects.toMatchObject(invalidCredentials);
    expect(await sessionCount()).toBe(before);
  });
});

describe('login: lockout (T14)', () => {
  let current = DEMO_INSTANT;
  const attempt = (email: string, password: string, ip: string) =>
    login({ ...t.deps, now: () => current }, { email, password, ip });
  const fail = (email: string, ip: string) => attempt(email, 'wrong-password-here', ip);
  const rateLimited = { kind: 'rate_limited', code: 'too_many_attempts' };
  // Never repeats, within a run or across runs: failures are counted per IP in a shared database,
  // so a reused address would inherit another test's count and trip the 30-per-IP limit.
  const ipOf = () => `198.51.100.${randomUUID()}`;

  // A fresh account per test: failures are counted per email and would carry over.
  let gc: { email: string; id: string };
  beforeEach(async () => {
    current = DEMO_INSTANT;
    gc = (await makeTenant(t.deps, { domain: `lock-${randomUUID()}.sa` })).gc;
  });

  it('refuses the sixth attempt even with the right password, then works after 15 minutes', async () => {
    const email = gc.email;
    for (let n = 0; n < 5; n++) {
      await expect(fail(email, ipOf())).rejects.toMatchObject(invalidCredentials);
    }
    const ip = ipOf();

    await expect(attempt(email, PASSWORD, ip)).rejects.toMatchObject({
      ...rateLimited,
      retryAfterSeconds: 15 * 60,
    });

    current = new Date(DEMO_INSTANT.getTime() + 15 * 60 * 1000 - 1000);
    await expect(attempt(email, PASSWORD, ip)).rejects.toMatchObject(rateLimited);
    current = new Date(DEMO_INSTANT.getTime() + 15 * 60 * 1000 + 1);
    await expect(attempt(email, PASSWORD, ip)).resolves.toMatchObject({ userId: gc.id });
  });

  it('limits an email nobody holds exactly like a real one', async () => {
    const email = `ghost-${randomUUID()}@${tenant.domain}`;
    for (let n = 0; n < 5; n++)
      await expect(fail(email, ipOf())).rejects.toMatchObject(invalidCredentials);

    await expect(fail(email, ipOf())).rejects.toMatchObject(rateLimited);
  });

  it('resets the account count on a successful login', async () => {
    const email = gc.email;
    for (let n = 0; n < 4; n++)
      await expect(fail(email, ipOf())).rejects.toMatchObject(invalidCredentials);
    await attempt(email, PASSWORD, ipOf());

    for (let n = 0; n < 4; n++)
      await expect(fail(email, ipOf())).rejects.toMatchObject(invalidCredentials);
    await expect(attempt(email, PASSWORD, ipOf())).resolves.toMatchObject({ userId: gc.id });
  });

  it('keeps a failure reserved while a successful login was still checking its password', async () => {
    // The window this test needs is the password check itself, so its user gets a hash at the
    // production cost (about 230 ms). The shared test hash takes about 1 ms: a whole login then
    // fits between two polls below, and the reserved row is never seen.
    const { id, email } = await addUser(t.deps, tenant, `slow-${randomUUID()}`, 'handler');
    await t.deps.db
      .updateTable('users')
      .set({ password_hash: await hashPassword(PASSWORD, PRODUCTION_PASSWORD_LOG2_N) })
      .where('tenant_id', '=', tenant.tenantId)
      .where('id', '=', id)
      .execute();
    const ip = ipOf();
    const rows = () =>
      t.deps.db.selectFrom('login_failures').select('id').where('email', '=', email).execute();

    const success = attempt(email, PASSWORD, ip);
    // The login has reserved its own row and is busy hashing; another request reserves now.
    while ((await rows()).length === 0) await new Promise((r) => setTimeout(r, 1));
    await new Promise((r) => setTimeout(r, 5));
    const inFlight = await insertLoginFailure(t.deps.db, email, ipOf(), t.deps.now());
    await success;

    expect((await rows()).map((r) => r.id)).toEqual([inFlight]);
  });

  it('starts no session when a deactivation commits during the password check (insertSession status condition)', async () => {
    // Same slow hash as above: the password check must outlast the update below.
    const { id, email } = await addUser(t.deps, tenant, `race-${randomUUID()}`, 'handler');
    await t.deps.db
      .updateTable('users')
      .set({ password_hash: await hashPassword(PASSWORD, PRODUCTION_PASSWORD_LOG2_N) })
      .where('tenant_id', '=', tenant.tenantId)
      .where('id', '=', id)
      .execute();
    const rows = () =>
      t.deps.db.selectFrom('login_failures').select('id').where('email', '=', email).execute();

    const racing = attempt(email, PASSWORD, ipOf());
    const outcome = expect(racing).rejects.toMatchObject(invalidCredentials);
    // The reserved row exists once the login has read nothing yet and is about to hash.
    while ((await rows()).length === 0) await new Promise((r) => setTimeout(r, 1));
    await t.deps.db
      .updateTable('users')
      .set({ status: 'deactivated', deactivated_at: DEMO_INSTANT })
      .where('tenant_id', '=', tenant.tenantId)
      .where('id', '=', id)
      .execute();
    await outcome;

    expect(await sessionsOf(id)).toHaveLength(0);
  });

  it('counts failures for different emails against one IP, and stops at 30', {
    timeout: 30_000,
  }, async () => {
    const ip = ipOf();
    const spray = await Promise.allSettled(
      Array.from({ length: 30 }, (_, n) => fail(`spray-${n}-${randomUUID()}@${tenant.domain}`, ip)),
    );
    expect(
      spray.every((r) => r.status === 'rejected' && r.reason.code === 'invalid_credentials'),
    ).toBe(true);

    await expect(attempt(gc.email, PASSWORD, ip)).rejects.toMatchObject(rateLimited);
    await expect(attempt(gc.email, PASSWORD, ipOf())).resolves.toMatchObject({
      userId: gc.id,
    });
  });

  it('limits a pending account like any other email, so the lockout reveals nothing', async () => {
    const email = `pending-${randomUUID()}@${gc.email.split('@')[1]}`;
    await t.deps.db
      .insertInto('users')
      .values({
        tenant_id: (
          await t.deps.db
            .selectFrom('users')
            .select('tenant_id')
            .where('id', '=', gc.id)
            .executeTakeFirstOrThrow()
        ).tenant_id,
        email,
        name: 'Pending',
        status: 'pending_verification',
        created_at: DEMO_INSTANT,
      })
      .execute();

    for (let n = 0; n < 5; n++) {
      await expect(attempt(email, PASSWORD, ipOf())).rejects.toMatchObject(invalidCredentials);
    }
    await expect(attempt(email, PASSWORD, ipOf())).rejects.toMatchObject(rateLimited);
  });

  it('lets only 5 of 10 simultaneous wrong guesses through to the password check', async () => {
    const email = `race-${randomUUID()}@${tenant.domain}`;

    const results = await Promise.allSettled(Array.from({ length: 10 }, () => fail(email, ipOf())));

    const codes = results.map((r) => (r.status === 'rejected' ? r.reason.code : 'ok'));
    expect(codes.filter((c) => c === 'invalid_credentials')).toHaveLength(5);
    expect(codes.filter((c) => c === 'too_many_attempts')).toHaveLength(5);
  });
});

describe('the failure counts of different emails and IPs', () => {
  it('never wait for an attempt on another email and IP that is pruning old rows', async () => {
    const windowStart = new Date(t.deps.now().getTime() - 15 * 60 * 1000);
    const first = `first-${randomUUID()}@${tenant.domain}`;
    await insertLoginFailure(
      t.deps.db,
      `old-${randomUUID()}@${tenant.domain}`,
      '198.51.100.1',
      new Date(windowStart.getTime() - 1),
    );

    // The first attempt prunes the old row and is still open, holding its lock on that row.
    const attempt = await heldOpen(t.deps.db, async (tx) => {
      await lockLoginCountsOf(tx, first, '198.51.100.2');
      await recentLoginFailures(tx, first, '198.51.100.2', windowStart);
    });
    try {
      const counted = await withoutWaiting(t.deps.db, (tx) =>
        recentLoginFailures(
          tx,
          `second-${randomUUID()}@${tenant.domain}`,
          '198.51.100.3',
          windowStart,
        ),
      );
      expect(counted).toEqual({ byEmail: [], byIp: [] });
    } finally {
      attempt.release();
    }
    await attempt.done;
  });
});
