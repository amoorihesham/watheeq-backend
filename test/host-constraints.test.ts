import type { RouteOptions } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { testDeps } from './support/deps.ts';

// Collects every route as it is added, before the host hooks have touched it; the objects are
// shared, so what is read after `ready()` is what the router was given.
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

/** ADR 0014: no route answers on every host. A route added outside the host hooks fails here. */
describe('host constraints', () => {
  const deps = testDeps();
  let app: ReturnType<typeof buildApp>;
  beforeAll(async () => {
    app = buildApp(deps);
    await app.ready();
  });
  afterAll(() => app.close());

  it('puts every route of the app on the tenant host or the operator host', () => {
    const hosts = [deps.config.API_HOST, deps.config.OPERATOR_API_HOST];
    expect(routes.length).toBeGreaterThan(0);
    for (const route of routes) {
      expect(hosts, `${route.method} ${route.url}`).toContain(route.constraints?.apiHost);
    }
  });
});
