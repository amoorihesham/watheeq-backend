import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testActor } from '../../test/support/actors.ts';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { useTestDeps } from '../../test/support/deps.ts';
import { addRequester, addUser, makeTenant, TEST_PASSWORD } from '../../test/support/tenant.ts';
import { buildApp } from '../app.ts';
import { appointGc } from './commands/appoint-gc.ts';

const t = useTestDeps();
let app: ReturnType<typeof buildApp>;
let tenant: Awaited<ReturnType<typeof makeTenant>>;
let requester: Awaited<ReturnType<typeof addRequester>>;

beforeAll(async () => {
  app = buildApp(t.deps);
  tenant = await makeTenant(t.deps, { domain: `users-${randomUUID()}.sa` });
  requester = await addRequester(t.deps, tenant, 'Sara');
});
afterAll(() => app.close());

async function cookieFor(email: string) {
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: TEST_PASSWORD },
    headers: { origin: t.deps.config.APP_BASE_URL },
  });
  const session = login.cookies[0];
  return `${session?.name}=${session?.value}`;
}

const list = async (query: string, email: string | null) =>
  app.inject({
    method: 'GET',
    url: `/api/users${query}`,
    headers: email ? { cookie: await cookieFor(email) } : {},
  });

describe('GET /users', () => {
  it("gives the GC's handler picker everyone who can work: the two handlers, the Commercial handler and manager, and the GC, not the requester", async () => {
    const res = await list('?assignable=true', tenant.gc.email);

    expect(res.statusCode).toBe(200);
    const ids = res.json().items.map((item: { id: string }) => item.id);
    expect(ids).toEqual([
      tenant.commercialHandler.id,
      tenant.gc.id,
      tenant.handlerOne.id,
      tenant.handlerTwo.id,
      tenant.sectionManager.id,
    ]);
    expect(ids).not.toContain(requester.id);
    expect(res.json().nextCursor).toBeNull();
    assertMatchesContract('listUsers', res);
  });

  it('pages with a cursor that leads to the next page', async () => {
    const first = await list('?limit=2', tenant.tenantAdmin.email);
    const cursor = first.json().nextCursor;
    const second = await list(`?limit=2&cursor=${cursor}`, tenant.tenantAdmin.email);

    expect(first.json().items).toHaveLength(2);
    expect(cursor).toEqual(expect.any(String));
    expect(second.json().items).toHaveLength(2);
    assertMatchesContract('listUsers', second);
  });

  it('refuses a requester with 403 forbidden', async () => {
    const res = await list('', requester.email);

    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('forbidden');
    assertMatchesContract('listUsers', res);
  });

  it('refuses a handler with 403 forbidden', async () => {
    const res = await list('?assignable=true', tenant.handlerOne.email);

    expect(res.statusCode).toBe(403);
  });

  it('answers 422 for a filter value that is not in the contract', async () => {
    const res = await list('?assignable=yes&role=judge', tenant.gc.email);

    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('validation_failed');
    assertMatchesContract('listUsers', res);
  });

  it('answers 401 with no session', async () => {
    const res = await list('', null);

    expect(res.statusCode).toBe(401);
  });
});

describe('GET /users/{id}', () => {
  const one = async (id: string, email: string | null) =>
    app.inject({
      method: 'GET',
      url: `/api/users/${id}`,
      headers: email ? { cookie: await cookieFor(email) } : {},
    });

  it('gives the GC one user in the contract shape', async () => {
    const res = await one(requester.id, tenant.gc.email);

    expect(res.statusCode).toBe(200);
    expect(res.json().id).toBe(requester.id);
    assertMatchesContract('getUser', res);
  });

  it('answers 404 to a handler, with no hint that the user exists', async () => {
    const res = await one(requester.id, tenant.handlerOne.email);

    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('not_found');
    assertMatchesContract('getUser', res);
  });

  it('answers 404 for an unknown ID', async () => {
    const res = await one(randomUUID(), tenant.gc.email);

    expect(res.statusCode).toBe(404);
    assertMatchesContract('getUser', res);
  });

  it('answers 404 for an ID that is not a UUID', async () => {
    const res = await one('nope', tenant.gc.email);

    expect(res.statusCode).toBe(404);
  });

  it('answers 401 with no session', async () => {
    expect((await one(requester.id, null)).statusCode).toBe(401);
  });
});

