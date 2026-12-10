import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { useTestDeps } from '../../test/support/deps.ts';
import { makeTenant, TEST_PASSWORD } from '../../test/support/tenant.ts';
import { buildApp } from '../app.ts';

const t = useTestDeps();
let app: ReturnType<typeof buildApp>;
let tenant: Awaited<ReturnType<typeof makeTenant>>;

beforeAll(async () => {
  app = buildApp(t.deps);
  tenant = await makeTenant(t.deps, { domain: `org-routes-${randomUUID()}.sa` });
});
afterAll(() => app.close());

async function cookieFor(email: string) {
  const login = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email, password: TEST_PASSWORD },
    headers: { origin: t.deps.config.APP_BASE_URL },
  });
  const session = login.cookies[0];
  return `${session?.name}=${session?.value}`;
}

async function call(
  method: 'GET' | 'POST' | 'DELETE',
  url: string,
  email: string | null,
  payload?: object,
) {
  return app.inject({
    method,
    url,
    ...(payload ? { payload } : {}),
    headers: {
      origin: t.deps.config.APP_BASE_URL,
      ...(email ? { cookie: await cookieFor(email) } : {}),
    },
  });
}

describe('email domain routes', () => {
  it('adds, lists, and removes a domain as the Tenant-Admin, each reply valid to the contract', async () => {
    const domain = `routes-${randomUUID()}.sa`;

    const added = await call('POST', '/email-domains', tenant.tenantAdmin.email, { domain });
    expect(added.statusCode).toBe(201);
    expect(added.json()).toEqual({
      id: expect.any(String),
      domain,
      createdAt: t.deps.now().toISOString(),
    });
    assertMatchesContract('addEmailDomain', added);

    const listed = await call('GET', '/email-domains', tenant.tenantAdmin.email);
    expect(listed.statusCode).toBe(200);
    expect(listed.json().items.map((item: { domain: string }) => item.domain)).toContain(domain);
    assertMatchesContract('listEmailDomains', listed);

    const removed = await call(
      'DELETE',
      `/email-domains/${added.json().id}`,
      tenant.tenantAdmin.email,
    );
    expect(removed.statusCode).toBe(204);
    assertMatchesContract('removeEmailDomain', removed);
    const again = await call(
      'DELETE',
      `/email-domains/${added.json().id}`,
      tenant.tenantAdmin.email,
    );
    expect(again.statusCode).toBe(404);
    assertMatchesContract('removeEmailDomain', again);
  });

  it('answers 422 with the field code for a bad or public domain', async () => {
    const bad = await call('POST', '/email-domains', tenant.tenantAdmin.email, { domain: 'acme' });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().errors).toEqual([{ field: 'domain', code: 'invalid_value' }]);
    assertMatchesContract('addEmailDomain', bad);

    const gmail = await call('POST', '/email-domains', tenant.tenantAdmin.email, {
      domain: 'gmail.com',
    });
    expect(gmail.statusCode).toBe(422);
    expect(gmail.json().errors).toEqual([{ field: 'domain', code: 'public_email_domain' }]);
    assertMatchesContract('addEmailDomain', gmail);
  });

  it('answers 409 domain_taken for a registered domain', async () => {
    const res = await call('POST', '/email-domains', tenant.tenantAdmin.email, {
      domain: tenant.domain,
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('domain_taken');
    assertMatchesContract('addEmailDomain', res);
  });

  it('answers 401 without a session', async () => {
    const res = await call('GET', '/email-domains', null);

    expect(res.statusCode).toBe(401);
    assertMatchesContract('listEmailDomains', res);
  });

  it.each([
    ['a GC', () => tenant.gc.email],
    ['a handler', () => tenant.handlerOne.email],
  ])('answers 403 forbidden to %s on all three operations', async (_who, email) => {
    const domain = `denied-${randomUUID()}.sa`;
    const own = await call('POST', '/email-domains', tenant.tenantAdmin.email, { domain });

    const list = await call('GET', '/email-domains', email());
    const add = await call('POST', '/email-domains', email(), { domain: `x-${domain}` });
    const remove = await call('DELETE', `/email-domains/${own.json().id}`, email());

    for (const [operationId, res] of [
      ['listEmailDomains', list],
      ['addEmailDomain', add],
      ['removeEmailDomain', remove],
    ] as const) {
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('forbidden');
      assertMatchesContract(operationId, res);
    }
  });
});
