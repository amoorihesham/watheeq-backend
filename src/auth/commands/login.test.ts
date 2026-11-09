import { randomUUID } from 'node:crypto';
import type { Updateable } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { makeTenant } from '../../../test/support/tenant.ts';
import type { Users } from '../../platform/db/schema.ts';
import { hashPassword } from '../password.ts';
import { hashToken } from '../verification-token.ts';
import { login } from './login.ts';

const t = useTestDeps();
const PASSWORD = 'correct-horse-battery';

let tenant: Awaited<ReturnType<typeof makeTenant>>;
let pendingEmail: string;

beforeAll(async () => {
  tenant = await makeTenant(t.deps, { domain: `login-${randomUUID()}.sa` });
  // One hash for every account here: each scrypt call costs about 230 ms.
  const passwordHash = await hashPassword(PASSWORD);
  const setUser = (userId: string, values: Updateable<Users>) =>
    t.deps.db
      .updateTable('users')
      .set(values)
      .where('tenant_id', '=', tenant.tenantId)
      .where('id', '=', userId)
      .execute();

  await setUser(tenant.gc.id, { password_hash: passwordHash });
  await setUser(tenant.handlerOne.id, {
    password_hash: passwordHash,
    status: 'deactivated',
    deactivated_at: DEMO_INSTANT,
  });
  // handlerTwo keeps the seed's null hash, like every seeded user before T13's dev password.

  pendingEmail = `pending-${randomUUID()}@${tenant.domain}`;
  await t.deps.db
    .insertInto('users')
    .values({
      tenant_id: tenant.tenantId,
      email: pendingEmail,
      name: 'Pending',
      password_hash: passwordHash,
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
    const result = await login(t.deps, { email: tenant.gc.email, password: PASSWORD });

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
    });

    expect(result.userId).toBe(tenant.gc.id);
  });

  it('gives each login its own session, so two devices can both be logged in', async () => {
    const first = await login(t.deps, { email: tenant.gc.email, password: PASSWORD });
    const second = await login(t.deps, { email: tenant.gc.email, password: PASSWORD });

    expect(first.sessionId).not.toBe(second.sessionId);
  });
});

describe('login: refusals, each starting no session', () => {
  it.each([
    ['a wrong password', () => ({ email: tenant.gc.email, password: 'wrong-password-here' })],
    ['an unknown email', () => ({ email: `nobody@${tenant.domain}`, password: PASSWORD })],
    ['an account with no password', () => ({ email: tenant.handlerTwo.email, password: PASSWORD })],
    [
      'a deactivated account, even with the right password',
      () => ({ email: tenant.handlerOne.email, password: PASSWORD }),
    ],
    [
      'an unverified account with a wrong password',
      () => ({ email: pendingEmail, password: 'wrong-password-here' }),
    ],
  ])('answers invalid_credentials for %s', async (_, input) => {
    const before = await sessionCount();

    await expect(login(t.deps, input())).rejects.toMatchObject(invalidCredentials);
    expect(await sessionCount()).toBe(before);
  });

  it('answers email_not_verified only to someone who knows the password', async () => {
    const before = await sessionCount();

    await expect(login(t.deps, { email: pendingEmail, password: PASSWORD })).rejects.toMatchObject({
      kind: 'forbidden',
      code: 'email_not_verified',
    });
    expect(await sessionCount()).toBe(before);
  });
});
