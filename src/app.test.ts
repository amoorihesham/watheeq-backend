import { afterEach, describe, expect, it } from 'vitest';
import { testDeps } from '../test/support/deps.ts';
import { buildApp } from './app.ts';
import { loadContract } from './platform/contract/contract.ts';
import { registerOperatorScope } from './platform/http/hosts.ts';
import { fixedNow } from './platform/time/now.ts';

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

describe('host routing', () => {
  const tenantOrigin = () => testDeps().config.APP_BASE_URL;
  const operatorOrigin = () => testDeps().config.OPERATOR_APP_BASE_URL;

  function appWithOperatorRoutes() {
    const a = buildApp(testDeps());
    registerOperatorScope(
      a,
      { operatorHost: 'ops.localhost', operatorOrigin: operatorOrigin() },
      (scope) => {
        scope.get('/ops-ping', () => ({ ok: true }));
        scope.post('/ops-ping', () => ({ ok: true }));
      },
    );
    apps.push(a);
    return a;
  }

  it('matches the tenant host with a port, the form a browser sends', async () => {
    const a = appWithOperatorRoutes();

    for (const host of ['localhost:3000', 'localhost', 'LOCALHOST:3000']) {
      const res = await a.inject({ method: 'GET', url: '/api/me', headers: { host } });
      expect(res.statusCode, host).toBe(401);
    }
  });

  it('answers a tenant path on the operator host with 404 not_found', async () => {
    const a = appWithOperatorRoutes();

    // `/me` is a path of both APIs, so a path only the tenant API has stands in.
    for (const host of ['ops.localhost', 'ops.localhost:3000']) {
      const res = await a.inject({ method: 'GET', url: '/api/requests', headers: { host } });
      expect(res.statusCode, host).toBe(404);
      expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
      expect(res.json()).toMatchObject({ status: 404, code: 'not_found' });
    }
  });

  it('answers any other host with 404 for a tenant path', async () => {
    const a = appWithOperatorRoutes();

    for (const host of ['127.0.0.1:3000', 'evil.example']) {
      const res = await a.inject({ method: 'GET', url: '/api/me', headers: { host } });
      expect(res.statusCode, host).toBe(404);
    }
  });

  it('answers an operator path only on the operator host', async () => {
    const a = appWithOperatorRoutes();

    const ops = await a.inject({
      method: 'GET',
      url: '/ops-ping',
      headers: { host: 'ops.localhost:3000' },
    });
    expect(ops.statusCode).toBe(200);
    const tenant = await a.inject({
      method: 'GET',
      url: '/ops-ping',
      headers: { host: 'localhost:3000' },
    });
    expect(tenant.statusCode).toBe(404);
    expect(tenant.json()).toMatchObject({ code: 'not_found' });
  });

  it('checks the operator Origin, not the tenant one, on the operator host', async () => {
    const a = appWithOperatorRoutes();
    const post = (host: string, origin: string) =>
      a.inject({ method: 'POST', url: '/ops-ping', headers: { host, origin } });

    expect((await post('ops.localhost', operatorOrigin())).statusCode).toBe(200);
    const wrong = await post('ops.localhost', tenantOrigin());
    expect(wrong.statusCode).toBe(403);
    expect(wrong.json()).toMatchObject({ code: 'origin_not_allowed' });
  });

  it('does not let a tenant route skip the tenant checks by claiming to be an operator route', async () => {
    const a = buildApp(testDeps());
    apps.push(a);
    const claim: Record<string, unknown> = { operator: true };
    a.post('/claims-operator', { config: claim }, () => ({ ok: true }));

    const wrongOrigin = await a.inject({
      method: 'POST',
      url: '/claims-operator',
      headers: { host: 'localhost', origin: operatorOrigin() },
    });
    expect(wrongOrigin.statusCode).toBe(403);
    expect(wrongOrigin.json()).toMatchObject({ code: 'origin_not_allowed' });
    const noSession = await a.inject({
      method: 'POST',
      url: '/claims-operator',
      headers: { host: 'localhost', origin: tenantOrigin() },
    });
    expect(noSession.statusCode).toBe(401);
  });

  it('names only the operator origin in CORS on the operator host, and only the tenant one on the tenant host', async () => {
    const a = appWithOperatorRoutes();
    const get = (host: string, origin: string) =>
      a.inject({ method: 'GET', url: '/ops-ping', headers: { host, origin } });

    const ops = await get('ops.localhost', operatorOrigin());
    expect(ops.headers['access-control-allow-origin']).toBe(operatorOrigin());
    const opsWrong = await get('ops.localhost', tenantOrigin());
    // A fixed origin is always named in full; the browser refuses a page from any other.
    expect(opsWrong.headers['access-control-allow-origin']).toBe(operatorOrigin());

    const tenant = await a.inject({
      method: 'GET',
      url: '/api/me',
      headers: { host: 'localhost', origin: tenantOrigin() },
    });
    expect(tenant.headers['access-control-allow-origin']).toBe(tenantOrigin());
    const tenantWrong = await a.inject({
      method: 'GET',
      url: '/api/me',
      headers: { host: 'localhost', origin: operatorOrigin() },
    });
    expect(tenantWrong.headers['access-control-allow-origin']).toBe(tenantOrigin());
  });

  it('answers a preflight from the operator origin on the operator host', async () => {
    const a = buildApp(testDeps());
    apps.push(a);

    const res = await a.inject({
      method: 'OPTIONS',
      url: '/ops-ping',
      headers: {
        host: 'ops.localhost',
        origin: operatorOrigin(),
        'access-control-request-method': 'POST',
      },
    });

    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(operatorOrigin());
  });

  it('answers a preflight on any other host with 404 and no CORS headers', async () => {
    const a = appWithOperatorRoutes();

    for (const host of ['evil.example', '127.0.0.1:3000', 'localhost.', '[::1]:3000']) {
      const res = await a.inject({
        method: 'OPTIONS',
        url: '/api/me',
        headers: {
          host,
          origin: tenantOrigin(),
          'access-control-request-method': 'GET',
        },
      });
      expect(res.statusCode, host).toBe(404);
      expect(res.headers['access-control-allow-origin'], host).toBeUndefined();
    }
  });

  it('answers 404 for a trailing-dot host and an IPv6 literal host, failing closed', async () => {
    const a = appWithOperatorRoutes();

    for (const host of ['localhost.', 'localhost.:3000', '[::1]:3000', '[::1]']) {
      const res = await a.inject({ method: 'GET', url: '/api/me', headers: { host } });
      expect(res.statusCode, host).toBe(404);
    }
  });

  it('names the origin only, not the whole URL, when a base URL has a path or a trailing slash', async () => {
    const base = testDeps().config;
    const a = buildApp(
      testDeps({
        config: {
          ...base,
          APP_BASE_URL: `${base.APP_BASE_URL}/`,
          OPERATOR_APP_BASE_URL: `${base.OPERATOR_APP_BASE_URL}/app`,
        },
      }),
    );
    apps.push(a);

    const tenant = await a.inject({
      method: 'GET',
      url: '/api/me',
      headers: { host: 'localhost', origin: tenantOrigin() },
    });
    expect(tenant.headers['access-control-allow-origin']).toBe(tenantOrigin());
    const ops = await a.inject({
      method: 'OPTIONS',
      url: '/ops-ping',
      headers: {
        host: 'ops.localhost',
        origin: operatorOrigin(),
        'access-control-request-method': 'GET',
      },
    });
    expect(ops.headers['access-control-allow-origin']).toBe(operatorOrigin());
  });
});

