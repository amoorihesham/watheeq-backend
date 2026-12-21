import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import {
  blockedOrSettled,
  heldOpen,
  waitForLockWaiters,
} from '../../../test/support/lock-waiters.ts';
import { submitRequest } from '../../../test/support/requests.ts';
import {
  addUser,
  makeTenantWithoutGc,
  makeTenantWithoutSection,
  TEST_PASSWORD,
} from '../../../test/support/tenant.ts';
import { acceptInvite } from '../../auth/commands/accept-invite.ts';
import { confirmPasswordReset } from '../../auth/commands/confirm-password-reset.ts';
import { login } from '../../auth/commands/login.ts';
import { requestPasswordReset } from '../../auth/commands/request-password-reset.ts';
import { signup } from '../../auth/commands/signup.ts';
import { verifyEmail } from '../../auth/commands/verify-email.ts';
import {
  activatePendingUser,
  completeInvitedUser,
  deleteEmailVerificationOf,
  deleteInvitationOf,
  insertLoginFailure,
  insertResend,
  lockUserStatus,
  recentLoginFailures,
  recentResendsOf,
  refreshPendingProfile,
  replaceEmailVerification,
  replaceInvitation,
  takeEmailVerification,
  takeInvitation,
  turnUnfinishedIntoPending,
} from '../../auth/queries.ts';
import { hashToken, newToken } from '../../auth/verification-token.ts';
import { Refusal } from '../../core/refusal.ts';
import { acceptRequest } from '../../requests/commands/accept-request.ts';
import { createRequest } from '../../requests/commands/create-request.ts';
import { getRequestDetail } from '../../requests/request-detail.ts';
import {
  clearUserRow,
  insertGcGrant,
  lockTenantAdminGrants,
  lockUserForRoleChange,
} from '../queries.ts';
import { findTenantGcId } from '../tenant-gc.ts';
import { appointGc } from './appoint-gc.ts';
import { deactivateUser } from './deactivate-user.ts';
import { inviteUser } from './invite-user.ts';
import { removeRole } from './remove-role.ts';

const t = useTestDeps();

type Tenant = Awaited<ReturnType<typeof makeTenantWithoutSection>>;
let tn: Tenant;
beforeAll(async () => {
  tn = await makeTenantWithoutSection(t.deps);
});

const gcOf = (x: Pick<Tenant, 'tenantId' | 'gc'>) => testActor(x.tenantId, x.gc.id, ['gc']);
const itAdminOf = (x: Pick<Tenant, 'tenantId' | 'itAdmin'>) =>
  testActor(x.tenantId, x.itAdmin.id, ['it_admin']);
const adminOf = (x: Pick<Tenant, 'tenantId' | 'tenantAdmin'>) =>
  testActor(x.tenantId, x.tenantAdmin.id, ['tenant_admin']);

const refusalOf = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Refusal);
  return error as Refusal;
};