describe('POST /users/invitations', () => {
  const invite = async (payload: object, email: string | null) =>
    app.inject({
      method: 'POST',
      url: '/api/users/invitations',
      payload,
      headers: {
        origin: t.deps.config.APP_BASE_URL,
        ...(email ? { cookie: await cookieFor(email) } : {}),
      },
    });
  const fresh = () => `invitee-${randomUUID()}@${tenant.domain}`;

  it('answers 201 with the invited user in the contract shape', async () => {
    const email = fresh();

    const res = await invite({ email, name: 'Omar Haddad', roles: ['handler'] }, tenant.gc.email);

    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      email,
      name: 'Omar Haddad',
      status: 'invited',
      outsideDomains: false,
      roles: [{ role: 'handler', grantedBy: { id: tenant.gc.id } }],
    });
    assertMatchesContract('inviteUser', res);
  });

  it('answers 201 with outsideDomains true for a Tenant-Admin inviting off-domain', async () => {
    const res = await invite(
      { email: `c-${randomUUID()}@outside-${randomUUID()}.com`, name: 'Layla', roles: [] },
      tenant.tenantAdmin.email,
    );

    expect(res.statusCode).toBe(201);
    expect(res.json().outsideDomains).toBe(true);
    expect(res.json().roles.map((r: { role: string }) => r.role)).toEqual(['requester']);
    assertMatchesContract('inviteUser', res);
  });

  it('answers 422 invalid_value on roles when a role is listed twice (uniqueItems)', async () => {
    const res = await invite(
      { email: fresh(), name: 'Omar', roles: ['handler', 'handler'] },
      tenant.gc.email,
    );

    expect(res.statusCode).toBe(422);
    expect(res.json().errors).toEqual([{ field: 'roles', code: 'invalid_value' }]);
    assertMatchesContract('inviteUser', res);
  });

  it('answers 403 to a handler', async () => {
    const res = await invite({ email: fresh(), name: 'Omar', roles: [] }, tenant.handlerOne.email);

    expect(res.statusCode).toBe(403);
    assertMatchesContract('inviteUser', res);
  });

  it('answers 409 email_taken for an address that has an account', async () => {
    const res = await invite({ email: requester.email, name: 'Sara', roles: [] }, tenant.gc.email);

    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('email_taken');
    assertMatchesContract('inviteUser', res);
  });

  it("answers 422 domain_not_registered on email for another tenant's domain", async () => {
    const other = await makeTenant(t.deps);

    const res = await invite(
      { email: `x@${other.domain}`, name: 'Omar', roles: [] },
      tenant.tenantAdmin.email,
    );

    expect(res.statusCode).toBe(422);
    expect(res.json().errors).toEqual([{ field: 'email', code: 'domain_not_registered' }]);
    assertMatchesContract('inviteUser', res);
  });

  it('answers 422 for an unknown role and a missing name', async () => {
    const res = await invite({ email: fresh(), roles: ['gc'] }, tenant.gc.email);

    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('validation_failed');
    assertMatchesContract('inviteUser', res);
  });

  it('answers 401 with no session', async () => {
    expect((await invite({ email: fresh(), name: 'Omar', roles: [] }, null)).statusCode).toBe(401);
  });
});

