import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDeps } from '../../../test/support/deps.ts';
import { makeTenant } from '../../../test/support/tenant.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { verifyPassword } from '../password.ts';
import { signup } from './signup.ts';
import { verifyEmail } from './verify-email.ts';

const t = useTestDeps();
let domain: string;

beforeAll(async () => {
  ({ domain } = await makeTenant(t.deps, { domain: `verify-${randomUUID()}.sa` }));
});

/** Signs a new person up and returns their user ID and the token from their verification email. */
async function signedUp() {
  const email = `person-${randomUUID()}@${domain}`;
  await signup(t.deps, { email, name: 'Sara', locale: 'ar' });
  const row = await t.deps.db
    .selectFrom('users as u')
    .innerJoin('outbox_emails as e', (join) =>
      join.onRef('e.tenant_id', '=', 'u.tenant_id').onRef('e.user_id', '=', 'u.id'),
    )
    .select(['u.id', 'e.link_path'])
    .where('u.email', '=', email)
    .executeTakeFirstOrThrow();
  const token = new URL(row.link_path ?? '', 'http://x').searchParams.get('token') ?? '';
  return { userId: row.id, token };
}

const hashOf = async (userId: string) =>
  (
    await t.deps.db
      .selectFrom('users')
      .select('password_hash')
      .where('id', '=', userId)
      .executeTakeFirstOrThrow()
  ).password_hash;

const statusOf = async (userId: string) =>
  (
    await t.deps.db
      .selectFrom('users')
      .select('status')
      .where('id', '=', userId)
      .executeTakeFirstOrThrow()
  ).status;

const verificationsOf = (userId: string) =>
  t.deps.db
    .selectFrom('email_verifications')
    .select('user_id')
    .where('user_id', '=', userId)
    .execute();

const PASSWORD = 'correct-horse-battery';
const tokenInvalid = { kind: 'bad_request', code: 'token_invalid' };

describe('the pending-has-no-password constraint (migration 0009)', () => {
  it('refuses a pending account that holds a password hash', async () => {
    await expect(
      t.deps.db
        .insertInto('users')
        .values({
          tenant_id: (await t.deps.db.selectFrom('tenants').select('id').executeTakeFirstOrThrow())
            .id,
          email: `hash-${randomUUID()}@${domain}`,
          status: 'pending_verification',
          password_hash: 'scrypt$17$8$1$c2FsdA$a2V5',
          created_at: t.deps.now(),
        })
        .execute(),
    ).rejects.toMatchObject({ constraint: 'users_pending_has_no_password' });
  });
});

describe('verifyEmail', () => {
  it('activates the account and uses the link up', async () => {
    const { userId, token } = await signedUp();

    await verifyEmail(t.deps, { token, password: PASSWORD });

    expect(await statusOf(userId)).toBe('active');
    expect(await verificationsOf(userId)).toEqual([]);
  });

  it('sets the password while it activates, and the account had none before', async () => {
    const { userId, token } = await signedUp();
    expect(await hashOf(userId)).toBeNull();

    await verifyEmail(t.deps, { token, password: PASSWORD });

    const hash = await hashOf(userId);
    expect(hash).toMatch(/^scrypt\$/);
    expect(await verifyPassword(PASSWORD, hash ?? '')).toBe(true);
  });

  it('refuses a common password with password_too_common, leaving the link and the account as they were', async () => {
    const { userId, token } = await signedUp();

    await expect(verifyEmail(t.deps, { token, password: 'Qwerty123456' })).rejects.toMatchObject({
      kind: 'invalid',
      code: 'validation_failed',
      errors: [{ field: 'password', code: 'password_too_common' }],
    });

    expect(await statusOf(userId)).toBe('pending_verification');
    expect(await hashOf(userId)).toBeNull();
    expect(await verificationsOf(userId)).toHaveLength(1);
    await verifyEmail(t.deps, { token, password: PASSWORD });
    expect(await statusOf(userId)).toBe('active');
  });

  it('refuses the same link the second time', async () => {
    const { token } = await signedUp();
    await verifyEmail(t.deps, { token, password: PASSWORD });

    await expect(verifyEmail(t.deps, { token, password: PASSWORD })).rejects.toMatchObject(
      tokenInvalid,
    );
  });

  it('refuses a token it never issued', async () => {
    await expect(
      verifyEmail(t.deps, { token: 'never-issued', password: PASSWORD }),
    ).rejects.toMatchObject(tokenInvalid);
  });

  it('works until 24 hours have passed, and refuses from then on, leaving the account pending', async () => {
    const { userId, token } = await signedUp();
    const issued = t.deps.now().getTime();
    const at = (ms: number) => ({ ...t.deps, now: fixedNow(new Date(issued + ms)) });
    const day = 24 * 60 * 60 * 1000;

    await expect(verifyEmail(at(day), { token, password: PASSWORD })).rejects.toMatchObject(
      tokenInvalid,
    );
    expect(await statusOf(userId)).toBe('pending_verification');

    await verifyEmail(at(day - 1), { token, password: PASSWORD });
    expect(await statusOf(userId)).toBe('active');
  });

  it('refuses a link for an account no longer waiting, and keeps the link as it was', async () => {
    const { userId, token } = await signedUp();
    await t.deps.db
      .updateTable('users')
      .set({ status: 'deactivated', deactivated_at: t.deps.now() })
      .where('id', '=', userId)
      .execute();

    await expect(verifyEmail(t.deps, { token, password: PASSWORD })).rejects.toMatchObject(
      tokenInvalid,
    );
    expect(await statusOf(userId)).toBe('deactivated');
    expect(await hashOf(userId)).toBeNull();
    expect(await verificationsOf(userId)).toHaveLength(1);
  });

  it('lets only one of two uses at the same instant succeed', async () => {
    const { token } = await signedUp();

    const results = await Promise.allSettled([
      verifyEmail(t.deps, { token, password: PASSWORD }),
      verifyEmail(t.deps, { token, password: PASSWORD }),
    ]);

    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
  });
});
