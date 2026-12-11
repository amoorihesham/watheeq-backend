import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { useTestDeps } from '../../test/support/deps.ts';
import { addUser, makeTenant, TEST_PASSWORD } from '../../test/support/tenant.ts';
import { buildApp } from '../app.ts';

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
      url: '/auth/login',
      payload: { email, password: TEST_PASSWORD },
      headers: { origin: t.deps.config.APP_BASE_URL },
    });
    cookie = `${login.cookies[0]?.name}=${login.cookies[0]?.value}`;
  }
  return app.inject({
    method: 'GET',
    url,
    headers: { origin: t.deps.config.APP_BASE_URL, ...(cookie ? { cookie } : {}) },
  });
}

describe('GET /audit-events', () => {
  it('pages the record for the Tenant-Admin and the GC, each reply valid to the contract', async () => {
    const domains = ['one.sa', 'two.sa', 'three.sa'];
    for (const domain of domains) {
      const added = await app.inject({
        method: 'POST',
        url: '/email-domains',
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
    url: '/auth/login',
    payload: { email, password: TEST_PASSWORD },
    headers: { origin: t.deps.config.APP_BASE_URL },
  });
  return `${login.cookies[0]?.name}=${login.cookies[0]?.value}`;
}