describe('POST /users/{id}/roles', () => {
  const grant = async (id: string, payload: object, email: string | null) =>
    app.inject({
      method: 'POST',
      url: `/api/users/${id}/roles`,
      payload,
      headers: {
        origin: t.deps.config.APP_BASE_URL,
        ...(email ? { cookie: await cookieFor(email) } : {}),
      },
    });
  const grantAs = async (email: string, id: string, role: string) =>
    app.inject({
      method: 'POST',
      url: `/api/users/${id}/roles`,
      payload: { role },
      headers: { origin: t.deps.config.APP_BASE_URL, cookie: await cookieFor(email) },
    });
  const newRequester = () => addRequester(t.deps, tenant, `G${randomUUID().slice(0, 8)}`);

  it('answers 200 with the user and the new role, for the GC', async () => {
    const sara = await newRequester();

    const res = await grant(sara.id, { role: 'handler' }, tenant.gc.email);

    expect(res.statusCode).toBe(200);
    expect(res.json().id).toBe(sara.id);
    expect(res.json().roles.map((r: { role: string }) => r.role)).toEqual(['requester', 'handler']);
    expect(res.json().roles.at(-1).grantedBy.id).toBe(tenant.gc.id);
    assertMatchesContract('grantRole', res);
  });

  it('answers 200 with the user unchanged for a role already held', async () => {
    const sara = await newRequester();
    await grant(sara.id, { role: 'handler' }, tenant.gc.email);

    const res = await grant(sara.id, { role: 'handler' }, tenant.gc.email);

    expect(res.statusCode).toBe(200);
    expect(res.json().roles).toHaveLength(2);
    assertMatchesContract('grantRole', res);
  });

  it('puts a granted handler in the assignable picker', async () => {
    const sara = await newRequester();
    const picker = async () =>
      (await list('?assignable=true', tenant.gc.email))
        .json()
        .items.map((item: { id: string }) => item.id);
    expect(await picker()).not.toContain(sara.id);

    await grant(sara.id, { role: 'handler' }, tenant.tenantAdmin.email);

    expect(await picker()).toContain(sara.id);
  });

  it('lets one user act as GC, Tenant-Admin, and handler at once (FR-R3)', async () => {
    const own = await makeTenant(t.deps);
    const asAdmin = (id: string, role: string) => grantAs(own.tenantAdmin.email, id, role);

    expect((await asAdmin(own.gc.id, 'tenant_admin')).statusCode).toBe(200);
    expect((await asAdmin(own.gc.id, 'handler')).statusCode).toBe(200);

    const me = await app.inject({
      method: 'GET',
      url: '/api/me',
      headers: { cookie: await cookieFor(own.gc.email) },
    });
    expect(me.json().roles).toEqual(expect.arrayContaining(['gc', 'tenant_admin', 'handler']));
    expect(me.json().permissions).toEqual(
      expect.arrayContaining(['request.triage', 'roles.manage_admin', 'request.work']),
    );
  });

  it('answers 403 when the GC grants it_admin', async () => {
    const sara = await newRequester();

    const res = await grant(sara.id, { role: 'it_admin' }, tenant.gc.email);

    expect(res.statusCode).toBe(403);
    assertMatchesContract('grantRole', res);
  });

  it('answers 404 for an unknown user', async () => {
    const res = await grant(randomUUID(), { role: 'handler' }, tenant.gc.email);

    expect(res.statusCode).toBe(404);
    assertMatchesContract('grantRole', res);
  });

  it('answers 409 invalid_transition for a deactivated user', async () => {
    const sara = await newRequester();
    await t.deps.db
      .updateTable('users')
      .set({ status: 'deactivated', deactivated_at: new Date(0) })
      .where('id', '=', sara.id)
      .execute();

    const res = await grant(sara.id, { role: 'handler' }, tenant.gc.email);

    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('invalid_transition');
    assertMatchesContract('grantRole', res);
  });

  it('answers 422 for gc, which only appointGc gives', async () => {
    const sara = await newRequester();

    const res = await grant(sara.id, { role: 'gc' }, tenant.tenantAdmin.email);

    expect(res.statusCode).toBe(422);
    assertMatchesContract('grantRole', res);
  });

  it('answers 401 with no session', async () => {
    expect((await grant(requester.id, { role: 'handler' }, null)).statusCode).toBe(401);
  });
});

