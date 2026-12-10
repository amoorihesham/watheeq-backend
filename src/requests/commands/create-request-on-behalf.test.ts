import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { heldOpen, waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import {
  addRequester,
  addUser,
  makeTenant,
  makeTenantWithoutGc,
} from '../../../test/support/tenant.ts';
import { hashToken } from '../../auth/verification-token.ts';
import type { Actor } from '../../core/actor.ts';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import type { UserStatus } from '../../platform/db/schema.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { appointGc } from '../../users/commands/appoint-gc.ts';
import { insertLookup } from '../queries.ts';
import { getRequestDetail } from '../request-detail.ts';
import { type CreateRequestInput, createRequest } from './create-request.ts';
import { lookupRequester } from './lookup-requester.ts';
import { LOOKUP_LIMIT } from './take-lookup-slot.ts';

const t = useTestDeps();

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
let acme: Tenant;
let globex: Tenant;

const actorOf = (tenantId: string, userId: string, roles: Role[]): Actor => ({
  tenantId,
  userId,
  roles,
  permissions: permissionsOf(roles),
});

/** A handler with no lookups counted yet, so a test owns its whole hourly budget. */
async function freshHandler(): Promise<Actor> {
  const row = await addUser(t.deps, acme, `Handler${randomUUID().slice(0, 8)}`, 'handler');
  return actorOf(acme.tenantId, row.id, ['handler']);
}

const logging = (
  email: string,
  overrides: Partial<CreateRequestInput> = {},
): CreateRequestInput => ({
  serviceType: 'legal_opinion',
  priority: 'normal',
  urgentReason: null,
  subject: 'Overtime policy for Ramadan',
  description: 'HR asks whether the new overtime policy complies with the labour law.',
  attachmentIds: [],
  onBehalfOf: { email, name: 'Khalid Al-Harbi', channel: 'whatsapp' },
  acceptNow: null,
  ...overrides,
});

/** An account of Acme in any status, holding the given roles, as the lookup would find it. */
async function addAccount(status: UserStatus, roles: Role[] = ['requester']) {
  const email = `${status}-${randomUUID()}@${acme.domain}`;
  const { id } = await t.deps.db
    .insertInto('users')
    .values({
      tenant_id: acme.tenantId,
      email,
      name: `Name of ${status}`,
      status,
      created_at: DEMO_INSTANT,
      ...(status === 'deactivated' ? { deactivated_at: DEMO_INSTANT } : {}),
      ...(status === 'active' ? { password_hash: 'not-a-real-hash' } : {}),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  for (const role of roles) {
    await t.deps.db
      .insertInto('role_grants')
      .values({ tenant_id: acme.tenantId, user_id: id, role, granted_at: DEMO_INSTANT })
      .execute();
  }
  return { id, email };
}

/** Every row a logging can write for the tenant, so a refusal can be shown to leave none. */
async function rowsOf(tenantId: string) {
  const count = async (
    table:
      | 'requests'
      | 'request_counters'
      | 'audit_events'
      | 'users'
      | 'invitations'
      | 'outbox_emails',
  ) => {
    const row = await t.deps.db
      .selectFrom(table)
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('tenant_id', '=', tenantId)
      .executeTakeFirstOrThrow();
    return Number(row.n);
  };
  return {
    requests: await count('requests'),
    counters: await count('request_counters'),
    auditEvents: await count('audit_events'),
    users: await count('users'),
    invitations: await count('invitations'),
    emails: await count('outbox_emails'),
  };
}

async function expectRefusedWithNoRows(actor: Actor, body: CreateRequestInput) {
  const before = await rowsOf(actor.tenantId);
  const refusal = await createRequest(t.deps, actor, body).then(
    () => expect.unreachable('the logging was accepted'),
    (error: unknown) => error,
  );
  expect(refusal).toBeInstanceOf(Refusal);
  expect(await rowsOf(actor.tenantId)).toEqual(before);
  return refusal as Refusal;
}

const requestRow = (id: string) =>
  t.deps.db
    .selectFrom('requests')
    .selectAll()
    .where('tenant_id', '=', acme.tenantId)
    .where('id', '=', id)
    .executeTakeFirstOrThrow();

const lookupCount = async (userId: string) =>
  (
    await t.deps.db
      .selectFrom('requester_lookups')
      .select('id')
      .where('user_id', '=', userId)
      .execute()
  ).length;

beforeAll(async () => {
  acme = await makeTenant(t.deps, { domain: `behalf-acme-${randomUUID()}.sa` });
  globex = await makeTenant(t.deps, { domain: `behalf-globex-${randomUUID()}.sa` });
});

describe('createRequest on behalf: one rule with the lookup', () => {
  // Each address is judged by the lookup and by the create. The expectation is written by hand
  // here, and the test also derives the create's answer from the lookup's, so neither can drift.
  const cases: {
    name: string;
    address: () => Promise<string>;
    expected: 201 | 'domain_not_registered' | 'requester_not_eligible';
  }[] = [
    {
      name: 'an active account of this tenant',
      address: async () => (await addAccount('active')).email,
      expected: 201,
    },
    {
      name: 'a pending_verification account',
      address: async () => (await addAccount('pending_verification')).email,
      expected: 201,
    },
    {
      name: 'an invited account',
      address: async () => (await addAccount('invited')).email,
      expected: 201,
    },
    {
      name: 'a prepared account',
      address: async () => (await addAccount('prepared')).email,
      expected: 201,
    },
    {
      name: 'a deactivated account',
      address: async () => (await addAccount('deactivated')).email,
      expected: 'requester_not_eligible',
    },
    {
      name: 'an IT-Admin and nothing else',
      address: async () => (await addAccount('active', ['it_admin'])).email,
      expected: 'requester_not_eligible',
    },
    {
      name: 'a new address on a registered domain',
      address: async () => `new-${randomUUID()}@${acme.domain}`,
      expected: 201,
    },
    {
      name: 'an unregistered domain',
      address: async () => `someone@unregistered-${randomUUID()}.sa`,
      expected: 'domain_not_registered',
    },
    {
      name: "another tenant's address",
      address: async () =>
        (await addRequester(t.deps, globex, `Theirs${randomUUID().slice(0, 6)}`)).email,
      expected: 'domain_not_registered',
    },
    {
      name: "a new address on another tenant's domain",
      address: async () => `new-${randomUUID()}@${globex.domain}`,
      expected: 'domain_not_registered',
    },
  ];

  it.each(cases)('$name', async ({ address, expected }) => {
    const handler = await freshHandler();
    const email = await address();

    const lookup = await lookupRequester(t.deps, handler, { email });
    const before = await rowsOf(acme.tenantId);
    const outcome = await createRequest(t.deps, handler, logging(email)).then(
      (created) => ({ created }),
      (refusal: unknown) => ({ refusal }),
    );

    if (expected === 201) {
      expect(lookup.canBeLogged).toBe(true);
      expect(outcome).toHaveProperty('created.id');
      return;
    }
    expect(lookup.canBeLogged).toBe(false);
    expect(outcome).toHaveProperty('refusal');
    const refusal = (outcome as { refusal: Refusal }).refusal;
    expect(refusal).toMatchObject({
      kind: 'invalid',
      code: 'validation_failed',
      errors: [{ field: 'onBehalfOf.email', code: expected }],
    });
    // The code is the lookup's answer in words: no account means the domain answer.
    expect(expected).toBe(
      lookup.account === null ? 'domain_not_registered' : 'requester_not_eligible',
    );
    expect(await rowsOf(acme.tenantId)).toEqual(before);
  });

  it('refuses every unlogged-for address without a trace in the tenant or in the other tenant', async () => {
    const handler = await freshHandler();
    const theirs = await addRequester(t.deps, globex, `Trace${randomUUID().slice(0, 6)}`);
    const beforeOther = await rowsOf(globex.tenantId);

    await expectRefusedWithNoRows(handler, logging(theirs.email));

    expect(await rowsOf(globex.tenantId)).toEqual(beforeOther);
  });

  it('refuses a new address with no name, or a name of only spaces, with `required` on the name', async () => {
    const handler = await freshHandler();
    for (const name of [null, '   ']) {
      const email = `noname-${randomUUID()}@${acme.domain}`;
      const refusal = await expectRefusedWithNoRows(
        handler,
        logging(email, { onBehalfOf: { email, name, channel: 'call' } }),
      );
      expect(refusal.errors).toEqual([{ field: 'onBehalfOf.name', code: 'required' }]);
    }
  });

  it('lists a field rule and the address rule together', async () => {
    const handler = await freshHandler();
    const refusal = await expectRefusedWithNoRows(
      handler,
      logging(`x@unregistered-${randomUUID()}.sa`, { subject: ' ' }),
    );
    expect(refusal.errors).toEqual([
      { field: 'subject', code: 'required' },
      { field: 'onBehalfOf.email', code: 'domain_not_registered' },
    ]);
  });
});

describe('createRequest on behalf: who may log', () => {
  it('refuses a requester with 403 before counting anything', async () => {
    const row = await addRequester(t.deps, acme, `Plain${randomUUID().slice(0, 6)}`);
    const requester = actorOf(acme.tenantId, row.id, ['requester']);

    const refusal = await expectRefusedWithNoRows(requester, logging(acme.gc.email));

    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
    expect(await lookupCount(row.id)).toBe(0);
  });

  it('refuses a handler logging an investigation with 403, and lets the GC', async () => {
    const handler = await freshHandler();
    const gc = actorOf(acme.tenantId, acme.gc.id, ['gc']);
    const email = (await addAccount('active')).email;

    const refusal = await expectRefusedWithNoRows(
      handler,
      logging(email, { serviceType: 'investigation' }),
    );
    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
    expect(await lookupCount(handler.userId)).toBe(0);

    await expect(
      createRequest(t.deps, gc, logging(email, { serviceType: 'investigation' })),
    ).resolves.toEqual({ id: expect.any(String), reference: expect.any(String) });
  });
});

describe('createRequest on behalf: what a logging writes', () => {
  it('for an active account stores the request, its audit event, and an email linking to the request, with no invite', async () => {
    const handler = await freshHandler();
    const khalid = await addAccount('active');

    const { id, reference } = await createRequest(t.deps, handler, logging(khalid.email));

    expect(await requestRow(id)).toMatchObject({
      requester_id: khalid.id,
      logged_by: handler.userId,
      channel: 'whatsapp',
      requester_was_active: true,
      handler_id: null,
      state: 'waiting_triage',
      submitted_at: DEMO_INSTANT,
    });
    const events = await t.deps.db
      .selectFrom('audit_events')
      .select(['actor_id', 'action', 'data'])
      .where('tenant_id', '=', acme.tenantId)
      .where('target_id', '=', id)
      .execute();
    expect(events).toEqual([
      {
        actor_id: handler.userId,
        action: 'request.logged',
        data: {
          serviceType: 'legal_opinion',
          priority: 'normal',
          attachmentIds: [],
          channel: 'whatsapp',
          requesterId: khalid.id,
          requesterWasActive: true,
        },
      },
    ]);
    const emails = await t.deps.db
      .selectFrom('outbox_emails')
      .select(['user_id', 'template', 'link_path', 'request_id'])
      .where('tenant_id', '=', acme.tenantId)
      .where('request_id', '=', id)
      .execute();
    expect(emails).toEqual([
      {
        user_id: khalid.id,
        template: 'request_logged',
        link_path: `/requests/${id}`,
        request_id: id,
      },
    ]);
    const invites = await t.deps.db
      .selectFrom('invitations')
      .select('user_id')
      .where('user_id', '=', khalid.id)
      .execute();
    expect(invites).toEqual([]);
    expect(reference).toMatch(/^2026-\d{4}$/);
  });

  it('for a new address makes a prepared requester, keeps the typed name, and emails an invite link whose token is stored hashed', async () => {
    const handler = await freshHandler();
    const email = `Fresh-${randomUUID()}@${acme.domain.toUpperCase()}`;

    const { id } = await createRequest(t.deps, handler, logging(email));

    const user = await t.deps.db
      .selectFrom('users')
      .select(['id', 'status', 'name', 'password_hash', 'locale'])
      .where('email', '=', email.toLowerCase())
      .executeTakeFirstOrThrow();
    expect(user).toMatchObject({
      status: 'prepared',
      name: 'Khalid Al-Harbi',
      password_hash: null,
    });
    const roles = await t.deps.db
      .selectFrom('role_grants')
      .select('role')
      .where('user_id', '=', user.id)
      .execute();
    expect(roles).toEqual([{ role: 'requester' }]);
    expect(await requestRow(id)).toMatchObject({
      requester_id: user.id,
      logged_by: handler.userId,
      requester_was_active: false,
    });
    const email1 = await t.deps.db
      .selectFrom('outbox_emails')
      .select(['user_id', 'link_path'])
      .where('request_id', '=', id)
      .executeTakeFirstOrThrow();
    expect(email1.user_id).toBe(user.id);
    const token = email1.link_path?.match(/^\/accept-invite\?token=([\w-]{43})$/)?.[1];
    expect(token).toBeDefined();
    const invite = await t.deps.db
      .selectFrom('invitations')
      .select(['token_hash', 'expires_at', 'created_at'])
      .where('user_id', '=', user.id)
      .executeTakeFirstOrThrow();
    expect(invite.token_hash.equals(hashToken(token ?? ''))).toBe(true);
    expect(invite.expires_at).toEqual(new Date(DEMO_INSTANT.getTime() + 7 * 24 * 3600 * 1000));
    const event = await t.deps.db
      .selectFrom('audit_events')
      .select('data')
      .where('target_id', '=', id)
      .executeTakeFirstOrThrow();
    expect(event.data).toMatchObject({ requesterId: user.id, requesterWasActive: false });
  });

  it('never changes the name of an existing account and ignores the typed one', async () => {
    const handler = await freshHandler();
    const khalid = await addAccount('active');

    await createRequest(
      t.deps,
      handler,
      logging(khalid.email, {
        onBehalfOf: { email: khalid.email, name: 'Somebody Else', channel: 'email' },
      }),
    );

    const user = await t.deps.db
      .selectFrom('users')
      .select('name')
      .where('id', '=', khalid.id)
      .executeTakeFirstOrThrow();
    expect(user.name).toBe('Name of active');
  });

  it.each([
    ['active', true, 'request'],
    ['pending_verification', false, 'request'],
    ['invited', false, 'request'],
    ['prepared', false, 'invite'],
  ] as const)(
    'records requesterWasActive for a %s account as %s, and links to a %s',
    async (status, wasActive, link) => {
      const handler = await freshHandler();
      const account = await addAccount(status);

      const { id } = await createRequest(t.deps, handler, logging(account.email));

      expect((await requestRow(id)).requester_was_active).toBe(wasActive);
      const event = await t.deps.db
        .selectFrom('audit_events')
        .select('data')
        .where('target_id', '=', id)
        .executeTakeFirstOrThrow();
      expect(event.data).toMatchObject({ requesterWasActive: wasActive });
      const mail = await t.deps.db
        .selectFrom('outbox_emails')
        .select('link_path')
        .where('request_id', '=', id)
        .executeTakeFirstOrThrow();
      expect(
        mail.link_path?.startsWith(
          link === 'request' ? `/requests/${id}` : '/accept-invite?token=',
        ),
      ).toBe(true);
    },
  );

  it('is theirs when the caller logs for their own address, with the channel', async () => {
    const handler = await freshHandler();
    const row = await t.deps.db
      .selectFrom('users')
      .select('email')
      .where('id', '=', handler.userId)
      .executeTakeFirstOrThrow();

    const { id } = await createRequest(t.deps, handler, logging(row.email ?? ''));

    expect(await requestRow(id)).toMatchObject({
      requester_id: handler.userId,
      logged_by: handler.userId,
      channel: 'whatsapp',
      requester_was_active: true,
    });
    const event = await t.deps.db
      .selectFrom('audit_events')
      .select(['action', 'data'])
      .where('target_id', '=', id)
      .executeTakeFirstOrThrow();
    expect(event).toMatchObject({ action: 'request.logged', data: { channel: 'whatsapp' } });
  });

  it('lets a newer logging replace the invite, so only the newest email link is live', async () => {
    const handler = await freshHandler();
    const email = `twice-${randomUUID()}@${acme.domain}`;

    const first = await createRequest(t.deps, handler, logging(email));
    const second = await createRequest(t.deps, handler, logging(email));

    const links = await t.deps.db
      .selectFrom('outbox_emails')
      .select(['request_id', 'link_path'])
      .where('request_id', 'in', [first.id, second.id])
      .execute();
    const tokenOf = (requestId: string) =>
      links.find((row) => row.request_id === requestId)?.link_path?.split('token=')[1] ?? '';
    const user = await t.deps.db
      .selectFrom('users')
      .select('id')
      .where('email', '=', email)
      .executeTakeFirstOrThrow();
    const live = await t.deps.db
      .selectFrom('invitations')
      .select('token_hash')
      .where('user_id', '=', user.id)
      .execute();
    expect(live).toHaveLength(1);
    expect(live[0]?.token_hash.equals(hashToken(tokenOf(second.id)))).toBe(true);
    expect(live[0]?.token_hash.equals(hashToken(tokenOf(first.id)))).toBe(false);
  });

  it('leaves the logging handler without access, while the requester and the GC read it (FR-R10)', async () => {
    const handler = await freshHandler();
    const khalid = await addAccount('active');
    const gc = actorOf(acme.tenantId, acme.gc.id, ['gc']);

    const { id } = await createRequest(t.deps, handler, logging(khalid.email));

    await expect(getRequestDetail(t.deps, handler, id)).rejects.toMatchObject({
      kind: 'not_found',
    });
    await expect(
      getRequestDetail(t.deps, actorOf(acme.tenantId, khalid.id, ['requester']), id),
    ).resolves.toMatchObject({ id });
    await expect(getRequestDetail(t.deps, gc, id)).resolves.toMatchObject({ id });
  });

  it('rolls everything back, including a prepared account, when an upload is refused', async () => {
    const handler = await freshHandler();
    const email = `rolled-${randomUUID()}@${acme.domain}`;

    const refusal = await expectRefusedWithNoRows(
      handler,
      logging(email, { attachmentIds: [randomUUID()] }),
    );

    expect(refusal.errors).toEqual([{ field: 'attachmentIds.0', code: 'attachment_not_usable' }]);
    const user = await t.deps.db
      .selectFrom('users')
      .select('id')
      .where('email', '=', email)
      .execute();
    expect(user).toEqual([]);
  });
});

describe('createRequest on behalf: two loggings for one new address', () => {
  it('create one prepared account, two requests, and one live invite when they race', async () => {
    const first = await freshHandler();
    const second = await freshHandler();
    const email = `race-${randomUUID()}@${acme.domain}`;

    const results = await Promise.all([
      createRequest(t.deps, first, logging(email)),
      createRequest(t.deps, second, logging(email)),
    ]);

    await expectOneAccountTwoRequestsOneInvite(
      email,
      results.map((r) => r.id),
    );
  });

  it("lets the loser of the insert race link to the winner's account instead of failing", async () => {
    const handler = await freshHandler();
    const email = `loser-${randomUUID()}@${acme.domain}`;
    // The winner: another logging that has inserted the prepared account but not yet committed.
    let winnerId = '';
    const winner = await heldOpen(t.deps.db, async (tx) => {
      const row = await tx
        .insertInto('users')
        .values({
          tenant_id: acme.tenantId,
          email,
          name: 'Winner',
          status: 'prepared',
          created_at: DEMO_INSTANT,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      winnerId = row.id;
      await tx
        .insertInto('role_grants')
        .values({
          tenant_id: acme.tenantId,
          user_id: row.id,
          role: 'requester',
          granted_at: DEMO_INSTANT,
        })
        .execute();
    });
    const loser = createRequest(t.deps, handler, logging(email));
    // The loser has read "no account", tried its own insert, and waits on the unique index.
    await waitForLockWaiters(t.deps.db, 1);
    winner.release();
    await winner.done;

    const { id } = await loser;

    expect((await requestRow(id)).requester_id).toBe(winnerId);
    await expectOneAccountTwoRequestsOneInvite(email, [id]);
  });
});

describe('createRequest on behalf: two loggings for one prepared address, an older one waiting', () => {
  it('leaves the live invite to the email with the latest instant, whichever logging commits first', async () => {
    const [older, newer] = [await freshHandler(), await freshHandler()];
    const email = `overlap-${randomUUID()}@${acme.domain}`;
    const at = (minutes: number) => fixedNow(new Date(DEMO_INSTANT.getTime() + minutes * 60_000));
    const prepared = await createRequest({ ...t.deps, now: at(0) }, older, logging(email));
    const user = await t.deps.db
      .selectFrom('users')
      .select('id')
      .where('email', '=', email)
      .executeTakeFirstOrThrow();
    // Someone holds the invite row, so both loggings wait on it, the newer one first in line.
    const holder = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('invitations')
        .select('user_id')
        .where('user_id', '=', user.id)
        .forUpdate()
        .execute(),
    );
    const newerLogging = createRequest({ ...t.deps, now: at(2) }, newer, logging(email));
    await waitForLockWaiters(t.deps.db, 1);
    const olderLogging = createRequest({ ...t.deps, now: at(1) }, older, logging(email));
    await waitForLockWaiters(t.deps.db, 2);
    holder.release();
    await holder.done;
    const [latest, earlier] = [await newerLogging, await olderLogging];

    const live = await t.deps.db
      .selectFrom('invitations')
      .select('token_hash')
      .where('user_id', '=', user.id)
      .executeTakeFirstOrThrow();
    const emails = await t.deps.db
      .selectFrom('outbox_emails')
      .select(['request_id', 'link_path', 'created_at'])
      .where('request_id', 'in', [prepared.id, latest.id, earlier.id])
      .orderBy('created_at', 'desc')
      .execute();
    expect(emails[0]).toMatchObject({ request_id: latest.id });
    expect(live.token_hash.equals(hashToken(emails[0]?.link_path?.split('token=')[1] ?? ''))).toBe(
      true,
    );
    // The older logging lost the replace, so its email links to the request, not to a dead token.
    expect(emails.find((row) => row.request_id === earlier.id)?.link_path).toBe(
      `/requests/${earlier.id}`,
    );
  });
});

async function expectOneAccountTwoRequestsOneInvite(email: string, requestIds: string[]) {
  const users = await t.deps.db
    .selectFrom('users')
    .select(['id', 'status'])
    .where('email', '=', email)
    .execute();
  expect(users).toHaveLength(1);
  expect(users[0]?.status).toBe('prepared');
  const requests = await t.deps.db
    .selectFrom('requests')
    .select('requester_id')
    .where('id', 'in', requestIds)
    .execute();
  expect(requests).toEqual(requestIds.map(() => ({ requester_id: users[0]?.id })));
  const invites = await t.deps.db
    .selectFrom('invitations')
    .select('token_hash')
    .where('user_id', '=', users[0]?.id ?? '')
    .execute();
  expect(invites).toHaveLength(1);
  // The primary key allows one invite row, so what can go wrong is its token: the live one must
  // be one that an email actually carries.
  const emailed = await tokensEmailedFor(requestIds);
  expect(emailed.some((token) => invites[0]?.token_hash.equals(hashToken(token)))).toBe(true);
}

/** The invite tokens in the links of the emails queued for these requests, in queue order. */
async function tokensEmailedFor(requestIds: string[]) {
  const emails = await t.deps.db
    .selectFrom('outbox_emails')
    .select('link_path')
    .where('request_id', 'in', requestIds)
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  return emails.flatMap((row) => row.link_path?.split('token=')[1] ?? []);
}

describe('createRequest on behalf: the shared hourly budget', () => {
  const sixtyOneth = (caller: Actor) => ({
    caller,
    email: `budget-${randomUUID()}@${acme.domain}`,
  });

  it('counts a create with onBehalfOf with the lookup, so the 61st call across both is 429', async () => {
    const caller = await freshHandler();
    const { email } = sixtyOneth(caller);
    for (let call = 0; call < LOOKUP_LIMIT - 2; call++) {
      await insertLookup(t.deps.db, acme.tenantId, caller.userId, DEMO_INSTANT);
    }
    await lookupRequester(t.deps, caller, { email });
    await createRequest(t.deps, caller, logging(email));
    expect(await lookupCount(caller.userId)).toBe(LOOKUP_LIMIT);

    const create = await expectRefusedWithNoRows(
      caller,
      logging(`next-${randomUUID()}@${acme.domain}`),
    );
    expect(create).toMatchObject({ kind: 'rate_limited', code: 'too_many_attempts' });
    await expect(lookupRequester(t.deps, caller, { email })).rejects.toMatchObject({
      kind: 'rate_limited',
    });
    expect(await lookupCount(caller.userId)).toBe(LOOKUP_LIMIT);
  });

  it('counts a create that is then refused with 422, and a spent budget refuses with the wait', async () => {
    const caller = await freshHandler();
    for (let call = 0; call < LOOKUP_LIMIT - 1; call++) {
      await insertLookup(t.deps.db, acme.tenantId, caller.userId, DEMO_INSTANT);
    }

    const refusal = await expectRefusedWithNoRows(
      caller,
      logging(`x@unregistered-${randomUUID()}.sa`),
    );

    expect(refusal.errors).toEqual([{ field: 'onBehalfOf.email', code: 'domain_not_registered' }]);
    expect(await lookupCount(caller.userId)).toBe(LOOKUP_LIMIT);
    await expect(
      createRequest(t.deps, caller, logging(`y@unregistered-${randomUUID()}.sa`)),
    ).rejects.toMatchObject({
      kind: 'rate_limited',
      retryAfterSeconds: 3600,
    });
  });

  it('does not count a create without onBehalfOf, even from a caller whose budget is spent', async () => {
    const caller = await freshHandler();
    for (let call = 0; call < LOOKUP_LIMIT; call++) {
      await insertLookup(t.deps.db, acme.tenantId, caller.userId, DEMO_INSTANT);
    }

    await expect(createRequest(t.deps, caller, logging('', { onBehalfOf: null }))).resolves.toEqual(
      { id: expect.any(String), reference: expect.any(String) },
    );
    expect(await lookupCount(caller.userId)).toBe(LOOKUP_LIMIT);
  });
});

describe('createRequest on behalf in a tenant with no GC', () => {
  it('answers 409 tenant_not_ready before the lookup slot and every 422, and logs once a GC is appointed', async () => {
    const bare = await makeTenantWithoutGc(t.deps);
    const handlerRow = await addUser(t.deps, bare, 'Noura', 'handler');
    const handler = actorOf(bare.tenantId, handlerRow.id, ['handler']);
    const admin = actorOf(bare.tenantId, bare.tenantAdmin.id, ['tenant_admin']);
    const email = `khalid@${bare.domain}`;
    await addRequester(t.deps, bare, 'Khalid');

    const refusal = await expectRefusedWithNoRows(handler, logging(email));
    expect(refusal.kind).toBe('conflict');
    expect(refusal.code).toBe('tenant_not_ready');
    expect(await lookupCount(handler.userId)).toBe(0);

    // An address of an unregistered domain is a handler-level 422; the 409 still comes first.
    const foreign = await expectRefusedWithNoRows(handler, logging('someone@unregistered.example'));
    expect(foreign.code).toBe('tenant_not_ready');
    expect(await lookupCount(handler.userId)).toBe(0);

    await appointGc(t.deps, admin, bare.handlerOne.id);
    const logged = await createRequest(t.deps, handler, logging(email));
    expect(logged.id).toBeTruthy();
    expect(await lookupCount(handler.userId)).toBe(1);
  });
});
