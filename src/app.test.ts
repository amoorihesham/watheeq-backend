import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from './app.ts';
import { fixedNow, systemNow } from './clock.ts';
import { HttpProblem } from './problem.ts';

const apps: ReturnType<typeof buildApp>[] = [];
function app() {
  const instance = buildApp({ now: systemNow });
  apps.push(instance);
  return instance;
}
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

describe('problem responses', () => {
  it('answers an unknown route with a 404 not_found problem', async () => {
    const res = await app().inject({ method: 'GET', url: '/no-such-route' });

    expect(res.statusCode).toBe(404);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(res.json()).toEqual({
      type: 'about:blank',
      title: 'Not Found',
      status: 404,
      detail: null,
      code: 'not_found',
      errors: [],
    });
  });

  it('answers a thrown HttpProblem with its status, code, and field errors', async () => {
    const a = app();
    a.post('/boom', () => {
      throw new HttpProblem(422, 'validation_failed', [{ field: 'email', code: 'required' }]);
    });

    const res = await a.inject({ method: 'POST', url: '/boom' });

    expect(res.statusCode).toBe(422);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(res.json()).toEqual({
      type: 'about:blank',
      title: 'Unprocessable Entity',
      status: 422,
      detail: null,
      code: 'validation_failed',
      errors: [{ field: 'email', code: 'required' }],
    });
  });

  it('answers any other thrown error with a 500 internal_error that hides the message', async () => {
    const a = app();
    a.get('/crash', () => {
      throw new Error('secret database detail');
    });

    const res = await a.inject({ method: 'GET', url: '/crash' });

    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({ status: 500, code: 'internal_error', detail: null });
    expect(res.body).not.toContain('secret');
  });

  it('keeps the 400 status of a malformed JSON body', async () => {
    const a = app();
    a.post('/echo', () => ({ ok: true }));

    const res = await a.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/json' },
      payload: '{not json',
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ status: 400, code: 'bad_request' });
  });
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

describe('request log', () => {
  it('logs the method and URL but never the caller IP or port', async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk));
        done();
      },
    });
    const a = buildApp({ now: systemNow, logger: { level: 'info', stream } });
    apps.push(a);
    a.get('/ping', () => ({ ok: true }));

    await a.inject({ method: 'GET', url: '/ping', remoteAddress: '203.0.113.9' });

    const incoming = lines.map((l) => JSON.parse(l)).find((l) => l.msg === 'incoming request');
    expect(incoming.req).toEqual({ method: 'GET', url: '/ping' });
    expect(lines.join('')).not.toContain('203.0.113.9');
  });
});