describe('DELETE /users/{id}/roles/{role}', () => {
  const remove = async (id: string, role: string, email: string | null) =>
    app.inject({
      method: 'DELETE',
      url: `/api/users/${id}/roles/${role}`,
      headers: {
        origin: t.deps.config.APP_BASE_URL,
        ...(email ? { cookie: await cookieFor(email) } : {}),
      },
    });
  const newHandler = async () => {
    const person = await addRequester(t.deps, tenant, `R${randomUUID().slice(0, 8)}`);
    await t.deps.db
      .insertInto('role_grants')
      .values({
        tenant_id: tenant.tenantId,
        user_id: person.id,
        role: 'handler',
        granted_at: t.deps.now(),
      })
      .execute();
    return person;
  };

  it('answers 200 with the user without the role, for the GC', async () => {
    const sara = await newHandler();

    const res = await remove(sara.id, 'handler', tenant.gc.email);

    expect(res.statusCode).toBe(200);
    expect(res.json().id).toBe(sara.id);
    expect(res.json().roles.map((r: { role: string }) => r.role)).toEqual(['requester']);
    assertMatchesContract('removeRole', res);
  });

  it('answers 200 with the user unchanged for a role not held', async () => {
    const res = await remove(requester.id, 'handler', tenant.gc.email);

    expect(res.statusCode).toBe(200);
    expect(res.json().roles.map((r: { role: string }) => r.role)).toEqual(['requester']);
    assertMatchesContract('removeRole', res);
  });

  it('answers 403 when the GC removes tenant_admin', async () => {
    const res = await remove(tenant.tenantAdmin.id, 'tenant_admin', tenant.gc.email);

    expect(res.statusCode).toBe(403);
    assertMatchesContract('removeRole', res);
  });

  it('answers 404 for an unknown user', async () => {
    const res = await remove(randomUUID(), 'handler', tenant.gc.email);

    expect(res.statusCode).toBe(404);
    assertMatchesContract('removeRole', res);
  });

  it('answers 409 is_last_tenant_admin for the only Tenant-Admin', async () => {
    const own = await makeTenant(t.deps);

    const res = await remove(own.tenantAdmin.id, 'tenant_admin', own.tenantAdmin.email);

    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('is_last_tenant_admin');
    assertMatchesContract('removeRole', res);
  });

  it('answers 401 with no session', async () => {
    expect((await remove(requester.id, 'handler', null)).statusCode).toBe(401);
  });
});

