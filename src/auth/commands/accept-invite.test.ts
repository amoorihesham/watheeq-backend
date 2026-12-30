import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { makeTenant, TEST_PASSWORD } from '../../../test/support/tenant.ts';
import { permissionsOf } from '../../core/permissions.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { createRequest } from '../../requests/commands/create-request.ts';
import { listRequests } from '../../requests/list-requests.ts';
import { verifyPassword } from '../password.ts';
import { INVITATION_LIFETIME_MS } from '../verification-token.ts';
import { acceptInvite } from './accept-invite.ts';
import { createInvitedAccount } from './create-invited-account.ts';
import { login } from './login.ts';

const t = useTestDeps();
let tenant: Awaited<ReturnType<typeof makeTenant>>;

beforeAll(async () => {
  tenant = await makeTenant(t.deps);
});

const gc = () => ({
  tenantId: tenant.tenantId,
  userId: tenant.gc.id,
  roles: ['gc' as const],
  permissions: permissionsOf(['gc']),
});

/** The GC logs a request for a new address at `at`; returns the prepared account and its link token. */
async function logged(at: Date = DEMO_INSTANT, email = `invitee-${randomUUID()}@${tenant.domain}`) {
  const { id: requestId } = await createRequest({ db: t.deps.db, now: fixedNow(at) }, gc(), {
    serviceType: 'legal_opinion',
    priority: 'normal',
    urgentReason: null,
    subject: 'Overtime policy for Ramadan',
    description: 'HR asks whether the new overtime policy complies with the labour law.',
    attachmentIds: [],
    onBehalfOf: { email, name: 'Khalid Al-Harbi', channel: 'call' },
    acceptNow: null,
  });
  const row = await t.deps.db
    .selectFrom('users as u')
    .innerJoin('outbox_emails as e', (join) =>
      join.onRef('e.tenant_id', '=', 'u.tenant_id').onRef('e.user_id', '=', 'u.id'),
    )
    .select(['u.id', 'e.link_path', 'e.created_at'])
    .where('u.email', '=', email)
    .orderBy('e.created_at', 'desc')
    .executeTakeFirstOrThrow();
  const token = new URL(row.link_path ?? '', 'http://x').searchParams.get('token') ?? '';
  return { userId: row.id, email, token, requestId };
}

const accept = (token: string, overrides: Partial<Parameters<typeof acceptInvite>[1]> = {}) =>
  acceptInvite(t.deps, {
    token,
    name: 'Khalid Hassan',
    password: TEST_PASSWORD,
    locale: 'ar',
    ...overrides,
  });

const stateOf = async (userId: string) => ({
  user: await t.deps.db
    .selectFrom('users')
    .selectAll()
    .where('id', '=', userId)
    .executeTakeFirstOrThrow(),
  invitations: await t.deps.db
    .selectFrom('invitations')
    .selectAll()
    .where('user_id', '=', userId)
    .execute(),
});

const tokenInvalid = { kind: 'bad_request', code: 'token_invalid' };

