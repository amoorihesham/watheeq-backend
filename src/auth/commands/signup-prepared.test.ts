import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../../test/support/contract-response.ts';
import { useTestDeps } from '../../../test/support/deps.ts';
import { waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import { makeTenant, TEST_PASSWORD } from '../../../test/support/tenant.ts';
import { buildApp } from '../../app.ts';
import { permissionsOf } from '../../core/permissions.ts';
import { createRequest } from '../../requests/commands/create-request.ts';
import { listRequests } from '../../requests/list-requests.ts';
import { completeInvitedUser, lockUserStatus, takeInvitation } from '../queries.ts';
import { hashToken } from '../verification-token.ts';
import { acceptInvite } from './accept-invite.ts';
import { createInvitedAccount } from './create-invited-account.ts';
import { login } from './login.ts';
import { signup } from './signup.ts';
import { verifyEmail } from './verify-email.ts';

const t = useTestDeps();
let app: ReturnType<typeof buildApp>;
let tenant: Awaited<ReturnType<typeof makeTenant>>;

beforeAll(async () => {
  app = buildApp(t.deps);
  tenant = await makeTenant(t.deps, { domain: `signup-prepared-${randomUUID()}.sa` });
});
afterAll(() => app.close());

const post = (url: string, payload: object) =>
  app.inject({
    method: 'POST',
    url: `/api${url}`,
    payload,
    headers: { origin: t.deps.config.APP_BASE_URL },
  });

const tokenOf = (linkPath: string | null) =>
  new URL(linkPath ?? '', 'http://x').searchParams.get('token') ?? '';

/** The GC logs a request for a new address; returns the prepared account and its invite token. */
async function logged() {
  const email = `invitee-${randomUUID()}@${tenant.domain}`;
  const { id: requestId } = await createRequest(
    t.deps,
    {
      tenantId: tenant.tenantId,
      userId: tenant.gc.id,
      roles: ['gc'],
      permissions: permissionsOf(['gc']),
    },
    {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: 'Overtime policy for Ramadan',
      description: 'HR asks whether the new overtime policy complies with the labour law.',
      attachmentIds: [],
      onBehalfOf: { email, name: 'Khalid Al-Harbi', channel: 'call' },
      acceptNow: null,
    },
  );
  const user = await t.deps.db
    .selectFrom('users')
    .select('id')
    .where('email', '=', email)
    .executeTakeFirstOrThrow();
  const invite = await t.deps.db
    .selectFrom('outbox_emails')
    .select('link_path')
    .where('user_id', '=', user.id)
    .where('link_path', 'like', '/accept-invite%')
    .executeTakeFirstOrThrow();
  return { userId: user.id, email, requestId, inviteToken: tokenOf(invite.link_path) };
}

const outboxFor = (userId: string) =>
  t.deps.db
    .selectFrom('outbox_emails')
    .select(['tenant_id', 'template', 'link_path'])
    .where('user_id', '=', userId)
    .orderBy('created_at')
    .execute();
const userRow = (userId: string) =>
  t.deps.db
    .selectFrom('users')
    .select(['status', 'name', 'locale', 'password_hash'])
    .where('id', '=', userId)
    .executeTakeFirstOrThrow();
const invitesOf = (userId: string) =>
  t.deps.db.selectFrom('invitations').select('user_id').where('user_id', '=', userId).execute();
const verificationsOf = (userId: string) =>
  t.deps.db
    .selectFrom('email_verifications')
    .select('token_hash')
    .where('user_id', '=', userId)
    .execute();

const body = { name: 'Sara Al-Qahtani', locale: 'en' } as const;

describe('signup on a prepared address', () => {
  it('completes the account: pending, verify email, no invite, then verified the requests are in mine', async () => {
    const { userId, email, requestId } = await logged();

    await signup(t.deps, { email, ...body });

    expect(await userRow(userId)).toMatchObject({
      status: 'pending_verification',
      name: 'Sara Al-Qahtani',
      locale: 'en',
      password_hash: null,
    });
    expect(await invitesOf(userId)).toEqual([]);
    const verifyMails = (await outboxFor(userId)).filter((row) => row.template === 'verify_email');
    expect(verifyMails).toHaveLength(1);
    const token = tokenOf(verifyMails[0]?.link_path ?? null);
    expect(await verificationsOf(userId)).toEqual([{ token_hash: hashToken(token) }]);

    await verifyEmail(t.deps, { token, password: TEST_PASSWORD });

    expect((await userRow(userId)).status).toBe('active');
    const { userId: who } = await login(t.deps, {
      email,
      password: TEST_PASSWORD,
      ip: '10.0.0.1',
    });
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

  it('makes the old invite link 400 token_invalid', async () => {
    const { userId, email, inviteToken } = await logged();

    await signup(t.deps, { email, ...body });

    const res = await post('/auth/accept-invite', {
      token: inviteToken,
      name: 'Khalid',
      password: TEST_PASSWORD,
      locale: 'en',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'token_invalid' });
    expect((await userRow(userId)).status).toBe('pending_verification');
  });

  it('answers the same 202 as a normal sign-up and queues the same email', async () => {
    const { userId, email } = await logged();
    const fresh = `fresh-${randomUUID()}@${tenant.domain}`;

    const preparedRes = await post('/auth/signup', { email, ...body });
    const freshRes = await post('/auth/signup', { email: fresh, ...body });

    expect(preparedRes.statusCode).toBe(202);
    expect(preparedRes.statusCode).toBe(freshRes.statusCode);
    expect(preparedRes.body).toBe(freshRes.body);
    expect(preparedRes.headers['content-type']).toBe(freshRes.headers['content-type']);
    assertMatchesContract('signup', preparedRes);
    const freshUser = await t.deps.db
      .selectFrom('users')
      .select('id')
      .where('email', '=', fresh)
      .executeTakeFirstOrThrow();
    const shape = (rows: Awaited<ReturnType<typeof outboxFor>>) =>
      rows
        .filter((row) => row.template === 'verify_email')
        .map((row) => ({
          ...row,
          link_path: (row.link_path ?? '').replace(/token=[\w-]+$/, 'token=T'),
        }));
    expect(shape(await outboxFor(userId))).toEqual(shape(await outboxFor(freshUser.id)));
    expect(shape(await outboxFor(userId))).toHaveLength(1);
  });

  it('after an accept-invite committed first, treats the address as an existing account', async () => {
    const { userId, email, inviteToken } = await logged();
    let completeAccept!: () => Promise<void>;
    let acceptHoldsInvitation!: () => void;
    const holding = new Promise<void>((resolve) => (acceptHoldsInvitation = resolve));
    // The accept holds the user row and has taken the invitation, as `acceptInvite` does (user
    // row first, then the link), but has not yet completed the user. The sign-up reads the account
    // as `prepared` and queues behind the user row's lock; only then does the accept complete the
    // user and commit, so the sign-up judges the status again and finds it no longer `prepared`.
    const accept = t.deps.db.transaction().execute(async (tx) => {
      await lockUserStatus(tx, tenant.tenantId, userId);
      const invitation = await takeInvitation(tx, hashToken(inviteToken), t.deps.now());
      if (!invitation) throw new Error('no invitation');
      await new Promise<void>((release) => {
        completeAccept = async () => {
          const done = await completeInvitedUser(tx, invitation.tenantId, invitation.userId, {
            name: 'Khalid Hassan',
            locale: 'ar',
            passwordHash: 'a-hash',
          });
          if (!done) throw new Error('not completed');
          release();
        };
        acceptHoldsInvitation();
      });
    });
    await holding;

    const racing = signup(t.deps, { email, ...body });
    await waitForLockWaiters(t.deps.db, 1);
    await completeAccept();
    await accept;
    await racing;

    // One path completed it: the accept's. The sign-up changed nothing and made no verification.
    expect(await userRow(userId)).toMatchObject({
      status: 'active',
      name: 'Khalid Hassan',
      locale: 'ar',
      password_hash: 'a-hash',
    });
    expect(await verificationsOf(userId)).toEqual([]);
    expect((await outboxFor(userId)).map((row) => row.template)).not.toContain('verify_email');
  });

  it('refuses an accept-invite that raced a sign-up and lost, whichever starts first', async () => {
    const { userId, email, inviteToken } = await logged();

    const results = await Promise.allSettled([
      signup(t.deps, { email, ...body }),
      acceptInvite(t.deps, {
        token: inviteToken,
        name: 'Khalid Hassan',
        password: TEST_PASSWORD,
        locale: 'ar',
      }),
    ]);

    const user = await userRow(userId);
    expect(await invitesOf(userId)).toEqual([]);
    expect(results[0].status).toBe('fulfilled');
    if (user.status === 'active') {
      // The accept won: no verification exists, and the sign-up only mailed "you have an account".
      expect(results[1].status).toBe('fulfilled');
      expect(await verificationsOf(userId)).toEqual([]);
    } else {
      expect(user.status).toBe('pending_verification');
      expect(results[1]).toMatchObject({
        status: 'rejected',
        reason: { kind: 'bad_request', code: 'token_invalid' },
      });
      expect(await verificationsOf(userId)).toHaveLength(1);
    }
  });
});

/** An administrator invites a handler (FR-2.2); returns the invited account and its invite token. */
async function invited() {
  const email = `invited-${randomUUID()}@${tenant.domain}`;
  const made = await t.deps.db.transaction().execute((tx) =>
    createInvitedAccount(
      { db: tx, now: t.deps.now },
      {
        tenantId: tenant.tenantId,
        email,
        name: 'Layla',
        outsideDomains: false,
        roles: ['handler'],
        grantedBy: tenant.tenantAdmin.id,
      },
    ),
  );
  if (!made) throw new Error('not created');
  return { userId: made.userId, email, inviteToken: made.token };
}

describe('signup on an invited address', () => {
  it('completes the account like a prepared one: one verify email, no invitation, roles kept, the old link dead', async () => {
    const { userId, email, inviteToken } = await invited();

    await signup(t.deps, { email, ...body });

    expect(await userRow(userId)).toMatchObject({
      status: 'pending_verification',
      name: 'Sara Al-Qahtani',
      locale: 'en',
      password_hash: null,
    });
    expect(await invitesOf(userId)).toEqual([]);
    const mails = await outboxFor(userId);
    expect(mails.map((row) => row.template)).toEqual(['verify_email']);
    const token = tokenOf(mails[0]?.link_path ?? null);
    expect(await verificationsOf(userId)).toEqual([{ token_hash: hashToken(token) }]);

    const res = await post('/auth/accept-invite', {
      token: inviteToken,
      name: 'Layla',
      password: TEST_PASSWORD,
      locale: 'en',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'token_invalid' });

    await verifyEmail(t.deps, { token, password: TEST_PASSWORD });
    expect((await userRow(userId)).status).toBe('active');
    const roles = await t.deps.db
      .selectFrom('role_grants')
      .select('role')
      .where('user_id', '=', userId)
      .execute();
    expect(roles).toEqual([{ role: 'handler' }]);
  });
});
