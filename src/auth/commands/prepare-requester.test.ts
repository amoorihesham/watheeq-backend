import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { makeTenant } from '../../../test/support/tenant.ts';
import { hashToken } from '../verification-token.ts';
import { issueInvitation, prepareRequester } from './prepare-requester.ts';

const t = useTestDeps();

describe('prepareRequester', () => {
  it('makes a prepared account with the requester role and no password', async () => {
    const acme = await makeTenant(t.deps);
    const email = `new-${randomUUID()}@${acme.domain}`;

    const id = await t.deps.db
      .transaction()
      .execute((tx) =>
        prepareRequester(
          { db: tx, now: t.deps.now },
          { tenantId: acme.tenantId, email, name: 'Omar' },
        ),
      );

    const user = await t.deps.db
      .selectFrom('users')
      .select(['id', 'status', 'name', 'password_hash', 'created_at'])
      .where('email', '=', email)
      .executeTakeFirstOrThrow();
    expect(user).toEqual({
      id,
      status: 'prepared',
      name: 'Omar',
      password_hash: null,
      created_at: DEMO_INSTANT,
    });
    const roles = await t.deps.db
      .selectFrom('role_grants')
      .select('role')
      .where('user_id', '=', id)
      .execute();
    expect(roles).toEqual([{ role: 'requester' }]);
  });

  it('returns null and changes nothing when the address already has an account, here or elsewhere', async () => {
    const acme = await makeTenant(t.deps);
    const globex = await makeTenant(t.deps);

    for (const email of [acme.gc.email, globex.gc.email]) {
      const id = await t.deps.db
        .transaction()
        .execute((tx) =>
          prepareRequester(
            { db: tx, now: t.deps.now },
            { tenantId: acme.tenantId, email, name: 'Other' },
          ),
        );
      expect(id).toBeNull();
      const user = await t.deps.db
        .selectFrom('users')
        .select(['name', 'status'])
        .where('email', '=', email)
        .executeTakeFirstOrThrow();
      expect(user.name).not.toBe('Other');
    }
  });
});

describe('issueInvitation', () => {
  it('stores only the hash, valid 7 days, and a newer one replaces it', async () => {
    const acme = await makeTenant(t.deps);
    const email = `invite-${randomUUID()}@${acme.domain}`;
    const issue = () =>
      t.deps.db.transaction().execute(async (tx) => {
        const deps = { db: tx, now: t.deps.now };
        const userId =
          (await prepareRequester(deps, { tenantId: acme.tenantId, email, name: 'Omar' })) ??
          (
            await tx
              .selectFrom('users')
              .select('id')
              .where('email', '=', email)
              .executeTakeFirstOrThrow()
          ).id;
        const token = await issueInvitation(deps, { tenantId: acme.tenantId, userId });
        // The clock is pinned, so neither call is older than the other and both store their token.
        if (token === null) throw new Error('the invitation was not stored');
        return { userId, token };
      });

    const first = await issue();
    const second = await issue();

    const rows = await t.deps.db
      .selectFrom('invitations')
      .selectAll()
      .where('user_id', '=', first.userId)
      .execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.token_hash.equals(hashToken(second.token))).toBe(true);
    expect(rows[0]?.token_hash.equals(hashToken(first.token))).toBe(false);
    expect(rows[0]?.expires_at).toEqual(new Date(DEMO_INSTANT.getTime() + 7 * 24 * 3600 * 1000));
  });
});