describe('POST /gc-appointment', () => {
  const appoint = async (payload: object, email: string | null) =>
    app.inject({
      method: 'POST',
      url: '/api/gc-appointment',
      payload,
      headers: {
        origin: t.deps.config.APP_BASE_URL,
        ...(email ? { cookie: await cookieFor(email) } : {}),
      },
    });
  const bareTenant = async () => {
    const own = await makeTenant(t.deps);
    await t.deps.db
      .deleteFrom('role_grants')
      .where('tenant_id', '=', own.tenantId)
      .where('role', '=', 'gc')
      .execute();
    return own;
  };

  it('answers 200 with the new GC, who then holds request.triage in /me', async () => {
    const own = await bareTenant();
    const sara = await addRequester(t.deps, own, 'Sara');

    const res = await appoint({ userId: sara.id }, own.tenantAdmin.email);

    expect(res.statusCode).toBe(200);
    expect(res.json().id).toBe(sara.id);
    expect(res.json().roles.map((r: { role: string }) => r.role)).toEqual(['requester', 'gc']);
    assertMatchesContract('appointGc', res);
    const me = await app.inject({
      method: 'GET',
      url: '/api/me',
      headers: { cookie: await cookieFor(sara.email) },
    });
    expect(JSON.stringify(me.json())).toContain('request.triage');
  });

  it('answers 409 gc_already_appointed for a second appointment', async () => {
    const own = await bareTenant();
    const sara = await addRequester(t.deps, own, 'Sara');
    await appoint({ userId: sara.id }, own.tenantAdmin.email);

    const res = await appoint({ userId: sara.id }, own.tenantAdmin.email);

    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('gc_already_appointed');
    assertMatchesContract('appointGc', res);
  });

  it('answers 409 user_not_active for an invited user', async () => {
    const own = await bareTenant();
    const sara = await addRequester(t.deps, own, 'Sara');
    await t.deps.db
      .updateTable('users')
      .set({ status: 'invited' })
      .where('id', '=', sara.id)
      .execute();

    const res = await appoint({ userId: sara.id }, own.tenantAdmin.email);

    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('user_not_active');
    assertMatchesContract('appointGc', res);
  });

  it('answers 403 for the GC and for the IT-Admin', async () => {
    const itAdmin = await addUser(t.deps, tenant, 'Ita', 'it_admin');

    const asGc = await appoint({ userId: requester.id }, tenant.gc.email);
    const asIt = await appoint({ userId: requester.id }, itAdmin.email);

    expect([asGc.statusCode, asIt.statusCode]).toEqual([403, 403]);
    assertMatchesContract('appointGc', asGc);
  });

  it('answers 404 for an unknown user', async () => {
    const res = await appoint({ userId: randomUUID() }, tenant.tenantAdmin.email);

    expect(res.statusCode).toBe(404);
    assertMatchesContract('appointGc', res);
  });

  it('answers 422 for a missing userId and 401 with no session', async () => {
    const bad = await appoint({}, tenant.tenantAdmin.email);

    expect(bad.statusCode).toBe(422);
    expect((await appoint({ userId: requester.id }, null)).statusCode).toBe(401);
  });
});

describe('POST /outgoing-gc/end', () => {
  const end = async (email: string | null) =>
    app.inject({
      method: 'POST',
      url: '/api/outgoing-gc/end',
      headers: {
        origin: t.deps.config.APP_BASE_URL,
        ...(email ? { cookie: await cookieFor(email) } : {}),
      },
    });
  /** A tenant whose GC Huda was replaced a moment ago, so she is the outgoing GC. */
  const handedOver = async () => {
    const own = await makeTenant(t.deps);
    const khalid = await addRequester(t.deps, own, 'Khalid');
    await appointGc(
      t.deps,
      testActor(own.tenantId, own.tenantAdmin.id, ['tenant_admin']),
      khalid.id,
    );
    return own;
  };

  it('answers 204 for another Tenant-Admin and removes the outgoing grant', async () => {
    const own = await handedOver();

    const res = await end(own.tenantAdmin.email);

    expect(res.statusCode).toBe(204);
    assertMatchesContract('endOutgoingGc', res);
    const left = await t.deps.db
      .selectFrom('role_grants')
      .select('user_id')
      .where('tenant_id', '=', own.tenantId)
      .where('role', '=', 'outgoing_gc')
      .execute();
    expect(left).toEqual([]);
  });

  it('answers 409 invalid_transition with no outgoing GC', async () => {
    const own = await makeTenant(t.deps);

    const res = await end(own.tenantAdmin.email);

    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('invalid_transition');
    assertMatchesContract('endOutgoingGc', res);
  });

  it('answers 403 for the GC, the IT-Admin and the outgoing GC herself, and 401 with no session', async () => {
    const own = await handedOver();
    // Huda keeps roles.manage_admin only if she is a Tenant-Admin as well.
    await t.deps.db
      .insertInto('role_grants')
      .values({
        tenant_id: own.tenantId,
        user_id: own.gc.id,
        role: 'tenant_admin',
        granted_at: t.deps.now(),
      })
      .onConflict((oc) => oc.doNothing())
      .execute();

    const asHuda = await end(own.gc.email);
    const asIt = await end(own.itAdmin.email);

    expect([asHuda.statusCode, asIt.statusCode]).toEqual([403, 403]);
    assertMatchesContract('endOutgoingGc', asHuda);
    assertMatchesContract('endOutgoingGc', asIt);
    expect((await end(null)).statusCode).toBe(401);
  });
});

