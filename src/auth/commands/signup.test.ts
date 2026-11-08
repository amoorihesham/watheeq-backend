import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDeps } from '../../../test/support/deps.ts';
import { makeTenant } from '../../../test/support/tenant.ts';
import { hashToken } from '../verification-token.ts';
import { signup } from './signup.ts';

const t = useTestDeps();
let tenant: Awaited<ReturnType<typeof makeTenant>>;
let otherTenant: Awaited<ReturnType<typeof makeTenant>>;

beforeAll(async () => {
  tenant = await makeTenant(t.deps, { domain: `signup-${randomUUID()}.sa` });
  otherTenant = await makeTenant(t.deps, { domain: `signup-other-${randomUUID()}.sa` });
});

const newEmail = (domain = tenant.domain) => `person-${randomUUID()}@${domain}`;
const input = (email: string, password = 'correct-horse-battery') =>
  ({ email, name: 'Sara Al-Qahtani', password, locale: 'en' }) as const;

const userByEmail = (email: string) =>
  t.deps.db
    .selectFrom('users')
    .select(['tenant_id', 'id', 'email', 'name', 'locale', 'status', 'password_hash'])
    .where('email', '=', email)
    .execute();

const outboxFor = (userId: string) =>
  t.deps.db
    .selectFrom('outbox_emails')
    .select(['tenant_id', 'template', 'link_path'])
    .where('user_id', '=', userId)
    .execute();

const verificationsFor = (userId: string) =>
  t.deps.db
    .selectFrom('email_verifications')
    .select(['tenant_id', 'token_hash', 'expires_at', 'created_at'])
    .where('user_id', '=', userId)
    .execute();

const rowCounts = async () => {
  const count = (table: 'users' | 'role_grants' | 'email_verifications' | 'outbox_emails') =>
    t.deps.db
      .selectFrom(table)
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .executeTakeFirstOrThrow();
  return Promise.all([
    count('users'),
    count('role_grants'),
    count('email_verifications'),
    count('outbox_emails'),
  ]);
};

describe('signup: a new address on a registered domain', () => {
  it('creates a pending requester, a verification, and a verification email with its token', async () => {
    const email = newEmail();

    await signup(t.deps, input(email));

    const [user] = await userByEmail(email);
    expect(user).toMatchObject({
      tenant_id: tenant.tenantId,
      email,
      name: 'Sara Al-Qahtani',
      locale: 'en',
      status: 'pending_verification',
      password_hash: expect.stringMatching(/^scrypt\$/),
    });
    if (!user) throw new Error('no user');

    const roles = await t.deps.db
      .selectFrom('role_grants')
      .select(['role', 'granted_by', 'granted_at'])
      .where('user_id', '=', user.id)
      .execute();
    expect(roles).toEqual([{ role: 'requester', granted_by: null, granted_at: t.deps.now() }]);

    const outbox = await outboxFor(user.id);
    expect(outbox).toEqual([
      {
        tenant_id: tenant.tenantId,
        template: 'verify_email',
        link_path: expect.stringMatching(/^\/verify-email\?token=[\w-]{43}$/),
      },
    ]);
    const token = new URL(outbox[0]?.link_path ?? '', 'http://x').searchParams.get('token') ?? '';

    expect(await verificationsFor(user.id)).toEqual([
      {
        tenant_id: tenant.tenantId,
        token_hash: hashToken(token),
        expires_at: new Date(t.deps.now().getTime() + 24 * 60 * 60 * 1000),
        created_at: t.deps.now(),
      },
    ]);
  });

  it('stores the address in lowercase and matches the domain in any case', async () => {
    const email = newEmail();

    await signup(t.deps, input(email.toUpperCase()));

    expect(await userByEmail(email)).toHaveLength(1);
  });
});

describe('signup: refusals, each leaving no rows', () => {
  it('refuses a domain no tenant registered with domain_not_registered on email', async () => {
    const before = await rowCounts();

    await expect(signup(t.deps, input(`sara-${randomUUID()}@gmail.com`))).rejects.toMatchObject({
      kind: 'invalid',
      code: 'validation_failed',
      errors: [{ field: 'email', code: 'domain_not_registered' }],
    });
    expect(await rowCounts()).toEqual(before);
  });

  it('refuses a common password, in any case, with password_too_common on password', async () => {
    const before = await rowCounts();

    await expect(signup(t.deps, input(newEmail(), 'Qwerty123456'))).rejects.toMatchObject({
      kind: 'invalid',
      code: 'validation_failed',
      errors: [{ field: 'password', code: 'password_too_common' }],
    });
    expect(await rowCounts()).toEqual(before);
  });

  it('reports both problems at once', async () => {
    await expect(
      signup(t.deps, input(`sara-${randomUUID()}@gmail.com`, 'qwerty123456')),
    ).rejects.toMatchObject({
      errors: [
        { field: 'email', code: 'domain_not_registered' },
        { field: 'password', code: 'password_too_common' },
      ],
    });
  });
});

describe('signup: an address that already has an account', () => {
  it('sends "you already have an account" instead, and changes nothing else', async () => {
    const email = newEmail();
    await signup(t.deps, input(email));
    const [first] = await userByEmail(email);
    if (!first) throw new Error('no user');

    await signup(t.deps, {
      ...input(email),
      name: 'Someone Else',
      password: 'another-long-phrase',
    });

    expect(await userByEmail(email)).toEqual([first]);
    expect((await outboxFor(first.id)).map((row) => [row.template, row.link_path])).toEqual([
      ['verify_email', expect.stringMatching(/^\/verify-email\?token=/)],
      ['account_exists', '/login'],
    ]);
    expect(await verificationsFor(first.id)).toHaveLength(1);
  });

  it('emails the tenant that holds the account, even when the domain belongs to another', async () => {
    // An account in the other tenant on this tenant's domain, such as an address that moved.
    const email = newEmail();
    const moved = await t.deps.db
      .insertInto('users')
      .values({
        tenant_id: otherTenant.tenantId,
        email,
        name: 'Moved',
        status: 'active',
        created_at: t.deps.now(),
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    await signup(t.deps, input(email));

    expect(await outboxFor(moved.id)).toEqual([
      { tenant_id: otherTenant.tenantId, template: 'account_exists', link_path: '/login' },
    ]);
    expect(await userByEmail(email)).toHaveLength(1);
  });

  it('lets one of two sign-ups at the same instant create the account; the other sends account_exists', async () => {
    const email = newEmail(otherTenant.domain);

    await Promise.all([signup(t.deps, input(email)), signup(t.deps, input(email))]);

    const users = await userByEmail(email);
    expect(users).toHaveLength(1);
    const templates = (await outboxFor(users[0]?.id ?? '')).map((row) => row.template).sort();
    expect(templates).toEqual(['account_exists', 'verify_email']);
  });
});
