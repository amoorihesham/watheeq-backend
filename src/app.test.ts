import { afterEach, describe, expect, it } from 'vitest';
import { testDeps } from '../test/support/deps.ts';
import { buildApp } from './app.ts';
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
