import type { RouteOptions } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadContract } from '../src/platform/contract/contract.ts';
import { testDeps } from './support/deps.ts';

// Collects every route of the app as it is added, with its full path, the prefix included.
const routes: RouteOptions[] = [];
vi.mock('../src/platform/http/http-app.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/platform/http/http-app.ts')>();
  return {
    ...original,
    createHttpApp: (...args: Parameters<typeof original.createHttpApp>) => {
      const app = original.createHttpApp(...args);
      app.addHook('onRoute', (route) => {
        routes.push(route);
      });
      return app;
    },
  };
});

const { buildApp } = await import('../src/app.ts');

/** Written by hand, so a route or a contract operation that turns public fails here. */
const PUBLIC_ROUTES = [
  'POST /api/auth/signup',
  'POST /api/auth/accept-invite',
  'POST /api/auth/verify-email',
  'POST /api/auth/resend-verification',
  'POST /api/auth/login',
  'POST /api/auth/password-reset/request',
  'POST /api/auth/password-reset/confirm',
  'POST /op/auth/enrol/start',
  'POST /op/auth/enrol/finish',
  'POST /op/auth/login',
];

/** One entry per method and URL, without the `HEAD` route Fastify adds beside each `GET`. */
function collectedRoutes() {
  const all = routes.flatMap((route) =>
    [route.method].flat().map((method) => ({
      method: String(method),
      url: route.url,
      public: route.config?.public === true,
    })),
  );
  const gets = new Set(all.filter((r) => r.method === 'GET').map((r) => `${r.url} ${r.public}`));
  return all.filter((r) => r.method !== 'HEAD' || !gets.has(`${r.url} ${r.public}`));
}

const nameOf = (route: { method: string; url: string }) => `${route.method} ${route.url}`;

function builtContractRoutes() {
  const sides = [
    ['/api', loadContract()],
    ['/op', loadContract('operator')],
  ] as const;
  return sides.flatMap(([prefix, contract]) =>
    contract.operationIds
      .map((id) => contract.operation(id))
      .filter((operation) => !operation.planned)
      .map(({ method, url }) => nameOf({ method, url: `${prefix}${url}` })),
  );
}

/**
 * ADR 0018: the path picks the side, and each side's session check lives in its prefixed scope. A
 * route added outside both scopes would have no session check, and fails here.
 */
describe('route prefixes', () => {
  let app: ReturnType<typeof buildApp>;
  beforeAll(async () => {
    app = buildApp(testDeps());
    await app.ready();
  });
  afterAll(() => app.close());

  it('starts every route of the app with /api/ or /op/', () => {
    expect(routes.length).toBeGreaterThan(0);
    for (const route of routes) {
      expect(route.url, `${route.method} ${route.url}`).toMatch(/^\/(api|op)\//);
    }
  });

  it('has exactly the built operations of the two contracts, each under its side', () => {
    expect(collectedRoutes().map(nameOf).sort()).toEqual(builtContractRoutes().sort());
  });

  it('makes public only the routes listed by hand', () => {
    const open = collectedRoutes().filter((r) => r.public);
    expect(open.map(nameOf).sort()).toEqual([...PUBLIC_ROUTES].sort());
  });

  // A prefix alone does not prove the scope: a route written as `/api/x` outside it has no hook.
  it('answers 401 without a session on every route not marked public', async () => {
    for (const route of routes.filter((r) => !r.config?.public)) {
      for (const method of [route.method].flat()) {
        const res = await app.inject({
          method: method as 'GET',
          url: route.url.replaceAll(/:\w+/g, '00000000-0000-4000-8000-000000000000'),
          headers: { origin: testDeps().config.APP_BASE_URL },
        });
        expect(res.statusCode, `${method} ${route.url}`).toBe(401);
      }
    }
  });
});
