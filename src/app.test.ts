import { afterEach, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, testDeps, useTestDeps } from '../test/support/deps.ts';
import { addActiveOperator, authenticatorCode } from '../test/support/operators.ts';
import { makeTenant, TEST_PASSWORD } from '../test/support/tenant.ts';
import { buildApp } from './app.ts';
import { loadContract } from './platform/contract/contract.ts';
import { fixedNow } from './platform/time/now.ts';

const t = useTestDeps();
const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

describe('injected clock', () => {
  it('routes read time from the injected now()', async () => {
    const a = buildApp(testDeps({ now: fixedNow(new Date('2030-01-01T00:00:00Z')) }));
    apps.push(a);
    a.get('/time', { config: { public: true } }, (request) => ({
      now: request.server.now().toISOString(),
    }));

    const res = await a.inject({ method: 'GET', url: '/time' });

    expect(res.json()).toEqual({ now: '2030-01-01T00:00:00.000Z' });
  });
});

const sides = [
  { prefix: '/api', contract: loadContract() },
  { prefix: '/op', contract: loadContract('operator') },
];
const webOrigin = () => new URL(t.deps.config.APP_BASE_URL).origin;
const anId = (url: string) => url.replaceAll(/:\w+/g, '00000000-0000-4000-8000-000000000000');

async function readyApp() {
  const a = buildApp(t.deps);
  apps.push(a);
  await a.ready();
  return a;
}

/** A live session on each side, as `name=value` cookies. */
async function signInBoth(a: ReturnType<typeof buildApp>) {
  const tenant = await makeTenant(t.deps);
  const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
  const cookieOf = async (url: string, payload: object) => {
    const res = await a.inject({ method: 'POST', url, payload, headers: { origin: webOrigin() } });
    const cookie = res.cookies[0];
    if (res.statusCode !== 200 || !cookie) throw new Error(`Sign-in at ${url}: ${res.statusCode}`);
    return { name: cookie.name, value: cookie.value };
  };
  return {
    tenant: await cookieOf('/api/auth/login', {
      email: tenant.gc.email,
      password: TEST_PASSWORD,
    }),
    operator: await cookieOf('/op/auth/login', {
      email: operator.email,
      password: TEST_PASSWORD,
      code: authenticatorCode(operator.secret, DEMO_INSTANT),
    }),
  };
}

describe('the two sides', () => {
  // A route registered outside its side's session hook would answer something else here.
  it.each(sides)(
    'has every built operation only under $prefix, with a session check unless public',
    async ({ prefix, contract }) => {
      const a = await readyApp();

      for (const id of contract.operationIds) {
        const { method, url, public: isPublic, planned } = contract.operation(id);
        if (planned) continue;
        const path = `${prefix}${url}`;
        expect(a.hasRoute({ method, url: path }), `${method} ${path}`).toBe(true);
        expect(a.hasRoute({ method, url }), `${method} ${url}`).toBe(false);
        if (isPublic) continue;
        const res = await a.inject({ method, url: anId(path), headers: { origin: webOrigin() } });
        expect(res.statusCode, `${method} ${path}`).toBe(401);
      }
    },
  );

  it('answers 404 for a path without a prefix, with or without an Origin', async () => {
    const a = await readyApp();

    for (const [method, url] of [
      ['GET', '/me'],
      ['POST', '/auth/login'],
    ] as const) {
      for (const headers of [{}, { origin: webOrigin() }]) {
        const res = await a.inject({ method, url, headers });
        expect(res.statusCode, `${method} ${url}`).toBe(404);
        expect(res.json()).toMatchObject({ code: 'not_found' });
      }
    }
  });

  it('refuses each side the session of the other, under either cookie name', async () => {
    const a = await readyApp();
    const { tenant, operator } = await signInBoth(a);
    const get = (url: string, name: string, value: string) =>
      a.inject({ method: 'GET', url, cookies: { [name]: value } });

    expect((await get('/api/me', tenant.name, tenant.value)).statusCode).toBe(200);
    expect((await get('/op/me', operator.name, operator.value)).statusCode).toBe(200);
    for (const [url, name, value] of [
      ['/op/me', tenant.name, tenant.value],
      ['/op/me', operator.name, tenant.value],
      ['/api/me', operator.name, operator.value],
      ['/api/me', tenant.name, operator.value],
    ] as const) {
      const res = await get(url, name, value);
      expect(res.statusCode, `${url} with ${name}`).toBe(401);
      expect(res.json()).toMatchObject({ code: 'unauthenticated' });
    }
  });

  it('answers under any Host header', async () => {
    const a = await readyApp();

    for (const host of ['evil.example', 'other.localhost', 'localhost.', '[::1]:3000']) {
      for (const url of ['/api/me', '/op/me']) {
        const res = await a.inject({ method: 'GET', url, headers: { host } });
        expect(res.statusCode, `${host} ${url}`).toBe(401);
      }
    }
  });

  // `@fastify/multipart` is registered in the `/api` scope; an operator route cannot read a file.
  it('refuses a multipart body on an operator route with 400 bad_request', async () => {
    const a = await readyApp();
    const { operator } = await signInBoth(a);

    for (const url of ['/op/auth/login', '/op/tenants']) {
      const res = await a.inject({
        method: 'POST',
        url,
        cookies: { [operator.name]: operator.value },
        headers: { origin: webOrigin(), 'content-type': 'multipart/form-data; boundary=x' },
        payload:
          '--x\r\ncontent-disposition: form-data; name="file"; filename="a.pdf"\r\n\r\n%PDF\r\n--x--\r\n',
      });

      expect(res.statusCode, url).toBe(400);
      expect(res.json()).toMatchObject({ code: 'bad_request' });
    }
  });
});

describe('the Origin check on both sides', () => {
  // A live session and a public sign-in alike: only the Origin decides, before any session check.
  it.each(sides)(
    'refuses every state-changing operation under $prefix from a missing or foreign Origin',
    async ({ prefix, contract }) => {
      const a = await readyApp();
      const { tenant, operator } = await signInBoth(a);
      const own = prefix === '/api' ? tenant : operator;
      const writes = contract.operationIds
        .map((id) => contract.operation(id))
        .filter((op) => !op.planned && op.method !== 'GET');
      expect(writes.map((op) => op.url)).toContain('/auth/login');

      for (const { method, url } of writes) {
        for (const headers of [{}, { origin: 'https://evil.example' }]) {
          for (const cookies of [{}, { [own.name]: own.value }]) {
            const res = await a.inject({ method, url: anId(`${prefix}${url}`), headers, cookies });
            expect(res.statusCode, `${method} ${prefix}${url}`).toBe(403);
            expect(res.json()).toMatchObject({ code: 'origin_not_allowed' });
          }
        }
      }
    },
  );

  it('sends no CORS headers', async () => {
    const a = await readyApp();

    const read = await a.inject({
      method: 'GET',
      url: '/api/me',
      headers: { origin: webOrigin() },
    });
    const preflight = await a.inject({
      method: 'OPTIONS',
      url: '/api/auth/login',
      headers: { origin: webOrigin(), 'access-control-request-method': 'POST' },
    });

    expect(preflight.statusCode).toBe(404);
    for (const res of [read, preflight]) {
      expect(Object.keys(res.headers).filter((h) => h.startsWith('access-control'))).toEqual([]);
    }
  });
});