describe('POST /users/{id}/deactivate', () => {
  const deactivate = async (id: string, email: string | null) =>
    app.inject({
      method: 'POST',
      url: `/api/users/${id}/deactivate`,
      headers: {
        origin: t.deps.config.APP_BASE_URL,
        ...(email ? { cookie: await cookieFor(email) } : {}),
      },
    });

  it('answers 200 with the deactivated user, and the user is 401 on the next call', async () => {
    const person = await addUser(t.deps, tenant, `D${randomUUID().slice(0, 8)}`, 'handler');
    const cookie = await cookieFor(person.email);
    const before = await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } });
    expect(before.statusCode).toBe(200);

    const res = await deactivate(person.id, tenant.itAdmin.email);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: person.id, status: 'deactivated' });
    expect(res.json().deactivatedAt).not.toBeNull();
    assertMatchesContract('deactivateUser', res);
    const after = await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } });
    expect(after.statusCode).toBe(401);
  });

  it('answers 200 with the user unchanged when already deactivated', async () => {
    const person = await addUser(t.deps, tenant, `D${randomUUID().slice(0, 8)}`, 'handler');
    await deactivate(person.id, tenant.tenantAdmin.email);

    const res = await deactivate(person.id, tenant.tenantAdmin.email);

    expect(res.statusCode).toBe(200);
    assertMatchesContract('deactivateUser', res);
  });

  it('answers 403 for a handler and for the GC, and 404 for an unknown user', async () => {
    const asHandler = await deactivate(requester.id, tenant.handlerOne.email);
    const asGc = await deactivate(requester.id, tenant.gc.email);
    const unknown = await deactivate(randomUUID(), tenant.itAdmin.email);

    expect([asHandler.statusCode, asGc.statusCode, unknown.statusCode]).toEqual([403, 403, 404]);
    assertMatchesContract('deactivateUser', asHandler);
    assertMatchesContract('deactivateUser', unknown);
  });

  it('answers 409 is_active_gc and is_last_tenant_admin', async () => {
    const own = await makeTenant(t.deps);

    const gc = await deactivate(own.gc.id, own.itAdmin.email);
    const admin = await deactivate(own.tenantAdmin.id, own.itAdmin.email);

    expect([gc.statusCode, gc.json().code]).toEqual([409, 'is_active_gc']);
    expect([admin.statusCode, admin.json().code]).toEqual([409, 'is_last_tenant_admin']);
    assertMatchesContract('deactivateUser', gc);
    assertMatchesContract('deactivateUser', admin);
  });

  it('answers 401 with no session', async () => {
    expect((await deactivate(requester.id, null)).statusCode).toBe(401);
  });
});

