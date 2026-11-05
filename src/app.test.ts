import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from './app.ts';
import { fixedNow } from './platform/time/now.ts';

const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

describe('injected clock', () => {
  it('routes read time from the injected now()', async () => {
    const a = buildApp({ now: fixedNow(new Date('2026-11-08T07:00:00Z')) });
    apps.push(a);
    a.get('/time', (request) => ({ now: request.server.now().toISOString() }));

    const res = await a.inject({ method: 'GET', url: '/time' });

    expect(res.json()).toEqual({ now: '2026-11-08T07:00:00.000Z' });
  });
});
