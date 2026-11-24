import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDeps } from '../../../test/support/deps.ts';
import { makeTenant } from '../../../test/support/tenant.ts';
import type { UserStatus } from '../../platform/db/schema.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { hashToken } from '../verification-token.ts';
import { RESET_LIFETIME_MS, requestPasswordReset } from './request-password-reset.ts';
import { resendVerification } from './resend-verification.ts';
import { signup } from './signup.ts';
import { verifyEmail } from './verify-email.ts';

const t = useTestDeps();
let tenant: Awaited<ReturnType<typeof makeTenant>>;

beforeAll(async () => {
  tenant = await makeTenant(t.deps, { domain: `reset-${randomUUID()}.sa` });
});

const minute = 60 * 1000;
const at = (ms: number) => ({ ...t.deps, now: fixedNow(new Date(t.deps.now().getTime() + ms)) });
const newEmail = (domain = tenant.domain) => `person-${randomUUID()}@${domain}`;

/** An account in a given state, inserted directly, as the seed and invitations will make them. */
async function accountIn(status: UserStatus, email = newEmail()) {
  const { id } = await t.deps.db
    .insertInto('users')
    .values({
      tenant_id: tenant.tenantId,
      email,
      name: 'Sara',
      status,
      deactivated_at: status === 'deactivated' ? new Date(0) : null,
      created_at: t.deps.now(),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return { id, email };
}

async function outboxFor(userId: string) {
  return t.deps.db
    .selectFrom('outbox_emails')
    .select(['template', 'link_path'])
    .where('tenant_id', '=', tenant.tenantId)
    .where('user_id', '=', userId)
    .orderBy('id')
    .execute();
}

async function resetsFor(userId: string) {
  return t.deps.db
    .selectFrom('password_resets')
    .select(['token_hash', 'expires_at', 'created_at'])
    .where('tenant_id', '=', tenant.tenantId)
    .where('user_id', '=', userId)
    .execute();
}

const tokenOf = (linkPath: string | null) =>
  new URL(linkPath ?? '', 'http://x').searchParams.get('token') ?? '';

describe('requestPasswordReset', () => {
  it('gives an active account a link valid 60 minutes, storing only the token hash', async () => {
    const { id, email } = await accountIn('active');

    await requestPasswordReset(t.deps, { email: email.toUpperCase() });

    const [sent, ...more] = await outboxFor(id);
    expect(more).toEqual([]);
    expect(sent?.template).toBe('reset_password');
    expect(sent?.link_path).toMatch(/^\/reset-password\?token=[\w-]{43}$/);
    const token = tokenOf(sent?.link_path ?? null);
    expect(await resetsFor(id)).toEqual([
      {
        token_hash: hashToken(token),
        created_at: t.deps.now(),
        expires_at: new Date(t.deps.now().getTime() + RESET_LIFETIME_MS),
      },
    ]);
  });

  it('replaces an earlier reset link, so only the newest one is stored', async () => {
    const { id, email } = await accountIn('active');
    await requestPasswordReset(t.deps, { email });

    await requestPasswordReset(at(5 * minute), { email });

    const [, second] = await outboxFor(id);
    const resets = await resetsFor(id);
    expect(resets).toHaveLength(1);
    expect(resets[0]?.token_hash).toEqual(hashToken(tokenOf(second?.link_path ?? null)));
    expect(resets[0]?.created_at).toEqual(new Date(t.deps.now().getTime() + 5 * minute));
  });

  it('gives an account waiting for verification a fresh verification link that works', async () => {
    const email = newEmail();
    await signup(t.deps, { email, name: 'Sara', locale: 'ar' });
    const { id } = await t.deps.db
      .selectFrom('users')
      .select('id')
      .where('email', '=', email)
      .executeTakeFirstOrThrow();

    await requestPasswordReset(t.deps, { email });

    const [first, second, ...more] = await outboxFor(id);
    expect(more).toEqual([]);
    expect(second?.template).toBe('verify_email');
    expect(await resetsFor(id)).toEqual([]);
    await expect(
      verifyEmail(t.deps, {
        token: tokenOf(first?.link_path ?? null),
        password: 'a-new-passphrase',
      }),
    ).rejects.toMatchObject({ code: 'token_invalid' });
    await verifyEmail(t.deps, {
      token: tokenOf(second?.link_path ?? null),
      password: 'a-new-passphrase',
    });
  });

  it.each(['deactivated', 'invited', 'prepared'] as const)(
    'sends nothing to an account that is %s, and stores no link',
    async (status) => {
      const { id, email } = await accountIn(status);

      await expect(requestPasswordReset(t.deps, { email })).resolves.toBeUndefined();

      expect(await outboxFor(id)).toEqual([]);
      expect(await resetsFor(id)).toEqual([]);
    },
  );

  it('sends nothing for an unknown email on a registered domain', async () => {
    const before = await t.deps.db.selectFrom('outbox_emails').select('id').execute();

    await expect(requestPasswordReset(t.deps, { email: newEmail() })).resolves.toBeUndefined();

    expect(await t.deps.db.selectFrom('outbox_emails').select('id').execute()).toEqual(before);
  });

  it('ends quietly for an unknown email on an unregistered domain', async () => {
    await expect(
      requestPasswordReset(t.deps, { email: `sara-${randomUUID()}@gmail.com` }),
    ).resolves.toBeUndefined();
  });

  it('reaches an active account outside every registered domain, and limits it too', async () => {
    const { id, email } = await accountIn('active', `outsider-${randomUUID()}@gmail.com`);

    for (let call = 0; call < 3; call++) await requestPasswordReset(t.deps, { email });

    expect(await outboxFor(id)).toHaveLength(3);
    await expect(requestPasswordReset(t.deps, { email })).rejects.toMatchObject({
      kind: 'rate_limited',
    });
  });

  it('limits an unknown email on an unregistered domain like an account there, so the 429 reveals nothing', async () => {
    const { email: held } = await accountIn('active', `outsider-${randomUUID()}@gmail.com`);
    const unheld = `nobody-${randomUUID()}@gmail.com`;

    for (const email of [held, unheld]) {
      for (let call = 0; call < 3; call++) await requestPasswordReset(t.deps, { email });
      await expect(requestPasswordReset(t.deps, { email })).rejects.toMatchObject({
        kind: 'rate_limited',
        retryAfterSeconds: 60 * 60,
      });
    }
  });

  it('refuses the fourth call within an hour with the wait until the first leaves the window', async () => {
    const { id, email } = await accountIn('active');
    for (const offset of [0, 10, 20]) await requestPasswordReset(at(offset * minute), { email });

    await expect(requestPasswordReset(at(30 * minute), { email })).rejects.toMatchObject({
      kind: 'rate_limited',
      code: 'too_many_attempts',
      retryAfterSeconds: 30 * 60,
    });
    // The refused call sent nothing and kept the third link.
    const sent = await outboxFor(id);
    expect(sent).toHaveLength(3);
    expect((await resetsFor(id))[0]?.token_hash).toEqual(
      hashToken(tokenOf(sent[2]?.link_path ?? null)),
    );
  });

  it('limits an unknown email the same way, so the 429 reveals nothing', async () => {
    const email = newEmail();
    for (let call = 0; call < 3; call++) await requestPasswordReset(t.deps, { email });

    await expect(requestPasswordReset(t.deps, { email })).rejects.toMatchObject({
      kind: 'rate_limited',
    });
  });

  it('shares its limit with resend-verification', async () => {
    const { email } = await accountIn('active');
    await resendVerification(t.deps, { email });
    await resendVerification(t.deps, { email });
    await requestPasswordReset(t.deps, { email });

    await expect(requestPasswordReset(t.deps, { email })).rejects.toMatchObject({
      kind: 'rate_limited',
    });
    await expect(resendVerification(t.deps, { email })).rejects.toMatchObject({
      kind: 'rate_limited',
    });
  });
});