describe('path prefixes', () => {
  const { config } = testDeps();
  const tenant = {
    prefix: '/api',
    host: config.API_HOST,
    otherHost: config.OPERATOR_API_HOST,
    origin: config.APP_BASE_URL,
    contract: loadContract(),
  };
  const operator = {
    prefix: '/op',
    host: config.OPERATOR_API_HOST,
    otherHost: config.API_HOST,
    origin: config.OPERATOR_APP_BASE_URL,
    contract: loadContract('operator'),
  };

  async function readyApp() {
    const a = buildApp(testDeps());
    apps.push(a);
    await a.ready();
    return a;
  }

  it.each([tenant, operator])(
    'answers 401 without a session on $prefix/me and /me, and 404 for $prefix/me on the other host',
    async ({ prefix, host, otherHost }) => {
      const a = await readyApp();

      for (const url of [`${prefix}/me`, '/me']) {
        const res = await a.inject({ method: 'GET', url, headers: { host } });
        expect(res.statusCode, url).toBe(401);
        expect(res.json()).toMatchObject({ code: 'unauthenticated' });
      }
      const wrongHost = await a.inject({
        method: 'GET',
        url: `${prefix}/me`,
        headers: { host: otherHost },
      });
      expect(wrongHost.statusCode).toBe(404);
    },
  );

  // A route registered outside its side's session hook would answer something else here.
  it.each([tenant, operator])(
    'has every built operation bare and under $prefix, with a session check unless public',
    async ({ prefix, host, origin, contract }) => {
      const a = await readyApp();

      for (const id of contract.operationIds) {
        const { method, url, public: isPublic, planned } = contract.operation(id);
        if (planned) continue;
        for (const path of [url, `${prefix}${url}`]) {
          const route = { method, url: path, constraints: { apiHost: host } };
          expect(a.hasRoute(route), `${method} ${path}`).toBe(true);
          if (isPublic) continue;
          const res = await a.inject({
            method,
            url: path.replaceAll(/:\w+/g, '00000000-0000-4000-8000-000000000000'),
            headers: { host, origin },
          });
          expect(res.statusCode, `${method} ${path}`).toBe(401);
        }
      }
    },
  );

  // Sign-in is public, so only the Origin check can refuse it.
  it.each([tenant, operator])(
    'refuses a sign-in under $prefix from a foreign Origin',
    async ({ prefix, host }) => {
      const a = await readyApp();

      const res = await a.inject({
        method: 'POST',
        url: `${prefix}/auth/login`,
        headers: { host, origin: 'https://evil.example' },
        payload: {},
      });

      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: 'origin_not_allowed' });
    },
  );
});
