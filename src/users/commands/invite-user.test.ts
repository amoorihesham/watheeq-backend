import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { addUser, makeTenant, TEST_PASSWORD } from '../../../test/support/tenant.ts';
import { acceptInvite } from '../../auth/commands/accept-invite.ts';
import { login } from '../../auth/commands/login.ts';
import { Refusal } from '../../core/refusal.ts';
import { renderEmail } from '../../notifications/core/email-templates.ts';
import { createRequest } from '../../requests/commands/create-request.ts';
import { inviteUser } from './invite-user.ts';

const t = useTestDeps();
let tenant: Awaited<ReturnType<typeof makeTenant>>;
let itAdmin: Awaited<ReturnType<typeof addUser>>;

beforeAll(async () => {
  tenant = await makeTenant(t.deps);
  itAdmin = await addUser(t.deps, tenant, 'Hind', 'it_admin');
});

const gc = () => testActor(tenant.tenantId, tenant.gc.id, ['gc']);
const tenantAdmin = () => testActor(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']);
const itAdminActor = () => testActor(tenant.tenantId, itAdmin.id, ['it_admin']);

const onDomain = () => `person-${randomUUID()}@${tenant.domain}`;
const offDomain = () => `person-${randomUUID()}@outside-${randomUUID()}.com`;

const refusalOf = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Refusal);
  return error as Refusal;
};

const stateOf = async (email: string) => {
  const user = await t.deps.db
    .selectFrom('users')
    .select(['id', 'status', 'outside_domains', 'locale'])
    .where('email', '=', email)
    .executeTakeFirst();
  if (!user) return null;
  return {
    user,
    grants: await t.deps.db
      .selectFrom('role_grants')
      .select(['role', 'granted_by'])
      .where('user_id', '=', user.id)
      .orderBy('role')
      .execute(),
    invitations: await t.deps.db
      .selectFrom('invitations')
      .select('token_hash')
      .where('user_id', '=', user.id)
      .execute(),
    emails: await t.deps.db
      .selectFrom('outbox_emails')
      .select(['template', 'link_path', 'user_id'])
      .where('user_id', '=', user.id)
      .execute(),
    audit: await t.deps.db
      .selectFrom('audit_events')
      .select(['action', 'actor_id', 'target_type', 'target_id', 'data', 'at'])
      .where('target_id', '=', user.id)
      .execute(),
  };
};

const gcAlerts = async () => ({
  notifications: await t.deps.db
    .selectFrom('notifications')
    .select(['kind', 'request_id'])
    .where('user_id', '=', tenant.gc.id)
    .where('kind', '=', 'role_granted_by_other')
    .execute(),
  emails: await t.deps.db
    .selectFrom('outbox_emails')
    .select(['template', 'link_path'])
    .where('user_id', '=', tenant.gc.id)
    .where('template', '=', 'role_granted_by_other')
    .execute(),
});