describe('acceptInvite', () => {
  it('completes the prepared account, uses the link up, and lets the person log in and see the request', async () => {
    const { userId, email, token, requestId } = await logged();

    await accept(token);

    const { user, invitations } = await stateOf(userId);
    expect(user).toMatchObject({
      status: 'active',
      name: 'Khalid Hassan',
      locale: 'ar',
      time_zone: 'Asia/Riyadh',
    });
    expect(await verifyPassword(TEST_PASSWORD, user.password_hash ?? '')).toBe(true);
    expect(invitations).toEqual([]);
    const { userId: who } = await login(t.deps, { email, password: TEST_PASSWORD, ip: '10.0.0.1' });
    expect(who).toBe(userId);
    const mine = await listRequests(
      t.deps,
      {
        tenantId: tenant.tenantId,
        userId,
        roles: ['requester'],
        permissions: permissionsOf(['requester']),
      },
      { queue: 'mine' },
    );
    expect(mine.items.map((item) => item.id)).toEqual([requestId]);
  });

  it('completes an invited account too', async () => {
    const { userId, token } = await logged();
    await t.deps.db
      .updateTable('users')
      .set({ status: 'invited' })
      .where('id', '=', userId)
      .execute();

    await accept(token, { locale: 'en' });

    expect((await stateOf(userId)).user).toMatchObject({ status: 'active', locale: 'en' });
  });

  it('completes an account made by createInvitedAccount with its roles intact and the right session roles', async () => {
    const email = `invited-${randomUUID()}@${tenant.domain}`;
    const made = await t.deps.db.transaction().execute((tx) =>
      createInvitedAccount(
        { db: tx, now: t.deps.now },
        {
          tenantId: tenant.tenantId,
          email,
          name: 'Layla',
          outsideDomains: false,
          roles: ['handler', 'requester'],
          grantedBy: tenant.tenantAdmin.id,
        },
      ),
    );
    if (!made) throw new Error('not created');

    await accept(made.token, { name: 'Layla Nasser', locale: 'en' });

    const { user, invitations } = await stateOf(made.userId);
    expect(user).toMatchObject({
      status: 'active',
      name: 'Layla Nasser',
      locale: 'en',
      time_zone: 'Asia/Riyadh',
    });
    expect(invitations).toEqual([]);
    const roles = await t.deps.db
      .selectFrom('role_grants')
      .select(['role', 'granted_by'])
      .where('user_id', '=', made.userId)
      .orderBy('role')
      .execute();
    expect(roles).toEqual([
      { role: 'requester', granted_by: tenant.tenantAdmin.id },
      { role: 'handler', granted_by: tenant.tenantAdmin.id },
    ]);
    const { userId: who } = await login(t.deps, { email, password: TEST_PASSWORD, ip: '10.0.0.1' });
    expect(who).toBe(made.userId);
  });

  it('refuses an unknown token', async () => {
    await expect(accept('never-issued')).rejects.toMatchObject(tokenInvalid);
  });

  it('refuses an expired token and changes nothing', async () => {
    const { userId, token } = await logged();
    const before = await stateOf(userId);

    await expect(
      acceptInvite(
        {
          ...t.deps,
          now: fixedNow(new Date(DEMO_INSTANT.getTime() + INVITATION_LIFETIME_MS)),
        },
        { token, name: 'Khalid Hassan', password: TEST_PASSWORD, locale: 'ar' },
      ),
    ).rejects.toMatchObject(tokenInvalid);

    expect(await stateOf(userId)).toEqual(before);
  });

  it('refuses a used token', async () => {
    const { token } = await logged();
    await accept(token);

    await expect(accept(token)).rejects.toMatchObject(tokenInvalid);
  });

  it('refuses a link replaced by a newer logging, and the newer link works', async () => {
    const first = await logged();
    const second = await logged(new Date(DEMO_INSTANT.getTime() + 60_000), first.email);
    expect(second.userId).toBe(first.userId);
    const before = await stateOf(first.userId);

    await expect(accept(first.token)).rejects.toMatchObject(tokenInvalid);

    expect(await stateOf(first.userId)).toEqual(before);
    await accept(second.token);
    expect((await stateOf(first.userId)).user.status).toBe('active');
  });

  it.each(['pending_verification', 'active', 'deactivated'] as const)(
    'refuses a link whose account is now %s, and leaves the account and the link as they were',
    async (status) => {
      const { userId, token } = await logged();
      await t.deps.db
        .updateTable('users')
        .set({
          status,
          ...(status === 'deactivated' ? { deactivated_at: DEMO_INSTANT } : {}),
          ...(status === 'active' ? { password_hash: 'not-a-real-hash' } : {}),
        })
        .where('id', '=', userId)
        .execute();
      const before = await stateOf(userId);

      await expect(accept(token)).rejects.toMatchObject(tokenInvalid);

      expect(await stateOf(userId)).toEqual(before);
      expect(before.invitations).toHaveLength(1);
    },
  );

  it('refuses a common password with 422 and leaves the link usable', async () => {
    const { userId, token } = await logged();
    const before = await stateOf(userId);

    await expect(accept(token, { password: 'Qwerty123456' })).rejects.toMatchObject({
      kind: 'invalid',
      code: 'validation_failed',
      errors: [{ field: 'password', code: 'password_too_common' }],
    });

    expect(await stateOf(userId)).toEqual(before);
    await accept(token);
    expect((await stateOf(userId)).user.status).toBe('active');
  });

  it('lets one of two accepts of the same token through and refuses the other', async () => {
    const { userId, token } = await logged();

    const results = await Promise.allSettled([
      accept(token, { name: 'First Person' }),
      accept(token, { name: 'Second Person' }),
    ]);

    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const lost = results.find((r) => r.status === 'rejected');
    expect(lost).toMatchObject({ reason: tokenInvalid });
    const { user, invitations } = await stateOf(userId);
    expect(user.status).toBe('active');
    expect(['First Person', 'Second Person']).toContain(user.name);
    // The claim is the delete: the winner's transaction must have taken the row, so nothing is left
    // for a third try, whatever the account's status says by then.
    expect(invitations).toEqual([]);
  });
});
