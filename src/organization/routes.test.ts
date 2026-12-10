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
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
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

describe('calendar routes', () => {
  const week = {
    timezone: 'Asia/Riyadh',
    workDays: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'],
    workingHours: { start: '08:00', end: '17:00' },
  };

  it('reads and changes the calendar as the Tenant-Admin, each reply valid to the contract', async () => {
    const own = await makeTenant(t.deps);

    const read = await call('GET', '/calendar', own.tenantAdmin.email);
    expect(read.statusCode).toBe(200);
    expect(read.json()).toEqual(week);
    assertMatchesContract('getCalendar', read);

    const changed = {
      ...week,
      workDays: ['sunday', 'monday'],
      workingHours: { start: '09:00', end: '15:00' },
    };
    const put = await call('PUT', '/calendar', own.tenantAdmin.email, changed);
    expect(put.statusCode).toBe(200);
    expect(put.json()).toEqual(changed);
    assertMatchesContract('updateCalendar', put);
    expect((await call('GET', '/calendar', own.tenantAdmin.email)).json()).toEqual(changed);
  });

  it('answers 422 with the field code', async () => {
    const own = await makeTenant(t.deps);

    const res = await call('PUT', '/calendar', own.tenantAdmin.email, {
      ...week,
      timezone: 'Mars/Olympus',
    });

    expect(res.statusCode).toBe(422);
    expect(res.json().errors).toEqual([{ field: 'timezone', code: 'invalid_value' }]);
    assertMatchesContract('updateCalendar', res);
  });

  it('answers 403 to the GC and 401 without a session', async () => {
    const gc = await call('GET', '/calendar', tenant.gc.email);
    expect(gc.statusCode).toBe(403);
    assertMatchesContract('getCalendar', gc);
    const put = await call('PUT', '/calendar', tenant.gc.email, week);
    expect(put.statusCode).toBe(403);
    assertMatchesContract('updateCalendar', put);

    const anon = await call('GET', '/calendar', null);
    expect(anon.statusCode).toBe(401);
    assertMatchesContract('getCalendar', anon);
  });
});
