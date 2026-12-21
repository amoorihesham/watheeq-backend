import { afterEach, describe, expect, it } from 'vitest';
import { testDeps } from '../../../test/support/deps.ts';
import { createHttpApp } from './http-app.ts';

const apps: ReturnType<typeof createHttpApp>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

describe('a route with no host constraint', () => {
  it('answers on no host', async () => {
    const a = createHttpApp(testDeps());
    apps.push(a);
    a.get('/loose', () => ({ ok: true }));

    for (const host of ['localhost', 'ops.localhost', 'evil.example']) {
      const res = await a.inject({ method: 'GET', url: '/loose', headers: { host } });
      expect(res.statusCode, host).toBe(404);
    }
  });
});
