import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testActor } from '../../test/support/actors.ts';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { useTestDeps } from '../../test/support/deps.ts';
import { addUser, makeTenant, TEST_PASSWORD } from '../../test/support/tenant.ts';
import { buildApp } from '../app.ts';
import { appointGc } from '../users/commands/appoint-gc.ts';
import { deactivateUser } from '../users/commands/deactivate-user.ts';
import { endOutgoingGc } from '../users/commands/end-outgoing-gc.ts';
import { reactivateUser } from '../users/commands/reactivate-user.ts';

const t = useTestDeps();
let app: ReturnType<typeof buildApp>;
let tenant: Awaited<ReturnType<typeof makeTenant>>;

beforeAll(async () => {
  app = buildApp(t.deps);
  tenant = await makeTenant(t.deps, { domain: `audit-routes-${randomUUID()}.sa` });
});
afterAll(() => app.close());

async function get(url: string, email: string | null) {
  let cookie: string | undefined;
  if (email) {
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email, password: TEST_PASSWORD },
      headers: { origin: t.deps.config.APP_BASE_URL },
    });
    cookie = `${login.cookies[0]?.name}=${login.cookies[0]?.value}`;
  }
  return app.inject({
    method: 'GET',
    url: `/api${url}`,
    headers: { origin: t.deps.config.APP_BASE_URL, ...(cookie ? { cookie } : {}) },
  });
}

describe('GET /audit-events', () => {
  it('pages the record for the Tenant-Admin and the GC, each reply valid to the contract', async () => {
    const domains = ['one.sa', 'two.sa', 'three.sa'];
    for (const domain of domains) {
      const added = await app.inject({
        method: 'POST',
        url: '/api/email-domains',
        payload: { domain },
        headers: {
          origin: t.deps.config.APP_BASE_URL,
          cookie: await cookieOf(tenant.tenantAdmin.email),
        },
      });
      expect(added.statusCode).toBe(201);
    }

    const first = await get('/audit-events?limit=2', tenant.tenantAdmin.email);
    expect(first.statusCode).toBe(200);
    assertMatchesContract('listAuditEvents', first);
    expect(first.json().items).toHaveLength(2);
    expect(first.json().nextCursor).toEqual(expect.any(String));

    const second = await get(
      `/audit-events?limit=2&cursor=${first.json().nextCursor}`,
      tenant.gc.email,
    );
    expect(second.statusCode).toBe(200);
    assertMatchesContract('listAuditEvents', second);
    const seen = [...first.json().items, ...second.json().items].map(
      (event: { data: { domain: string } }) => event.data.domain,
    );
    expect(seen.slice(0, 3)).toEqual(['three.sa', 'two.sa', 'one.sa']);
  });

  it('shows the person of a deactivation and a reactivation as a PersonRef, erased once erased', async () => {
    const own = await makeTenant(t.deps, { domain: `audit-people-${randomUUID()}.sa` });
    const sara = await addUser(t.deps, own, 'Sara', 'requester');
    const itAdmin = testActor(own.tenantId, own.itAdmin.id, ['it_admin']);
    await deactivateUser(t.deps, itAdmin, sara.id);
    await reactivateUser(
      t.deps,
      testActor(own.tenantId, own.tenantAdmin.id, ['tenant_admin']),
      sara.id,
    );

    const shown = async () => {
      const res = await get('/audit-events', own.tenantAdmin.email);
      expect(res.statusCode).toBe(200);
      assertMatchesContract('listAuditEvents', res);
      return (res.json().items as { action: string; data: unknown }[]).filter((event) =>
        ['user.deactivated', 'user.reactivated'].includes(event.action),
      );
    };

    const before = await shown();
    expect(before.map((event) => event.action).sort()).toEqual([
      'user.deactivated',
      'user.reactivated',
    ]);
    for (const event of before) {
      expect(event.data).toEqual({ user: { id: sara.id, name: 'Sara', erased: false } });
    }

    await t.deps.db
      .updateTable('users')
      .set({ name: null, email: null, password_hash: null, erased_at: t.deps.now() })
      .where('id', '=', sara.id)
      .execute();

    for (const event of await shown()) {
      expect(event.data).toEqual({ user: { id: sara.id, name: null, erased: true } });
    }
  });

  it('shows the outgoing GC of gc.outgoing_ended as { user: PersonRef } and nothing else', async () => {
    const own = await makeTenant(t.deps, { domain: `audit-outgoing-${randomUUID()}.sa` });
    const khalid = await addUser(t.deps, own, 'Khalid', 'requester');
    const admin = testActor(own.tenantId, own.tenantAdmin.id, ['tenant_admin']);
    await appointGc(t.deps, admin, khalid.id);
    await endOutgoingGc(t.deps, admin);
    const stored = await t.deps.db
      .selectFrom('users')
      .select('name')
      .where('id', '=', own.gc.id)
      .executeTakeFirstOrThrow();

    const res = await get('/audit-events', own.tenantAdmin.email);

    expect(res.statusCode).toBe(200);
    assertMatchesContract('listAuditEvents', res);
    const ended = (
      res.json().items as { action: string; data: unknown; targetId: string }[]
    ).filter((event) => event.action === 'gc.outgoing_ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]?.targetId).toBe(own.gc.id);
    expect(ended[0]?.data).toEqual({ user: { id: own.gc.id, name: stored.name, erased: false } });
  });

  it('refuses a handler and an IT-Admin with 403, and no session with 401', async () => {
    const itAdmin = await addUser(t.deps, tenant, 'Routeit', 'it_admin');
    for (const email of [tenant.handlerOne.email, itAdmin.email]) {
      const res = await get('/audit-events', email);
      expect(res.statusCode).toBe(403);
      assertMatchesContract('listAuditEvents', res);
    }
    const anonymous = await get('/audit-events', null);
    expect(anonymous.statusCode).toBe(401);
    assertMatchesContract('listAuditEvents', anonymous);
  });

  it('answers 422 for a bad cursor', async () => {
    const res = await get('/audit-events?cursor=nonsense', tenant.tenantAdmin.email);
    expect(res.statusCode).toBe(422);
    assertMatchesContract('listAuditEvents', res);
  });
});

async function cookieOf(email: string) {
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: TEST_PASSWORD },
    headers: { origin: t.deps.config.APP_BASE_URL },
  });
  return `${login.cookies[0]?.name}=${login.cookies[0]?.value}`;
}
