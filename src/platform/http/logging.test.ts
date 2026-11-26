import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { testDeps } from '../../../test/support/deps.ts';
import { buildApp } from '../../app.ts';
import { Refusal } from '../../core/refusal.ts';

const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

function loggedApp() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, done) {
      lines.push(String(chunk));
      done();
    },
  });
  const app = buildApp(testDeps(), { logger: { level: 'info', stream } });
  apps.push(app);
  return { app, lines, entries: () => lines.map((l) => JSON.parse(l)) };
}

describe('request log', () => {
  it('logs the method and URL but never the caller IP or port', async () => {
    const { app, lines, entries } = loggedApp();
    app.get('/ping', { config: { public: true } }, () => ({ ok: true }));

    await app.inject({ method: 'GET', url: '/ping', remoteAddress: '203.0.113.9' });

    const incoming = entries().find((l) => l.msg === 'incoming request');
    expect(incoming.req).toEqual({ method: 'GET', url: '/ping' });
    expect(lines.join('')).not.toContain('203.0.113.9');
  });

  it('logs the path without its query string, which can carry an email or a name', async () => {
    const { app, lines, entries } = loggedApp();
    app.get('/lookup', { config: { public: true } }, () => ({ ok: true }));

    await app.inject({ method: 'GET', url: '/lookup?email=khalid%40acme.sa&q=Khalid' });

    const incoming = entries().find((l) => l.msg === 'incoming request');
    expect(incoming.req).toEqual({ method: 'GET', url: '/lookup' });
    expect(lines.join('')).not.toMatch(/khalid/i);
  });

  it('logs a refusal at info with its kind and code, without a stack', async () => {
    const { app, entries } = loggedApp();
    app.get('/refuse', { config: { public: true } }, () => {
      throw new Refusal('conflict', 'not_in_triage');
    });

    await app.inject({ method: 'GET', url: '/refuse' });

    const refused = entries().find((l) => l.msg === 'refused');
    expect(refused).toMatchObject({ level: 30, kind: 'conflict', code: 'not_in_triage' });
    expect(refused.err).toBeUndefined();
  });
});

describe('error log', () => {
  it('never logs a Postgres error detail, which carries row values', async () => {
    const { app, lines, entries } = loggedApp();
    app.get('/boom', { config: { public: true } }, () => {
      throw Object.assign(new Error('duplicate key value violates unique constraint'), {
        code: '23505',
        detail: 'Key (email)=(someone@acme.sa) already exists.',
      });
    });

    await app.inject({ method: 'GET', url: '/boom' });

    const unhandled = entries().find((l) => l.msg === 'unhandled error');
    expect(unhandled.err).toMatchObject({ code: '23505' });
    expect(lines.join('')).not.toContain('someone@acme.sa');
  });
});
