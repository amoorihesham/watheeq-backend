import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { makeTenant } from '../../../test/support/tenant.ts';
import { hashToken } from '../verification-token.ts';
import { createInvitedAccount } from './create-invited-account.ts';

const t = useTestDeps();

const create = (input: Parameters<typeof createInvitedAccount>[1]) =>
  t.deps.db.transaction().execute((tx) => createInvitedAccount({ db: tx, now: t.deps.now }, input));

describe('createInvitedAccount', () => {
  it('makes an invited account with its roles, its grantor, and its one invitation', async () => {
    const acme = await makeTenant(t.deps);
    const email = `contractor-${randomUUID()}@outside-${randomUUID()}.com`;

    const made = await create({
      tenantId: acme.tenantId,
      email,
      name: 'Layla',
      outsideDomains: true,
      roles: ['handler', 'requester'],
      grantedBy: acme.tenantAdmin.id,
    });

    expect(made).not.toBeNull();
    const user = await t.deps.db
      .selectFrom('users')
      .select([
        'id',
        'tenant_id',
        'status',
        'name',
        'password_hash',
        'outside_domains',
        'created_at',
      ])
      .where('email', '=', email)
      .executeTakeFirstOrThrow();
    expect(user).toEqual({
      id: made?.userId,
      tenant_id: acme.tenantId,
      status: 'invited',
      name: 'Layla',
      password_hash: null,
      outside_domains: true,
      created_at: DEMO_INSTANT,
    });
    const grants = await t.deps.db
      .selectFrom('role_grants')
      .select(['role', 'granted_by', 'granted_at', 'ends_at'])
      .where('user_id', '=', user.id)
      .orderBy('role')
      .execute();
    expect(grants).toEqual([
      // The role column sorts in the enum's order, requester first.
      {
        role: 'requester',
        granted_by: acme.tenantAdmin.id,
        granted_at: DEMO_INSTANT,
        ends_at: null,
      },
      { role: 'handler', granted_by: acme.tenantAdmin.id, granted_at: DEMO_INSTANT, ends_at: null },
    ]);
    const invitations = await t.deps.db
      .selectFrom('invitations')
      .select(['tenant_id', 'token_hash', 'expires_at'])
      .where('user_id', '=', user.id)
      .execute();
    expect(invitations).toHaveLength(1);
    expect(invitations[0]?.token_hash.equals(hashToken(made?.token ?? ''))).toBe(true);
    expect(invitations[0]?.expires_at).toEqual(
      new Date(DEMO_INSTANT.getTime() + 7 * 24 * 3600_000),
    );
  });

  it('marks an on-domain account as not outside and accepts an empty role list', async () => {
    const acme = await makeTenant(t.deps);
    const email = `inside-${randomUUID()}@${acme.domain}`;

    await create({
      tenantId: acme.tenantId,
      email,
      name: 'Sami',
      outsideDomains: false,
      roles: [],
      grantedBy: acme.gc.id,
    });

    const user = await t.deps.db
      .selectFrom('users')
      .select(['id', 'outside_domains'])
      .where('email', '=', email)
      .executeTakeFirstOrThrow();
    expect(user.outside_domains).toBe(false);
    const grants = await t.deps.db
      .selectFrom('role_grants')
      .select('role')
      .where('user_id', '=', user.id)
      .execute();
    expect(grants).toEqual([]);
  });

  it('returns null and writes nothing when the address has an account, here or in another tenant', async () => {
    const acme = await makeTenant(t.deps);
    const globex = await makeTenant(t.deps);

    for (const taken of [acme.handlerOne, globex.gc]) {
      const email = (
        await t.deps.db
          .selectFrom('users')
          .select('email')
          .where('id', '=', taken.id)
          .executeTakeFirstOrThrow()
      ).email;
      const made = await create({
        tenantId: acme.tenantId,
        email: email ?? '',
        name: 'Other',
        outsideDomains: true,
        roles: ['tenant_admin'],
        grantedBy: acme.tenantAdmin.id,
      });

      expect(made).toBeNull();
      const user = await t.deps.db
        .selectFrom('users')
        .select(['id', 'name', 'status'])
        .where('id', '=', taken.id)
        .executeTakeFirstOrThrow();
      expect(user.name).not.toBe('Other');
      expect(user.status).toBe('active');
      const stray = await t.deps.db
        .selectFrom('role_grants')
        .select('role')
        .where('user_id', '=', taken.id)
        .where('granted_by', '=', acme.tenantAdmin.id)
        .execute();
      expect(stray).toEqual([]);
      const invitations = await t.deps.db
        .selectFrom('invitations')
        .select('user_id')
        .where('user_id', '=', taken.id)
        .execute();
      expect(invitations).toEqual([]);
    }
  });
});
