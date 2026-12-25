import type { RouteOptions } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
