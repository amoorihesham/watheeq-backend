import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { useTestDeps } from '../../test/support/deps.ts';
import { addRequester, makeTenant, TEST_PASSWORD } from '../../test/support/tenant.ts';
import { buildApp } from '../app.ts';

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
    url: '/auth/login',
    payload: { email, password: TEST_PASSWORD },
    headers: { origin: t.deps.config.APP_BASE_URL },
  });
  const session = login.cookies[0];
  return `${session?.name}=${session?.value}`;
}

const list = async (query: string, email: string | null) =>
  app.inject({
    method: 'GET',
    url: `/users${query}`,
    headers: email ? { cookie: await cookieFor(email) } : {},
  });

describe('GET /users', () => {
  it("gives the GC's handler picker the two handlers and the GC, not the requester", async () => {
    const res = await list('?assignable=true', tenant.gc.email);

    expect(res.statusCode).toBe(200);
    const ids = res.json().items.map((item: { id: string }) => item.id);
    expect(ids).toEqual([tenant.gc.id, tenant.handlerOne.id, tenant.handlerTwo.id]);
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
      url: `/users/${id}`,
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