describe('inviteUser', () => {
  it('invites an on-domain person with no roles as a requester, with one email and one event', async () => {
    const email = onDomain();

    const id = await inviteUser(t.deps, gc(), { email, name: 'Omar Haddad', roles: [] });

    const state = await stateOf(email);
    expect(state?.user).toEqual({ id, status: 'invited', outside_domains: false, locale: 'ar' });
    expect(state?.grants).toEqual([{ role: 'requester', granted_by: tenant.gc.id }]);
    expect(state?.invitations).toHaveLength(1);
    expect(state?.emails).toEqual([
      {
        template: 'user_invited',
        link_path: expect.stringMatching(/^\/accept-invite\?token=/),
        user_id: id,
      },
    ]);
    // One change, one event: no `role.granted` beside it. The email and the event hold no name.
    expect(state?.audit).toEqual([
      {
        action: 'user.invited',
        actor_id: tenant.gc.id,
        target_type: 'user',
        target_id: id,
        data: { userId: id, roles: [], outsideDomains: false },
        at: DEMO_INSTANT,
      },
    ]);
    const link = state?.emails[0]?.link_path ?? '';
    for (const locale of ['ar', 'en'] as const) {
      const { subject, text } = renderEmail(locale, { template: 'user_invited', link });
      expect(`${subject} ${text}`).not.toContain('Omar');
      expect(`${subject} ${text}`).not.toContain(email);
    }
    const stored = JSON.stringify([state?.emails, state?.audit]);
    expect(stored).not.toContain('Omar');
    expect(stored).not.toContain(email);
  });

  it('lets an IT-Admin invite a contractor off-domain, who accepts and submits (FR-2.2)', async () => {
    const email = offDomain();

    const id = await inviteUser(t.deps, itAdminActor(), {
      email,
      name: 'Layla Contractor',
      roles: ['requester'],
    });

    const state = await stateOf(email);
    expect(state?.user.outside_domains).toBe(true);
    expect(state?.audit[0]?.data).toEqual({
      userId: id,
      roles: ['requester'],
      outsideDomains: true,
    });
    const token = new URL(state?.emails[0]?.link_path ?? '', 'http://x').searchParams.get('token');
    await acceptInvite(t.deps, {
      token: token ?? '',
      name: 'Layla Contractor',
      password: TEST_PASSWORD,
      locale: 'en',
    });
    const session = await login(t.deps, { email, password: TEST_PASSWORD, ip: '127.0.0.1' });
    expect(session).toBeDefined();
    const request = await createRequest(t.deps, testActor(tenant.tenantId, id, ['requester']), {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: 'Contractor question',
      description: 'May the contractor see the template?',
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    });
    expect(request.reference).toEqual(expect.any(String));
  });

  it('lets an IT-Admin invite an off-domain contractor with no roles, as a requester (FR-R4)', async () => {
    const email = offDomain();

    const id = await inviteUser(t.deps, itAdminActor(), {
      email,
      name: 'Karim Contractor',
      roles: [],
    });

    const state = await stateOf(email);
    expect(state?.user).toEqual({ id, status: 'invited', outside_domains: true, locale: 'ar' });
    expect(state?.grants.map((g) => g.role)).toEqual(['requester']);
  });

  it('refuses a GC inviting off-domain with 403 and writes nothing', async () => {
    const email = offDomain();

    const refusal = await refusalOf(inviteUser(t.deps, gc(), { email, name: 'Sami', roles: [] }));

    expect(refusal.kind).toBe('forbidden');
    expect(await stateOf(email)).toBeNull();
  });

  it('refuses an IT-Admin inviting a handler with 403', async () => {
    const email = onDomain();

    const refusal = await refusalOf(
      inviteUser(t.deps, itAdminActor(), { email, name: 'Sami', roles: ['handler'] }),
    );

    expect(refusal.kind).toBe('forbidden');
    expect(await stateOf(email)).toBeNull();
  });

  it('refuses a GC inviting a Tenant-Admin with 403', async () => {
    const refusal = await refusalOf(
      inviteUser(t.deps, gc(), { email: onDomain(), name: 'Sami', roles: ['tenant_admin'] }),
    );

    expect(refusal.kind).toBe('forbidden');
  });

  it('lets a Tenant-Admin invite an IT-Admin and several roles exactly as listed', async () => {
    const email = onDomain();

    await inviteUser(t.deps, tenantAdmin(), {
      email,
      name: 'Sami',
      roles: ['it_admin', 'it_admin', 'requester'],
    });

    expect((await stateOf(email))?.grants.map((g) => g.role)).toEqual(['requester', 'it_admin']);
  });

  it('records the roles once each in user.invited, as granted, when one is listed twice', async () => {
    const email = onDomain();

    const id = await inviteUser(t.deps, gc(), {
      email,
      name: 'Omar',
      roles: ['handler', 'handler'],
    });

    const event = await t.deps.db
      .selectFrom('audit_events')
      .select('data')
      .where('target_id', '=', id)
      .where('action', '=', 'user.invited')
      .executeTakeFirstOrThrow();
    expect(event.data).toEqual({ userId: id, roles: ['handler'], outsideDomains: false });
    expect((await stateOf(email))?.grants.map((g) => g.role)).toEqual(['handler']);
  });

  it('tells the GC once, in-app and by email, when a Tenant-Admin invites a handler (FR-R7)', async () => {
    const before = await gcAlerts();

    const id = await inviteUser(t.deps, tenantAdmin(), {
      email: onDomain(),
      name: 'Omar Haddad',
      roles: ['handler'],
    });

    const after = await gcAlerts();
    expect(after.notifications).toHaveLength(before.notifications.length + 1);
    expect(after.emails).toHaveLength(before.emails.length + 1);
    expect(after.notifications.at(-1)).toEqual({ kind: 'role_granted_by_other', request_id: null });
    expect(after.emails.at(-1)).toEqual({ template: 'role_granted_by_other', link_path: '/team' });
    // No `role.granted`: the one event is `user.invited`, which carries the roles.
    const actions = await t.deps.db
      .selectFrom('audit_events')
      .select('action')
      .where('target_id', '=', id)
      .execute();
    expect(actions).toEqual([{ action: 'user.invited' }]);
  });

  it('tells the GC when a Tenant-Admin invites a section manager, and not for a requester', async () => {
    const before = await gcAlerts();

    await inviteUser(t.deps, tenantAdmin(), {
      email: onDomain(),
      name: 'A',
      roles: ['section_manager'],
    });
    await inviteUser(t.deps, tenantAdmin(), { email: onDomain(), name: 'B', roles: ['requester'] });

    expect((await gcAlerts()).notifications).toHaveLength(before.notifications.length + 1);
  });

  it('alerts nobody when the GC invites a handler', async () => {
    const before = await gcAlerts();

    await inviteUser(t.deps, gc(), { email: onDomain(), name: 'Omar Haddad', roles: ['handler'] });

    expect(await gcAlerts()).toEqual(before);
  });

  it('alerts nobody when the tenant has no GC', async () => {
    const bare = await makeTenant(t.deps);
    await t.deps.db
      .deleteFrom('role_grants')
      .where('tenant_id', '=', bare.tenantId)
      .where('role', '=', 'gc')
      .execute();

    await inviteUser(t.deps, testActor(bare.tenantId, bare.tenantAdmin.id, ['tenant_admin']), {
      email: `x-${randomUUID()}@${bare.domain}`,
      name: 'Omar',
      roles: ['handler'],
    });

    const notified = await t.deps.db
      .selectFrom('notifications')
      .select('id')
      .where('tenant_id', '=', bare.tenantId)
      .execute();
    expect(notified).toEqual([]);
  });

  it("refuses another tenant's domain with 422 on email, for a caller who may go off-domain", async () => {
    const other = await makeTenant(t.deps);
    const email = `someone@${other.domain}`;

    const refusal = await refusalOf(
      inviteUser(t.deps, tenantAdmin(), { email, name: 'Sami', roles: [] }),
    );

    expect(refusal.kind).toBe('invalid');
    expect(refusal.errors).toEqual([{ field: 'email', code: 'domain_not_registered' }]);
    expect(await stateOf(email)).toBeNull();
  });

  it("answers a caller without org.manage 403 for another tenant's domain, as for any off-domain address", async () => {
    const other = await makeTenant(t.deps);

    const refusal = await refusalOf(
      inviteUser(t.deps, gc(), { email: `someone@${other.domain}`, name: 'Sami', roles: [] }),
    );

    expect(refusal.kind).toBe('forbidden');
  });

  it('refuses an address that has an account with 409 email_taken and writes nothing more', async () => {
    const email = onDomain();
    await inviteUser(t.deps, gc(), { email, name: 'First', roles: [] });
    const first = await stateOf(email);

    const refusal = await refusalOf(
      inviteUser(t.deps, gc(), { email, name: 'Second', roles: ['handler'] }),
    );

    expect(refusal.kind).toBe('conflict');
    expect(refusal.code).toBe('email_taken');
    expect(await stateOf(email)).toEqual(first);
  });

  it('refuses an off-domain address that another tenant holds with 409 email_taken', async () => {
    const email = offDomain();
    const other = await makeTenant(t.deps);
    await inviteUser(t.deps, testActor(other.tenantId, other.tenantAdmin.id, ['tenant_admin']), {
      email,
      name: 'Theirs',
      roles: [],
    });

    const refusal = await refusalOf(
      inviteUser(t.deps, tenantAdmin(), { email, name: 'Ours', roles: [] }),
    );

    expect(refusal.code).toBe('email_taken');
  });

  it('matches the domain without regard to case', async () => {
    const email = `Mixed-${randomUUID()}@${tenant.domain.toUpperCase()}`;

    await inviteUser(t.deps, gc(), { email, name: 'Sami', roles: [] });

    expect((await stateOf(email.toLowerCase()))?.user.outside_domains).toBe(false);
  });
});
