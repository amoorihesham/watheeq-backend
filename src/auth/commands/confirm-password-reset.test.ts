import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDeps } from '../../../test/support/deps.ts';
import { waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import { addRequester, makeTenant, TEST_PASSWORD } from '../../../test/support/tenant.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { verifyPassword } from '../password.ts';
import {
  deleteSessionsOf,
  insertLoginFailure,
  insertSession,
  setPasswordOfActiveUser,
} from '../queries.ts';
import { newToken } from '../verification-token.ts';
import { confirmPasswordReset } from './confirm-password-reset.ts';
import { login } from './login.ts';
import { RESET_LIFETIME_MS, requestPasswordReset } from './request-password-reset.ts';

const t = useTestDeps();
let tenant: Awaited<ReturnType<typeof makeTenant>>;

beforeAll(async () => {
  tenant = await makeTenant(t.deps, { domain: `confirm-${randomUUID()}.sa` });
});

const NEW_PASSWORD = 'another-long-passphrase';
const IP = '203.0.113.7';
const tokenInvalid = { kind: 'bad_request', code: 'token_invalid' };

/** A new active user who has asked for a reset, with the token from their email. */
async function askedForReset() {
  const user = await addRequester(t.deps, tenant, `R${randomUUID().slice(0, 8)}`);
  await requestPasswordReset(t.deps, { email: user.email });
  const { link_path } = await t.deps.db
    .selectFrom('outbox_emails')
    .select('link_path')
    .where('tenant_id', '=', tenant.tenantId)
    .where('user_id', '=', user.id)
    .where('template', '=', 'reset_password')
    .executeTakeFirstOrThrow();
  const token = new URL(link_path ?? '', 'http://x').searchParams.get('token') ?? '';
  return { ...user, token };
}

const hashOf = async (userId: string) =>
  (
    await t.deps.db
      .selectFrom('users')
      .select('password_hash')
      .where('id', '=', userId)
      .executeTakeFirstOrThrow()
  ).password_hash ?? '';

const resetsOf = (userId: string) =>
  t.deps.db.selectFrom('password_resets').select('user_id').where('user_id', '=', userId).execute();

const sessionsOf = (userId: string) =>
  t.deps.db.selectFrom('sessions').select('user_id').where('user_id', '=', userId).execute();

const failuresOf = (email: string) =>
  t.deps.db.selectFrom('login_failures').select('email').where('email', '=', email).execute();

/** The user's state a refusal must leave untouched. */
const stateOf = async (user: { id: string; email: string }) => ({
  hash: await hashOf(user.id),
  resets: await resetsOf(user.id),
  sessions: await sessionsOf(user.id),
  failures: await failuresOf(user.email),
});

describe('confirmPasswordReset', () => {
  it('sets the new password, ends every session, clears the failed logins, and uses the link up', async () => {
    const user = await askedForReset();
    await login(t.deps, { email: user.email, password: TEST_PASSWORD, ip: IP });
    await login(t.deps, { email: user.email, password: TEST_PASSWORD, ip: IP });
    await insertLoginFailure(t.deps.db, user.email, IP, t.deps.now());
    const bystander = await addRequester(t.deps, tenant, `B${randomUUID().slice(0, 8)}`);
    await login(t.deps, { email: bystander.email, password: TEST_PASSWORD, ip: IP });
    await insertLoginFailure(t.deps.db, bystander.email, IP, t.deps.now());

    await confirmPasswordReset(t.deps, { token: user.token, password: NEW_PASSWORD });

    expect(await verifyPassword(NEW_PASSWORD, await hashOf(user.id))).toBe(true);
    expect(await stateOf(user)).toMatchObject({ resets: [], sessions: [], failures: [] });
    expect(await sessionsOf(bystander.id)).toHaveLength(1);
    expect(await failuresOf(bystander.email)).toHaveLength(1);
  });

  it('lets the user sign in with the new password and not the old one', async () => {
    const user = await askedForReset();

    await confirmPasswordReset(t.deps, { token: user.token, password: NEW_PASSWORD });

    await expect(
      login(t.deps, { email: user.email, password: TEST_PASSWORD, ip: IP }),
    ).rejects.toMatchObject({ code: 'invalid_credentials' });
    await expect(
      login(t.deps, { email: user.email, password: NEW_PASSWORD, ip: IP }),
    ).resolves.toMatchObject({ userId: user.id });
  });

  it('refuses the same link the second time', async () => {
    const user = await askedForReset();
    await confirmPasswordReset(t.deps, { token: user.token, password: NEW_PASSWORD });

    await expect(
      confirmPasswordReset(t.deps, { token: user.token, password: 'a-third-long-passphrase' }),
    ).rejects.toMatchObject(tokenInvalid);
    expect(await verifyPassword(NEW_PASSWORD, await hashOf(user.id))).toBe(true);
  });

  it('refuses a token it never issued', async () => {
    await expect(
      confirmPasswordReset(t.deps, { token: 'never-issued', password: NEW_PASSWORD }),
    ).rejects.toMatchObject(tokenInvalid);
  });

  it('works until 60 minutes have passed, and refuses from then on, changing nothing', async () => {
    const user = await askedForReset();
    await login(t.deps, { email: user.email, password: TEST_PASSWORD, ip: IP });
    const issued = t.deps.now().getTime();
    const at = (ms: number) => ({ ...t.deps, now: fixedNow(new Date(issued + ms)) });
    const before = await stateOf(user);

    await expect(
      confirmPasswordReset(at(RESET_LIFETIME_MS), { token: user.token, password: NEW_PASSWORD }),
    ).rejects.toMatchObject(tokenInvalid);
    expect(await stateOf(user)).toEqual(before);

    await confirmPasswordReset(at(RESET_LIFETIME_MS - 1), {
      token: user.token,
      password: NEW_PASSWORD,
    });
    expect(await verifyPassword(NEW_PASSWORD, await hashOf(user.id))).toBe(true);
  });

  it('refuses a common password with password_too_common, leaving the link usable and nothing changed', async () => {
    const user = await askedForReset();
    await login(t.deps, { email: user.email, password: TEST_PASSWORD, ip: IP });
    await insertLoginFailure(t.deps.db, user.email, IP, t.deps.now());
    const before = await stateOf(user);

    await expect(
      confirmPasswordReset(t.deps, { token: user.token, password: 'Qwerty123456' }),
    ).rejects.toMatchObject({
      kind: 'invalid',
      code: 'validation_failed',
      errors: [{ field: 'password', code: 'password_too_common' }],
    });

    expect(await stateOf(user)).toEqual(before);
    await confirmPasswordReset(t.deps, { token: user.token, password: NEW_PASSWORD });
    expect(await verifyPassword(NEW_PASSWORD, await hashOf(user.id))).toBe(true);
  });

  it('refuses a link for an account deactivated after asking, and keeps the link as it was', async () => {
    const user = await askedForReset();
    await t.deps.db
      .updateTable('users')
      .set({ status: 'deactivated', deactivated_at: t.deps.now() })
      .where('id', '=', user.id)
      .execute();
    const before = await stateOf(user);

    await expect(
      confirmPasswordReset(t.deps, { token: user.token, password: NEW_PASSWORD }),
    ).rejects.toMatchObject(tokenInvalid);
    expect(await stateOf(user)).toEqual(before);
    expect(before.resets).toHaveLength(1);
  });

  it('refuses the link once a newer one was asked for', async () => {
    const user = await askedForReset();
    await requestPasswordReset(t.deps, { email: user.email });

    await expect(
      confirmPasswordReset(t.deps, { token: user.token, password: NEW_PASSWORD }),
    ).rejects.toMatchObject(tokenInvalid);
  });

  it('lets only one of two uses at the same instant succeed', async () => {
    const user = await askedForReset();

    const results = await Promise.allSettled([
      confirmPasswordReset(t.deps, { token: user.token, password: NEW_PASSWORD }),
      confirmPasswordReset(t.deps, { token: user.token, password: 'a-third-long-passphrase' }),
    ]);

    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
  });
});

/**
 * A login checks the password for a quarter second before it starts the session. A reset that
 * commits in that gap must still leave the old password without a session (FR-8.3).
 */
describe('a login that checked the old password while a reset ran', () => {
  /** Starts a session the way login does, after checking the password against `passwordHash`. */
  const startSession = (user: { id: string }, passwordHash: string) =>
    insertSession(t.deps.db, {
      idHash: newToken().hash,
      tenantId: tenant.tenantId,
      userId: user.id,
      passwordHash,
      at: t.deps.now(),
    });

  it('gets no session once the reset has committed', async () => {
    const user = await askedForReset();
    const oldHash = await hashOf(user.id);

    await confirmPasswordReset(t.deps, { token: user.token, password: NEW_PASSWORD });

    expect(await startSession(user, oldHash)).toBe(false);
    expect(await sessionsOf(user.id)).toEqual([]);
  });

  it('waits for a reset still in progress, then gets no session', async () => {
    const user = await askedForReset();
    const oldHash = await hashOf(user.id);
    let resetHoldsRow!: () => void;
    let resetMayCommit!: () => void;
    const rowLocked = new Promise<void>((resolve) => (resetHoldsRow = resolve));
    const commitAllowed = new Promise<void>((resolve) => (resetMayCommit = resolve));

    // The reset's own writes, held open between its session delete and its commit.
    const reset = t.deps.db.transaction().execute(async (tx) => {
      await setPasswordOfActiveUser(tx, tenant.tenantId, user.id, 'scrypt$17$8$1$bmV3$aGFzaA');
      await deleteSessionsOf(tx, tenant.tenantId, user.id);
      resetHoldsRow();
      await commitAllowed;
    });
    await rowLocked;

    const login = startSession(user, oldHash);
    try {
      await waitForLockWaiters(t.deps.db, 1);
    } finally {
      // Commit even when the check fails, so a broken lock never leaves a transaction open.
      resetMayCommit();
    }
    await reset;

    expect(await login).toBe(false);
    expect(await sessionsOf(user.id)).toEqual([]);
  });
});