const userRow = (id: string) =>
  t.deps.db
    .selectFrom('users')
    .select(['status', 'name', 'email', 'password_hash', 'deactivated_at', 'erased_at'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();

const eventsOf = (userId: string, action = 'user.deactivated') =>
  t.deps.db
    .selectFrom('audit_events')
    .select(['action', 'actor_id', 'target_type', 'data'])
    .where('target_id', '=', userId)
    .where('action', '=', action)
    .execute();

const rolesOf = async (userId: string) =>
  (await t.deps.db.selectFrom('role_grants').select('role').where('user_id', '=', userId).execute())
    .map((r) => r.role)
    .sort();

const countOf = async (
  table:
    | 'sessions'
    | 'invitations'
    | 'email_verifications'
    | 'password_resets'
    | 'notifications'
    | 'outbox_emails'
    | 'requester_lookups',
  userId: string,
) =>
  (
    await t.deps.db
      .selectFrom(table)
      .select(sql<number>`count(*)::int`.as('n'))
      .where('user_id', '=', userId)
      .executeTakeFirstOrThrow()
  ).n;

const tokenOf = (linkPath: string | null) =>
  new URL(linkPath ?? '', 'http://x').searchParams.get('token') ?? '';

/** The newest token the system emailed this user for a link starting with `prefix`. */
async function linkTokenOf(userId: string, prefix: string) {
  const row = await t.deps.db
    .selectFrom('outbox_emails')
    .select('link_path')
    .where('user_id', '=', userId)
    .where('link_path', 'like', `${prefix}%`)
    .orderBy('id', 'desc')
    .executeTakeFirstOrThrow();
  return tokenOf(row.link_path);
}

async function sessionOf(x: { tenantId: string }, userId: string) {
  await t.deps.db
    .insertInto('sessions')
    .values({
      id_hash: hashToken(randomUUID()),
      tenant_id: x.tenantId,
      user_id: userId,
      created_at: t.deps.now(),
      last_seen_at: t.deps.now(),
    })
    .execute();
}

/** An invited person with a handler role, in the shared tenant. */
async function invited(roles: ('handler' | 'requester')[] = ['handler']) {
  const email = `invited-${randomUUID()}@${tn.domain}`;
  const id = await inviteUser(t.deps, gcOf(tn), { email, name: 'Lina Invited', roles });
  return { id, email };
}

/** A prepared requester: a request was logged for a new address. */
async function prepared(x: Pick<Tenant, 'tenantId' | 'domain' | 'gc'> = tn) {
  const email = `prepared-${randomUUID()}@${x.domain}`;
  const { id: requestId } = await createRequest(t.deps, gcOf(x), {
    serviceType: 'legal_opinion',
    priority: 'normal',
    urgentReason: null,
    subject: 'NDA review',
    description: 'A logged request.',
    attachmentIds: [],
    onBehalfOf: { email, name: 'Khalid Prepared', channel: 'call' },
    acceptNow: null,
  });
  const user = await t.deps.db
    .selectFrom('users')
    .select('id')
    .where('email', '=', email)
    .executeTakeFirstOrThrow();
  return { id: user.id, email, requestId };
}

/** A sign-up waiting for verification. */
async function pending(x: Pick<Tenant, 'domain'> = tn) {
  const email = `pending-${randomUUID()}@${x.domain}`;
  await signup(t.deps, { email, name: 'Noura Pending', locale: 'en' });
  const user = await t.deps.db
    .selectFrom('users')
    .select('id')
    .where('email', '=', email)
    .executeTakeFirstOrThrow();
  return { id: user.id, email };
}

describe('deactivateUser', () => {
  describe('a user who finished sign-up', () => {
    it('ends access: status, deactivated_at, sessions gone, roles kept, one event', async () => {
      const sara = await addUser(t.deps, tn, `Sara${randomUUID().slice(0, 6)}`, 'handler');
      await sessionOf(tn, sara.id);
      await sessionOf(tn, sara.id);

      await deactivateUser(t.deps, itAdminOf(tn), sara.id);

      expect(await userRow(sara.id)).toMatchObject({
        status: 'deactivated',
        email: sara.email,
        name: sara.name,
        erased_at: null,
        deactivated_at: t.deps.now(),
      });
      expect(await countOf('sessions', sara.id)).toBe(0);
      expect(await rolesOf(sara.id)).toEqual(['handler']);
      expect(await eventsOf(sara.id)).toEqual([
        {
          action: 'user.deactivated',
          actor_id: tn.itAdmin.id,
          target_type: 'user',
          data: { userId: sara.id },
        },
      ]);
    });

    it('refuses login and a password reset link issued before', async () => {
      const lama = await addUser(t.deps, tn, `Lama${randomUUID().slice(0, 6)}`, 'requester');
      await requestPasswordReset(t.deps, { email: lama.email });
      const token = await linkTokenOf(lama.id, '/reset-password');

      await deactivateUser(t.deps, adminOf(tn), lama.id);

      const attempt = await refusalOf(
        login(t.deps, { email: lama.email, password: TEST_PASSWORD, ip: '10.0.0.1' }),
      );
      expect(attempt.code).toBe('invalid_credentials');
      const reset = await refusalOf(
        confirmPasswordReset(t.deps, { token, password: 'another-long-password-9' }),
      );
      expect(reset.code).toBe('token_invalid');
      expect((await userRow(lama.id)).password_hash).not.toBeNull();
    });

    it('is a no-op for a user already deactivated: 200, nothing changed, no event', async () => {
      const omar = await addUser(t.deps, tn, `Omar${randomUUID().slice(0, 6)}`, 'handler');
      await deactivateUser(t.deps, itAdminOf(tn), omar.id);
      const before = await userRow(omar.id);

      await deactivateUser(
        { ...t.deps, now: () => new Date('2027-01-01T00:00:00Z') },
        adminOf(tn),
        omar.id,
      );

      expect(await userRow(omar.id)).toEqual(before);
      expect(await eventsOf(omar.id)).toHaveLength(1);
    });

    it('refuses the active GC with 409 is_active_gc and writes nothing', async () => {
      const own = await makeTenantWithoutSection(t.deps);

      const refusal = await refusalOf(deactivateUser(t.deps, itAdminOf(own), own.gc.id));

      expect(refusal).toMatchObject({ kind: 'conflict', code: 'is_active_gc' });
      expect((await userRow(own.gc.id)).status).toBe('active');
      expect(await eventsOf(own.gc.id)).toEqual([]);
    });

    it('refuses the only active Tenant-Admin, and a deactivated admin does not count', async () => {
      const own = await makeTenantWithoutSection(t.deps);
      const second = await addUser(t.deps, own, 'Second', 'tenant_admin');
      await deactivateUser(t.deps, itAdminOf(own), second.id);

      const refusal = await refusalOf(deactivateUser(t.deps, itAdminOf(own), own.tenantAdmin.id));

      expect(refusal).toMatchObject({ kind: 'conflict', code: 'is_last_tenant_admin' });
      expect((await userRow(own.tenantAdmin.id)).status).toBe('active');
      expect(await eventsOf(own.tenantAdmin.id)).toEqual([]);
    });

    it('answers 403 before anything is read, for a handler and for the GC', async () => {
      const sara = await addUser(t.deps, tn, `Sara${randomUUID().slice(0, 6)}`, 'handler');

      const byHandler = await refusalOf(
        deactivateUser(t.deps, testActor(tn.tenantId, tn.handlerOne.id, ['handler']), sara.id),
      );
      const unknown = await refusalOf(deactivateUser(t.deps, gcOf(tn), randomUUID()));

      expect(byHandler.kind).toBe('forbidden');
      expect(unknown.kind).toBe('forbidden');
      expect((await userRow(sara.id)).status).toBe('active');
      expect(await eventsOf(sara.id)).toEqual([]);
    });

    it('answers 404 for another tenant, then 409 only after 404', async () => {
      const other = await makeTenantWithoutSection(t.deps);

      const refusal = await refusalOf(deactivateUser(t.deps, itAdminOf(tn), other.handlerOne.id));

      expect(refusal.kind).toBe('not_found');
      expect((await userRow(other.handlerOne.id)).status).toBe('active');
      expect(await eventsOf(other.handlerOne.id)).toEqual([]);
    });
  });

  describe('a user who never finished sign-up (Q7)', () => {
    it('clears an invited user: name, email, password, roles, links, mail, counts; the address is free', async () => {
      const lina = await invited();
      await t.deps.db
        .insertInto('verification_resends')
        .values({ email: lina.email, called_at: t.deps.now() })
        .execute();
      await t.deps.db
        .insertInto('login_failures')
        .values({ email: lina.email, ip: '10.0.0.9', failed_at: t.deps.now() })
        .execute();
      await t.deps.db
        .insertInto('operator_login_failures')
        .values({ email: lina.email, ip: '10.0.0.9', failed_at: t.deps.now() })
        .execute();
      await t.deps.db
        .insertInto('notifications')
        .values({
          tenant_id: tn.tenantId,
          user_id: lina.id,
          kind: 'work_reassigned_to_gc',
          request_id: null,
          created_at: t.deps.now(),
        })
        .execute();
      await t.deps.db
        .insertInto('requester_lookups')
        .values({ tenant_id: tn.tenantId, user_id: lina.id, called_at: t.deps.now() })
        .execute();
      await replaceEmailVerification(t.deps.db, {
        tenantId: tn.tenantId,
        userId: lina.id,
        tokenHash: newToken().hash,
        expiresAt: new Date(t.deps.now().getTime() + 3600_000),
        at: t.deps.now(),
      });
      expect(await countOf('invitations', lina.id)).toBe(1);
      expect(await countOf('outbox_emails', lina.id)).toBeGreaterThan(0);

      await deactivateUser(t.deps, itAdminOf(tn), lina.id);

      expect(await userRow(lina.id)).toEqual({
        status: 'deactivated',
        name: null,
        email: null,
        password_hash: null,
        deactivated_at: t.deps.now(),
        erased_at: t.deps.now(),
      });
      expect(await rolesOf(lina.id)).toEqual([]);
      for (const table of [
        'invitations',
        'email_verifications',
        'password_resets',
        'notifications',
        'outbox_emails',
        'requester_lookups',
        'sessions',
      ] as const) {
        expect(await countOf(table, lina.id), table).toBe(0);
      }
      const rate = async (
        table: 'verification_resends' | 'login_failures' | 'operator_login_failures',
      ) =>
        (
          await t.deps.db
            .selectFrom(table)
            .select(sql<number>`count(*)::int`.as('n'))
            .where('email', '=', lina.email)
            .executeTakeFirstOrThrow()
        ).n;
      expect(await rate('verification_resends')).toBe(0);
      expect(await rate('login_failures')).toBe(0);
      expect(await rate('operator_login_failures')).toBe(0);
      expect(await eventsOf(lina.id)).toEqual([
        {
          action: 'user.deactivated',
          actor_id: tn.itAdmin.id,
          target_type: 'user',
          data: { userId: lina.id },
        },
      ]);
    });

    it('lets the same address be invited again as a new account', async () => {
      const lina = await invited();
      await deactivateUser(t.deps, itAdminOf(tn), lina.id);

      const again = await inviteUser(t.deps, gcOf(tn), {
        email: lina.email,
        name: 'Lina Again',
        roles: ['handler'],
      });

      expect(again).not.toBe(lina.id);
      expect((await userRow(again)).email).toBe(lina.email);
      expect((await userRow(lina.id)).erased_at).not.toBeNull();
    });

    it('lets the cleared address sign up again on a registered domain, as a new account', async () => {
      const lina = await pending();
      await deactivateUser(t.deps, itAdminOf(tn), lina.id);
      expect(await userRow(lina.id)).toMatchObject({
        email: null,
        name: null,
        password_hash: null,
      });

      await signup(t.deps, { email: lina.email, name: 'Lina Back', locale: 'en' });

      const fresh = await t.deps.db
        .selectFrom('users')
        .select(['id', 'status', 'name'])
        .where('email', '=', lina.email)
        .executeTakeFirstOrThrow();
      expect(fresh).toMatchObject({ status: 'pending_verification', name: 'Lina Back' });
      expect(fresh.id).not.toBe(lina.id);
      expect((await userRow(lina.id)).erased_at).not.toBeNull();
    });

    it('shows requests naming a cleared prepared requester as erased', async () => {
      const khalid = await prepared();

      await deactivateUser(t.deps, itAdminOf(tn), khalid.id);

      const detail = await getRequestDetail(t.deps, gcOf(tn), khalid.requestId);
      expect(detail.requester).toMatchObject({ id: khalid.id, name: null, erased: true });
      expect((await userRow(khalid.id)).email).toBeNull();
      expect(await countOf('invitations', khalid.id)).toBe(0);
      expect(await countOf('outbox_emails', khalid.id)).toBe(0);
    });

    it('does not clear a finished account, even one that was invited', async () => {
      const lina = await invited();
      const token = await linkTokenOf(lina.id, '/accept-invite');
      await acceptInvite(t.deps, {
        token,
        name: 'Lina Done',
        password: TEST_PASSWORD,
        locale: 'en',
      });

      await deactivateUser(t.deps, itAdminOf(tn), lina.id);

      expect(await userRow(lina.id)).toMatchObject({
        status: 'deactivated',
        name: 'Lina Done',
        email: lina.email,
        erased_at: null,
      });
      expect(await rolesOf(lina.id)).toEqual(['handler']);
    });
  });

  describe('races with a deactivation', () => {
    /**
     * A deactivation that has to wait for a held transaction: `blocked` once it queues behind a
     * lock, `settled` if it never needed to wait (what a missing lock looks like).
     */
    async function deactivateBehind(
      held: { release: () => void; done: Promise<unknown> },
      run: () => Promise<void>,
    ) {
      const racing = run();
      const where = await blockedOrSettled(t.deps.db, 1, racing);
      held.release();
      await held.done;
      await racing;
      return where;
    }

    it('two Tenant-Admins deactivating each other at once end with one active', async () => {
      const own = await makeTenantWithoutSection(t.deps);
      const second = await addUser(t.deps, own, 'Second', 'tenant_admin');
      const secondActor = testActor(own.tenantId, second.id, ['tenant_admin']);

      // The first deactivation is past its guard and not yet committed.
      const held = await heldOpen(t.deps.db, async (tx) => {
        await lockUserForRoleChange(tx, own.tenantId, own.tenantAdmin.id);
        await lockTenantAdminGrants(tx, own.tenantId);
        await tx
          .updateTable('users')
          .set({ status: 'deactivated', deactivated_at: t.deps.now() })
          .where('id', '=', own.tenantAdmin.id)
          .execute();
      });
      const racing = deactivateUser(t.deps, secondActor, second.id).then(
        () => null,
        (e: unknown) => e,
      );
      const where = await blockedOrSettled(t.deps.db, 1, racing);
      held.release();
      await held.done;
      const outcome = await racing;

      expect(where).toBe('blocked');
      expect(outcome).toBeInstanceOf(Refusal);
      expect((outcome as Refusal).code).toBe('is_last_tenant_admin');
      expect((await userRow(second.id)).status).toBe('active');
    });

    it('two real deactivations at once leave exactly one active Tenant-Admin', async () => {
      const own = await makeTenantWithoutSection(t.deps);
      const second = await addUser(t.deps, own, 'Second', 'tenant_admin');
      const secondActor = testActor(own.tenantId, second.id, ['tenant_admin']);

      const results = await Promise.allSettled([
        deactivateUser(t.deps, adminOf(own), second.id),
        deactivateUser(t.deps, secondActor, own.tenantAdmin.id),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const statuses = await Promise.all([own.tenantAdmin.id, second.id].map(userRow));
      expect(statuses.filter((u) => u.status === 'active')).toHaveLength(1);
    });

    it('deactivate racing removeRole of the other Tenant-Admin ends with one active admin', async () => {
      const own = await makeTenantWithoutSection(t.deps);
      const second = await addUser(t.deps, own, 'Second', 'tenant_admin');

      // The role removal is past its guard and not yet committed.
      const held = await heldOpen(t.deps.db, async (tx) => {
        await lockUserForRoleChange(tx, own.tenantId, second.id);
        await lockTenantAdminGrants(tx, own.tenantId);
        await tx
          .deleteFrom('role_grants')
          .where('user_id', '=', second.id)
          .where('role', '=', 'tenant_admin')
          .execute();
      });
      const racing = deactivateUser(t.deps, itAdminOf(own), own.tenantAdmin.id).then(
        () => null,
        (e: unknown) => e,
      );
      const where = await blockedOrSettled(t.deps.db, 1, racing);
      held.release();
      await held.done;
      const outcome = await racing;

      expect(where).toBe('blocked');
      expect((outcome as Refusal).code).toBe('is_last_tenant_admin');
      expect((await userRow(own.tenantAdmin.id)).status).toBe('active');
    });

    it('removeRole of an admin racing the other admin deactivated leaves one active admin', async () => {
      const own = await makeTenantWithoutSection(t.deps);
      const second = await addUser(t.deps, own, 'Second', 'tenant_admin');

      const held = await heldOpen(t.deps.db, async (tx) => {
        await lockUserForRoleChange(tx, own.tenantId, own.tenantAdmin.id);
        await lockTenantAdminGrants(tx, own.tenantId);
        await tx
          .updateTable('users')
          .set({ status: 'deactivated', deactivated_at: t.deps.now() })
          .where('id', '=', own.tenantAdmin.id)
          .execute();
      });
      const racing = removeRole(t.deps, adminOf(own), second.id, 'tenant_admin').then(
        () => null,
        (e: unknown) => e,
      );
      const where = await blockedOrSettled(t.deps.db, 1, racing);
      held.release();
      await held.done;
      const outcome = await racing;

      expect(where).toBe('blocked');
      expect((outcome as Refusal).code).toBe('is_last_tenant_admin');
      expect(await rolesOf(second.id)).toContain('tenant_admin');
    });

    it('deactivate racing appointGc of the same user ends with no deactivated GC', async () => {
      const own = await makeTenantWithoutGc(t.deps);
      const khalid = await addUser(t.deps, own, 'Khalid', 'handler');

      // The appointment holds the user's row and has inserted the grant, not yet committed.
      const held = await heldOpen(t.deps.db, async (tx) => {
        await lockUserForRoleChange(tx, own.tenantId, khalid.id);
        await insertGcGrant(tx, {
          tenantId: own.tenantId,
          userId: khalid.id,
          grantedBy: own.tenantAdmin.id,
          at: t.deps.now(),
        });
      });
      const racing = deactivateUser(t.deps, itAdminOf(own), khalid.id).then(
        () => null,
        (e: unknown) => e,
      );
      const where = await blockedOrSettled(t.deps.db, 1, racing);
      held.release();
      await held.done;
      const outcome = await racing;

      expect(where).toBe('blocked');
      expect((outcome as Refusal).code).toBe('is_active_gc');
      expect((await userRow(khalid.id)).status).toBe('active');
      expect(await findTenantGcId(t.deps.db, own.tenantId, t.deps.now())).toBe(khalid.id);
    });

    it('appointGc after a deactivation is refused user_not_active', async () => {
      const own = await makeTenantWithoutGc(t.deps);
      const khalid = await addUser(t.deps, own, 'Khalid', 'handler');

      await deactivateUser(t.deps, itAdminOf(own), khalid.id);

      const refusal = await refusalOf(appointGc(t.deps, adminOf(own), khalid.id));
      expect(refusal.code).toBe('user_not_active');
    });

    it('clearing an invited user racing acceptInvite ends with no password on an erased row', async () => {
      const lina = await invited();
      const token = await linkTokenOf(lina.id, '/accept-invite');

      // The accept, as it runs: the user row, then the invitation, then the completed account.
      const held = await heldOpen(t.deps.db, async (tx) => {
        await lockUserStatus(tx, tn.tenantId, lina.id);
        const invitation = await takeInvitation(tx, hashToken(token), t.deps.now());
        if (!invitation) throw new Error('no invitation');
        await completeInvitedUser(tx, tn.tenantId, lina.id, {
          name: 'Lina Done',
          locale: 'en',
          passwordHash: 'a-hash',
        });
      });
      const where = await deactivateBehind(held, () =>
        deactivateUser(t.deps, itAdminOf(tn), lina.id),
      );

      // The accept won: the account is finished, so it is deactivated, not cleared.
      expect(where).toBe('blocked');
      expect(await userRow(lina.id)).toMatchObject({
        status: 'deactivated',
        name: 'Lina Done',
        password_hash: 'a-hash',
        erased_at: null,
      });
      expect(await countOf('invitations', lina.id)).toBe(0);
    });

    it('acceptInvite behind a clearing finds no invitation and sets no password', async () => {
      const lina = await invited();
      const token = await linkTokenOf(lina.id, '/accept-invite');
      const held = await heldOpen(t.deps.db, async (tx) => {
        await lockUserStatus(tx, tn.tenantId, lina.id);
        await tx.deleteFrom('invitations').where('user_id', '=', lina.id).execute();
        await tx
          .updateTable('users')
          .set({
            name: null,
            email: null,
            password_hash: null,
            status: 'deactivated',
            deactivated_at: t.deps.now(),
            erased_at: t.deps.now(),
          })
          .where('id', '=', lina.id)
          .execute();
      });
      const racing = acceptInvite(t.deps, {
        token,
        name: 'Lina',
        password: TEST_PASSWORD,
        locale: 'en',
      });
      const where = await blockedOrSettled(
        t.deps.db,
        1,
        racing.catch(() => null),
      );
      held.release();
      await held.done;
      const refusal = await refusalOf(racing);

      expect(where).toBe('blocked');
      expect(refusal.code).toBe('token_invalid');
      expect(await userRow(lina.id)).toMatchObject({
        password_hash: null,
        name: null,
        erased_at: t.deps.now(),
      });
    });

    it('clearing a prepared requester racing a createRequest that re-invites it leaves no invite', async () => {
      const khalid = await prepared();
      // A prepared account whose invitation was purged: the re-invite inserts a new row.
      await deleteInvitationOf(t.deps.db, tn.tenantId, khalid.id);

      // The logging, as it runs: the row read `FOR SHARE`, then the invitation and the email.
      const held = await heldOpen(t.deps.db, async (tx) => {
        await tx.selectFrom('users').select('id').where('id', '=', khalid.id).forShare().execute();
        const { token: invite, hash } = newToken();
        await replaceInvitation(tx, {
          tenantId: tn.tenantId,
          userId: khalid.id,
          tokenHash: hash,
          expiresAt: new Date(t.deps.now().getTime() + 3600_000),
          at: t.deps.now(),
        });
        await tx
          .insertInto('outbox_emails')
          .values({
            tenant_id: tn.tenantId,
            user_id: khalid.id,
            template: 'request_logged',
            link_path: `/accept-invite?token=${invite}`,
            request_id: khalid.requestId,
            next_attempt_at: t.deps.now(),
            created_at: t.deps.now(),
          })
          .execute();
      });
      const where = await deactivateBehind(held, () =>
        deactivateUser(t.deps, itAdminOf(tn), khalid.id),
      );

      expect(where).toBe('blocked');
      expect(await userRow(khalid.id)).toMatchObject({
        email: null,
        name: null,
        password_hash: null,
      });
      expect(await countOf('invitations', khalid.id)).toBe(0);
      expect(await countOf('outbox_emails', khalid.id)).toBe(0);
    });

    it('a createRequest behind a clearing finds the address free and invites a new account, not the cleared one', async () => {
      const khalid = await prepared();
      const held = await heldOpen(t.deps.db, async (tx) => {
        await lockUserStatus(tx, tn.tenantId, khalid.id);
        await tx.deleteFrom('invitations').where('user_id', '=', khalid.id).execute();
        await tx.deleteFrom('outbox_emails').where('user_id', '=', khalid.id).execute();
        await tx
          .updateTable('users')
          .set({
            name: null,
            email: null,
            password_hash: null,
            status: 'deactivated',
            deactivated_at: t.deps.now(),
            erased_at: t.deps.now(),
          })
          .where('id', '=', khalid.id)
          .execute();
      });
      const racing = createRequest(t.deps, gcOf(tn), {
        serviceType: 'legal_opinion',
        priority: 'normal',
        urgentReason: null,
        subject: 'Second logging',
        description: 'Same address, logged again.',
        attachmentIds: [],
        onBehalfOf: { email: khalid.email, name: 'Khalid Prepared', channel: 'call' },
        acceptNow: null,
      });
      const where = await blockedOrSettled(
        t.deps.db,
        1,
        racing.catch(() => null),
      );
      held.release();
      await held.done;
      await racing;

      expect(where).toBe('blocked');
      expect(await countOf('invitations', khalid.id)).toBe(0);
      const holder = await t.deps.db
        .selectFrom('users')
        .select(['id', 'status'])
        .where('email', '=', khalid.email)
        .executeTakeFirstOrThrow();
      expect(holder.id).not.toBe(khalid.id);
      expect(holder.status).toBe('prepared');
    });

    it('clearing a pending_verification user racing verifyEmail leaves a finished account whole', async () => {
      const noura = await pending();
      const token = await linkTokenOf(noura.id, '/verify-email');

      // The verification, as it runs: the user row, then the link, then the activated account.
      const held = await heldOpen(t.deps.db, async (tx) => {
        await lockUserStatus(tx, tn.tenantId, noura.id);
        await takeEmailVerification(tx, hashToken(token), t.deps.now());
        await activatePendingUser(tx, tn.tenantId, noura.id, 'a-hash');
      });
      const where = await deactivateBehind(held, () =>
        deactivateUser(t.deps, itAdminOf(tn), noura.id),
      );

      expect(where).toBe('blocked');
      expect(await userRow(noura.id)).toMatchObject({
        status: 'deactivated',
        password_hash: 'a-hash',
        erased_at: null,
      });
    });

    it('verifyEmail behind a clearing finds no verification and sets no password', async () => {
      const noura = await pending();
      const token = await linkTokenOf(noura.id, '/verify-email');
      const held = await heldOpen(t.deps.db, async (tx) => {
        await lockUserStatus(tx, tn.tenantId, noura.id);
        await tx.deleteFrom('email_verifications').where('user_id', '=', noura.id).execute();
        await tx
          .updateTable('users')
          .set({
            name: null,
            email: null,
            password_hash: null,
            status: 'deactivated',
            deactivated_at: t.deps.now(),
            erased_at: t.deps.now(),
          })
          .where('id', '=', noura.id)
          .execute();
      });
      const racing = verifyEmail(t.deps, { token, password: TEST_PASSWORD });
      const where = await blockedOrSettled(
        t.deps.db,
        1,
        racing.catch(() => null),
      );
      held.release();
      await held.done;
      const refusal = await refusalOf(racing);

      expect(where).toBe('blocked');
      expect(refusal.code).toBe('token_invalid');
      expect(await userRow(noura.id)).toMatchObject({ password_hash: null, name: null });
    });

    it('clearing a user racing a sign-up on their prepared address leaves no name and no verification', async () => {
      const khalid = await prepared();

      // The sign-up, as it runs on a prepared row: the user row, its invitation, then the
      // pending account with a new verification and email.
      const held = await heldOpen(t.deps.db, async (tx) => {
        await lockUserStatus(tx, tn.tenantId, khalid.id);
        await deleteInvitationOf(tx, tn.tenantId, khalid.id);
        await turnUnfinishedIntoPending(tx, tn.tenantId, khalid.id, {
          name: 'Khalid Signup',
          locale: 'en',
        });
        await replaceEmailVerification(tx, {
          tenantId: tn.tenantId,
          userId: khalid.id,
          tokenHash: newToken().hash,
          expiresAt: new Date(t.deps.now().getTime() + 3600_000),
          at: t.deps.now(),
        });
        await tx
          .insertInto('outbox_emails')
          .values({
            tenant_id: tn.tenantId,
            user_id: khalid.id,
            template: 'verify_email',
            link_path: '/verify-email?token=T',
            next_attempt_at: t.deps.now(),
            created_at: t.deps.now(),
          })
          .execute();
      });
      const where = await deactivateBehind(held, () =>
        deactivateUser(t.deps, itAdminOf(tn), khalid.id),
      );

      expect(where).toBe('blocked');
      expect(await userRow(khalid.id)).toMatchObject({
        name: null,
        email: null,
        password_hash: null,
      });
      expect(await countOf('email_verifications', khalid.id)).toBe(0);
      expect(await countOf('outbox_emails', khalid.id)).toBe(0);
    });

    it('clearing an unverified user racing a second sign-up leaves no name on the erased row', async () => {
      const noura = await pending();

      // A pending row whose link has expired and been purged, so the second sign-up inserts one.
      await t.deps.db.deleteFrom('email_verifications').where('user_id', '=', noura.id).execute();
      // The second sign-up, as it runs on a pending row: the profile first, then the new link.
      const held = await heldOpen(t.deps.db, async (tx) => {
        await refreshPendingProfile(tx, tn.tenantId, noura.id, {
          name: 'Noura Again',
          locale: 'ar',
        });
        await replaceEmailVerification(tx, {
          tenantId: tn.tenantId,
          userId: noura.id,
          tokenHash: newToken().hash,
          expiresAt: new Date(t.deps.now().getTime() + 3600_000),
          at: t.deps.now(),
        });
      });
      const where = await deactivateBehind(held, () =>
        deactivateUser(t.deps, itAdminOf(tn), noura.id),
      );

      expect(where).toBe('blocked');
      expect(await userRow(noura.id)).toMatchObject({
        name: null,
        email: null,
        password_hash: null,
      });
      expect(await countOf('email_verifications', noura.id)).toBe(0);
    });

    it('a sign-up behind a clearing starts over on the freed address and makes a new account', async () => {
      const khalid = await prepared();
      // The clearing is partway: the row is locked and its links gone, the row not yet cleared.
      const held = await heldOpen(t.deps.db, async (tx) => {
        await lockUserStatus(tx, tn.tenantId, khalid.id);
        await deleteInvitationOf(tx, tn.tenantId, khalid.id);
        await tx
          .updateTable('users')
          .set({
            name: null,
            email: null,
            password_hash: null,
            status: 'deactivated',
            deactivated_at: t.deps.now(),
            erased_at: t.deps.now(),
          })
          .where('id', '=', khalid.id)
          .execute();
      });
      const racing = signup(t.deps, { email: khalid.email, name: 'Khalid New', locale: 'en' });
      const where = await blockedOrSettled(
        t.deps.db,
        1,
        racing.catch(() => null),
      );
      held.release();
      await held.done;
      await racing;

      expect(where).toBe('blocked');
      expect(await userRow(khalid.id)).toMatchObject({
        name: null,
        email: null,
        password_hash: null,
      });
      const fresh = await t.deps.db
        .selectFrom('users')
        .select(['id', 'status', 'name'])
        .where('email', '=', khalid.email)
        .executeTakeFirstOrThrow();
      expect(fresh).toMatchObject({ status: 'pending_verification', name: 'Khalid New' });
      expect(fresh.id).not.toBe(khalid.id);
      expect(await countOf('email_verifications', khalid.id)).toBe(0);
    });

    it('a sign-up that reads a prepared row mid-clearing waits for its lock, then starts over (auth/queries.ts lockUserStatus in signup)', async () => {
      const khalid = await prepared();
      // The clearing holds the row and has removed the links, but has not yet cleared the row.
      const held = await heldOpen(t.deps.db, async (tx) => {
        await lockUserStatus(tx, tn.tenantId, khalid.id);
        await deleteInvitationOf(tx, tn.tenantId, khalid.id);
      });
      const racing = signup(t.deps, { email: khalid.email, name: 'Khalid New', locale: 'en' });
      const where = await blockedOrSettled(
        t.deps.db,
        1,
        racing.catch(() => null),
      );
      // The clearing's last step, in the same transaction, is what the sign-up must wait for.
      held.release();
      await held.done;
      const outcome = await racing.then(
        () => null,
        (e: unknown) => e,
      );

      expect(where).toBe('blocked');
      // This hold never clears the row, so the account is still prepared: the sign-up completed it.
      expect(outcome).toBeNull();
      expect(await userRow(khalid.id)).toMatchObject({
        status: 'pending_verification',
        name: 'Khalid New',
      });
    });

    it('a sign-up that read a prepared row waits for the clearing holding it (auth lockUserStatus in signup)', async () => {
      const khalid = await prepared();
      // The clearing holds the row and has removed the invitation, but has not cleared the row.
      const held = await heldOpen(t.deps.db, async (tx) => {
        await lockUserStatus(tx, tn.tenantId, khalid.id);
        await deleteInvitationOf(tx, tn.tenantId, khalid.id);
      });
      const racing = signup(t.deps, { email: khalid.email, name: 'Khalid New', locale: 'en' });
      const where = await blockedOrSettled(
        t.deps.db,
        1,
        racing.catch(() => null),
      );
      held.release();
      await held.done;
      await racing;

      expect(where).toBe('blocked');
      // This hold never clears the row, so the account is still prepared: the sign-up completed it.
      expect(await userRow(khalid.id)).toMatchObject({
        status: 'pending_verification',
        name: 'Khalid New',
      });
    });

    it('a sign-up on a pending address spends no resend slot on a row cleared while it waited (signup.ts lockUserStatus before insertResend)', async () => {
      const noura = await pending();
      // The clearing holds the row, and clears it only after the sign-up has read the pending
      // account and queued behind the lock (changing the email earlier would stop the sign-up at
      // its insert, before it reads the account).
      let locked!: () => void;
      let go!: () => void;
      const lockedSignal = new Promise<void>((resolve) => (locked = resolve));
      const gate = new Promise<void>((resolve) => (go = resolve));
      const clearing = t.deps.db.transaction().execute(async (tx) => {
        await lockUserStatus(tx, tn.tenantId, noura.id);
        locked();
        await gate;
        await deleteEmailVerificationOf(tx, tn.tenantId, noura.id);
        await clearUserRow(tx, tn.tenantId, noura.id, t.deps.now());
      });
      await Promise.race([lockedSignal, clearing]);
      const racing = signup(t.deps, { email: noura.email, name: 'Noura New', locale: 'en' });
      let where: 'blocked' | 'settled';
      try {
        where = await blockedOrSettled(
          t.deps.db,
          1,
          racing.catch(() => null),
        );
      } finally {
        go();
      }
      await clearing;
      await racing;

      expect(where).toBe('blocked');
      // The address was freed, so the retry made a new account; the slot of the first try is not spent.
      expect(
        await t.deps.db
          .selectFrom('verification_resends')
          .select('id')
          .where('email', '=', noura.email)
          .execute(),
      ).toEqual([]);
      expect(
        await t.deps.db
          .selectFrom('users')
          .select('status')
          .where('email', '=', noura.email)
          .executeTakeFirstOrThrow(),
      ).toEqual({ status: 'pending_verification' });
    });

    /**
     * Fails with Postgres's "could not obtain lock" when the row is held by someone, without
     * waiting: proves a call queued on the user row has touched none of its links yet.
     */
    const probeFree = (
      table: 'invitations' | 'email_verifications' | 'password_resets',
      userId: string,
    ) =>
      t.deps.db
        .transaction()
        .execute((tx) =>
          sql`select 1 from ${sql.table(table)} where user_id = ${userId} for update nowait`.execute(
            tx,
          ),
        );

    it('acceptInvite queues on the user row before it touches its invitation, so a deactivation never meets it in a circle (accept-invite.ts lockUserStatus)', async () => {
      const lina = await invited();
      const token = await linkTokenOf(lina.id, '/accept-invite');
      const held = await heldOpen(t.deps.db, (tx) => lockUserStatus(tx, tn.tenantId, lina.id));
      const racing = acceptInvite(t.deps, {
        token,
        name: 'Lina',
        password: TEST_PASSWORD,
        locale: 'en',
      });
      const where = await blockedOrSettled(
        t.deps.db,
        1,
        racing.catch(() => null),
      );

      await probeFree('invitations', lina.id);
      held.release();
      await held.done;
      await racing;

      expect(where).toBe('blocked');
      expect((await userRow(lina.id)).status).toBe('active');
    });

    it('verifyEmail queues on the user row before it touches its verification (verify-email.ts lockUserStatus)', async () => {
      const noura = await pending();
      const token = await linkTokenOf(noura.id, '/verify-email');
      const held = await heldOpen(t.deps.db, (tx) => lockUserStatus(tx, tn.tenantId, noura.id));
      const racing = verifyEmail(t.deps, { token, password: TEST_PASSWORD });
      const where = await blockedOrSettled(
        t.deps.db,
        1,
        racing.catch(() => null),
      );

      await probeFree('email_verifications', noura.id);
      held.release();
      await held.done;
      await racing;

      expect(where).toBe('blocked');
      expect((await userRow(noura.id)).status).toBe('active');
    });

    it('confirmPasswordReset queues on the user row before it touches its reset link (confirm-password-reset.ts lockUserStatus)', async () => {
      const dana = await addUser(t.deps, tn, `Dana${randomUUID().slice(0, 6)}`, 'requester');
      await requestPasswordReset(t.deps, { email: dana.email });
      const token = await linkTokenOf(dana.id, '/reset-password');
      const held = await heldOpen(t.deps.db, (tx) => lockUserStatus(tx, tn.tenantId, dana.id));
      const racing = confirmPasswordReset(t.deps, { token, password: 'another-long-password-9' });
      const where = await blockedOrSettled(
        t.deps.db,
        1,
        racing.catch(() => null),
      );

      await probeFree('password_resets', dana.id);
      held.release();
      await held.done;
      await racing;

      expect(where).toBe('blocked');
      expect((await userRow(dana.id)).password_hash).not.toBeNull();
    });

    it('sign-up on a prepared row queues on the user row before it touches its invitation (signup.ts lockUserStatus)', async () => {
      const khalid = await prepared();
      const held = await heldOpen(t.deps.db, (tx) => lockUserStatus(tx, tn.tenantId, khalid.id));
      const racing = signup(t.deps, { email: khalid.email, name: 'Khalid New', locale: 'en' });
      const where = await blockedOrSettled(
        t.deps.db,
        1,
        racing.catch(() => null),
      );

      await probeFree('invitations', khalid.id);
      held.release();
      await held.done;
      await racing;

      expect(where).toBe('blocked');
      expect(await userRow(khalid.id)).toMatchObject({
        status: 'pending_verification',
        name: 'Khalid New',
      });
    });

    it('a clearing never waits on the old rows of its email a prune holds, so the prune then locking the user row is no circle (auth/queries.ts deleteResendsOfEmail, deleteLoginFailuresOfEmail SKIP LOCKED)', async () => {
      const noura = await pending();
      const now = t.deps.now().getTime();
      const hourAgo = new Date(now - 60 * 60_000);
      const old = new Date(hourAgo.getTime() - 1);
      await insertResend(t.deps.db, noura.email, old);
      await insertResend(t.deps.db, noura.email, t.deps.now());
      await insertLoginFailure(t.deps.db, noura.email, '10.0.0.8', old);
      await insertLoginFailure(t.deps.db, noura.email, '10.0.0.8', t.deps.now());

      // What a resend call does: prune old rows (holding the ones for this email), then lock the user.
      let pruned!: () => void;
      let go!: () => void;
      const prunedSignal = new Promise<void>((resolve) => (pruned = resolve));
      const gate = new Promise<void>((resolve) => (go = resolve));
      const prune = t.deps.db.transaction().execute(async (tx) => {
        await recentResendsOf(tx, `other-${randomUUID()}@${tn.domain}`, hourAgo);
        await recentLoginFailures(tx, `other-${randomUUID()}@${tn.domain}`, '10.0.0.7', hourAgo);
        pruned();
        await gate;
        await lockUserStatus(tx, tn.tenantId, noura.id);
      });
      await Promise.race([prunedSignal, prune]);

      const clearing = deactivateUser(t.deps, itAdminOf(tn), noura.id);
      let where: 'blocked' | 'settled';
      try {
        where = await blockedOrSettled(
          t.deps.db,
          1,
          clearing.catch(() => null),
        );
      } finally {
        go();
      }
      const results = await Promise.allSettled([prune, clearing]);

      expect(where).toBe('settled');
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
      expect(
        await t.deps.db
          .selectFrom('verification_resends')
          .select('id')
          .where('email', '=', noura.email)
          .execute(),
      ).toEqual([]);
      expect(
        await t.deps.db
          .selectFrom('login_failures')
          .select('id')
          .where('email', '=', noura.email)
          .execute(),
      ).toEqual([]);
    });
  });
});

describe("a leaver's open work racing a GC handover (hand-over-open-work.ts lockLiveGcGrant)", () => {
  // The real handover, held mid-way: an earlier outgoing GC's grant row is locked by a held
  // transaction, so `appointGc` already holds the old GC's grant `FOR UPDATE` and waits for that
  // row. The leaver's move must wait for the grant and land on Khalid, not on Huda, who is
  // read-only once her grant is gone.
  async function heldHandoverWithLeaverWork() {
    const own = await makeTenantWithoutSection(t.deps);
    const leaver = own.handlerOne;
    const khalid = await addUser(t.deps, own, 'Khalid', 'requester');
    const zed = await addUser(t.deps, own, 'Zed', 'requester');
    expect(own.gc.id < zed.id).toBe(true);
    await t.deps.db
      .insertInto('role_grants')
      .values({
        tenant_id: own.tenantId,
        user_id: zed.id,
        role: 'outgoing_gc',
        granted_at: DEMO_INSTANT,
        ends_at: new Date('2026-12-08T07:00:00Z'),
      })
      .execute();
    const { id } = await submitRequest(t.deps, own, 'LeaverWork');
    await acceptRequest(t.deps, gcOf(own), id, { handlerId: leaver.id });
    const holder = await heldOpen(t.deps.db, (tx) =>
      sql`select 1 from role_grants where user_id = ${zed.id} and role = 'outgoing_gc' for update`.execute(
        tx,
      ),
    );
    const handover = appointGc(t.deps, adminOf(own), khalid.id);
    await waitForLockWaiters(t.deps.db, 1);
    return { own, leaver, khalid, id, holder, handover };
  }

  const handlerOf = async (id: string) =>
    (
      await t.deps.db
        .selectFrom('requests')
        .select('handler_id')
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    ).handler_id;

  it('deactivateUser moves the work to the new GC, not the outgoing one, when it waited for the handover', async () => {
    const { own, leaver, khalid, id, holder, handover } = await heldHandoverWithLeaverWork();
    const deactivating = deactivateUser(t.deps, itAdminOf(own), leaver.id);
    expect(await blockedOrSettled(t.deps.db, 2, deactivating)).toBe('blocked');
    holder.release();
    await holder.done;
    await handover;
    await deactivating;

    expect(await handlerOf(id)).toBe(khalid.id);
  });

  it('removeRole of the handler role moves the work to the new GC, not the outgoing one, when it waited for the handover', async () => {
    const { own, leaver, khalid, id, holder, handover } = await heldHandoverWithLeaverWork();
    const removing = removeRole(t.deps, adminOf(own), leaver.id, 'handler');
    expect(await blockedOrSettled(t.deps.db, 2, removing)).toBe('blocked');
    holder.release();
    await holder.done;
    await handover;
    await removing;

    expect(await handlerOf(id)).toBe(khalid.id);
  });
});
