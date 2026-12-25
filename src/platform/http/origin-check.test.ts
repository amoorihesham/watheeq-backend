import { afterEach, describe, expect, it } from 'vitest';
import { testDeps } from '../../../test/support/deps.ts';
import { createHttpApp } from './http-app.ts';
import { registerOriginCheck } from './origin-check.ts';

const apps: ReturnType<typeof createHttpApp>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

const METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;
const origin = () => new URL(testDeps().config.APP_BASE_URL).origin;

function appWith(baseUrl = testDeps().config.APP_BASE_URL) {
  const a = createHttpApp(testDeps());
  apps.push(a);
  registerOriginCheck(a, { APP_BASE_URL: baseUrl });
  a.route({ method: ['GET', ...METHODS], url: '/open', handler: () => ({ ok: true }) });
  // A child scope, as the app's two sides are.
  a.register(
    async (scope) => {
      scope.post('/open', () => ({ ok: true }));
    },
    { prefix: '/scope' },
  );
  return a;
}

describe('the Origin check', () => {
  it.each([
    ['a foreign Origin', { origin: 'https://evil.example' }],
    ['no Origin at all', {}],
    ['the Origin "null"', { origin: 'null' }],
  ])('refuses every state-changing method with %s', async (_, headers) => {
    const a = appWith();

    for (const method of METHODS) {
      for (const url of method === 'POST' ? ['/open', '/scope/open'] : ['/open']) {
        const res = await a.inject({ method, url, headers });
        expect(res.statusCode, `${method} ${url}`).toBe(403);
        expect(res.json()).toMatchObject({ code: 'origin_not_allowed' });
      }
    }
  });

  it('lets the web app change state', async () => {
    const a = appWith();

    for (const method of METHODS) {
      const res = await a.inject({ method, url: '/open', headers: { origin: origin() } });
      expect(res.statusCode, method).toBe(200);
    }
  });

  it('does not ask a GET or a HEAD for an Origin', async () => {
    const a = appWith();

    for (const method of ['GET', 'HEAD'] as const) {
      expect((await a.inject({ method, url: '/open' })).statusCode, method).toBe(200);
    }
  });

  it('leaves an unknown URL at 404 not_found', async () => {
    const a = appWith();

    const res = await a.inject({ method: 'POST', url: '/no-such-route' });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'not_found' });
  });

  it('compares the origin only, so a base URL with a path or a trailing slash works', async () => {
    for (const baseUrl of [`${origin()}/`, `${origin()}/app/`]) {
      const a = appWith(baseUrl);

      const res = await a.inject({ method: 'POST', url: '/open', headers: { origin: origin() } });

      expect(res.statusCode, baseUrl).toBe(200);
    }
  });
});
