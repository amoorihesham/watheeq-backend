import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDeps } from '../../../test/support/deps.ts';
import { makeTenant } from '../../../test/support/tenant.ts';
import { fixedNow } from '../../platform/time/now.ts';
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
  await signup(t.deps, { email, name: 'Sara', password: 'correct-horse-battery', locale: 'ar' });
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

const tokenInvalid = { kind: 'bad_request', code: 'token_invalid' };

describe('verifyEmail', () => {
  it('activates the account and uses the link up', async () => {
    const { userId, token } = await signedUp();

    await verifyEmail(t.deps, { token });

    expect(await statusOf(userId)).toBe('active');
    expect(await verificationsOf(userId)).toEqual([]);
  });

  it('refuses the same link the second time', async () => {
    const { token } = await signedUp();
    await verifyEmail(t.deps, { token });

    await expect(verifyEmail(t.deps, { token })).rejects.toMatchObject(tokenInvalid);
  });

  it('refuses a token it never issued', async () => {
    await expect(verifyEmail(t.deps, { token: 'never-issued' })).rejects.toMatchObject(
      tokenInvalid,
    );
  });

  it('works until 24 hours have passed, and refuses from then on, leaving the account pending', async () => {
    const { userId, token } = await signedUp();
    const issued = t.deps.now().getTime();
    const at = (ms: number) => ({ ...t.deps, now: fixedNow(new Date(issued + ms)) });
    const day = 24 * 60 * 60 * 1000;

    await expect(verifyEmail(at(day), { token })).rejects.toMatchObject(tokenInvalid);
    expect(await statusOf(userId)).toBe('pending_verification');

    await verifyEmail(at(day - 1), { token });
    expect(await statusOf(userId)).toBe('active');
  });

  it('refuses a link for an account no longer waiting, and keeps the link as it was', async () => {
    const { userId, token } = await signedUp();
    await t.deps.db
      .updateTable('users')
      .set({ status: 'deactivated', deactivated_at: t.deps.now() })
      .where('id', '=', userId)
      .execute();

    await expect(verifyEmail(t.deps, { token })).rejects.toMatchObject(tokenInvalid);
    expect(await statusOf(userId)).toBe('deactivated');
    expect(await verificationsOf(userId)).toHaveLength(1);
  });

  it('lets only one of two uses at the same instant succeed', async () => {
    const { token } = await signedUp();

    const results = await Promise.allSettled([
      verifyEmail(t.deps, { token }),
      verifyEmail(t.deps, { token }),
    ]);

    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
  });
});