describe('POST /users/{id}/reactivate', () => {
  const reactivate = async (id: string, email: string | null) =>
    app.inject({
      method: 'POST',
      url: `/api/users/${id}/reactivate`,
      headers: {
        origin: t.deps.config.APP_BASE_URL,
        ...(email ? { cookie: await cookieFor(email) } : {}),
      },
    });

  it('answers 200 with the active user, and the user can sign in again', async () => {
    const person = await addUser(t.deps, tenant, `R${randomUUID().slice(0, 8)}`, 'handler');
    await app.inject({
      method: 'POST',
      url: `/api/users/${person.id}/deactivate`,
      headers: {
        origin: t.deps.config.APP_BASE_URL,
        cookie: await cookieFor(tenant.itAdmin.email),
      },
    });

    const res = await reactivate(person.id, tenant.itAdmin.email);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: person.id, status: 'active', deactivatedAt: null });
    assertMatchesContract('reactivateUser', res);
    const me = await app.inject({
      method: 'GET',
      url: '/api/me',
      headers: { cookie: await cookieFor(person.email) },
    });
    expect(me.statusCode).toBe(200);
  });

  it('answers 200 with the user unchanged when not deactivated', async () => {
    const person = await addUser(t.deps, tenant, `R${randomUUID().slice(0, 8)}`, 'handler');

    const res = await reactivate(person.id, tenant.tenantAdmin.email);

    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('active');
    assertMatchesContract('reactivateUser', res);
  });

  it('answers 403 for a handler, 404 for an unknown user', async () => {
    const asHandler = await reactivate(requester.id, tenant.handlerOne.email);
    const unknown = await reactivate(randomUUID(), tenant.itAdmin.email);

    expect([asHandler.statusCode, unknown.statusCode]).toEqual([403, 404]);
    assertMatchesContract('reactivateUser', asHandler);
    assertMatchesContract('reactivateUser', unknown);
  });

  it('answers 409 invalid_transition for an erased user', async () => {
    const person = await addUser(t.deps, tenant, `R${randomUUID().slice(0, 8)}`, 'handler');
    await t.deps.db
      .updateTable('users')
      .set({
        status: 'deactivated',
        deactivated_at: t.deps.now(),
        name: null,
        email: null,
        password_hash: null,
        erased_at: t.deps.now(),
      })
      .where('id', '=', person.id)
      .execute();

    const res = await reactivate(person.id, tenant.itAdmin.email);

    expect([res.statusCode, res.json().code]).toEqual([409, 'invalid_transition']);
    assertMatchesContract('reactivateUser', res);
  });

  it('answers 401 with no session', async () => {
    expect((await reactivate(requester.id, null)).statusCode).toBe(401);
  });
});

describe('POST /users/{id}/invitation/resend', () => {
  const resend = async (id: string, email: string | null) =>
    app.inject({
      method: 'POST',
      url: `/api/users/${id}/invitation/resend`,
      headers: {
        origin: t.deps.config.APP_BASE_URL,
        ...(email ? { cookie: await cookieFor(email) } : {}),
      },
    });

  const invitedPerson = async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/users/invitations',
      headers: {
        origin: t.deps.config.APP_BASE_URL,
        cookie: await cookieFor(tenant.itAdmin.email),
      },
      payload: { email: `again-${randomUUID()}@${tenant.domain}`, name: 'Omar', roles: [] },
    });
    return res.json().id as string;
  };

  it('answers 200 with the user as before, still invited', async () => {
    const id = await invitedPerson();
    const before = await app.inject({
      method: 'GET',
      url: `/api/users/${id}`,
      headers: { cookie: await cookieFor(tenant.itAdmin.email) },
    });

    const res = await resend(id, tenant.itAdmin.email);

    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('invited');
    expect(res.json()).toEqual(before.json());
    assertMatchesContract('resendInvitation', res);
  });

  it('answers 401 with no session', async () => {
    const res = await resend(requester.id, null);

    expect(res.statusCode).toBe(401);
    assertMatchesContract('resendInvitation', res);
  });

  it('answers 403 for a handler', async () => {
    const res = await resend(await invitedPerson(), tenant.handlerOne.email);

    expect([res.statusCode, res.json().code]).toEqual([403, 'forbidden']);
    assertMatchesContract('resendInvitation', res);
  });

  it('answers 404 for an unknown ID and for one that is not a UUID', async () => {
    const unknown = await resend(randomUUID(), tenant.itAdmin.email);
    const malformed = await resend('nope', tenant.itAdmin.email);

    expect([unknown.statusCode, unknown.json().code]).toEqual([404, 'not_found']);
    expect([malformed.statusCode, malformed.json().code]).toEqual([404, 'not_found']);
    assertMatchesContract('resendInvitation', unknown);
    assertMatchesContract('resendInvitation', malformed);
  });

  it('answers 409 invalid_transition for an active person', async () => {
    const res = await resend(requester.id, tenant.itAdmin.email);

    expect([res.statusCode, res.json().code]).toEqual([409, 'invalid_transition']);
    assertMatchesContract('resendInvitation', res);
  });
});
