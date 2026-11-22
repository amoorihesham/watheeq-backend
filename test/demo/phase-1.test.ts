import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEMO_PASSWORD } from '../../src/scripts/demo-tenant.ts';
import { createSweep } from '../../src/sweep/sweep.ts';
import { assertMatchesContract } from '../support/contract-response.ts';
import { DEMO_INSTANT, localEnv, useTestDeps } from '../support/deps.ts';
import { clearMailTo, mailTo } from '../support/mailpit.ts';

/**
 * The phase 1 exit demos (phase-1.md), run as the owner would run them: `pnpm seed:demo`, then
 * `pnpm start` with the clock pinned, both as real processes on this file's own database, and
 * every step over HTTP with nothing but `fetch`. Only the email send is driven from here: the
 * server's sweep passes once at start and then every 60 seconds, so the test runs that same pass
 * once instead of waiting up to a minute.
 */
const PINNED = '2026-11-08T10:00:00+03:00'; // Sunday, 10:00 Riyadh
const t = useTestDeps();
let server: ChildProcess;
let base: string;
let serverLog = '';

/** A port nobody is listening on right now, so parallel test files never collide. */
async function freePort(): Promise<number> {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  probe.close();
  if (typeof address !== 'object' || address === null) throw new Error('No port');
  return address.port;
}

/** The env a developer's `.env` would hold, on this file's database, with the clock pinned. */
function demoEnv(port: number) {
  return {
    PATH: process.env.PATH,
    ...localEnv,
    NODE_ENV: 'test',
    DATABASE_URL: t.url,
    PORT: String(port),
    WATHEEQ_NOW: PINNED,
  };
}

beforeAll(async () => {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;

  await promisify(execFile)(process.execPath, ['src/scripts/seed-demo.ts'], {
    env: demoEnv(port),
  });

  server = spawn(process.execPath, ['src/server.ts'], { env: demoEnv(port) });
  server.stdout?.on('data', (chunk) => {
    serverLog += chunk;
  });
  server.stderr?.on('data', (chunk) => {
    serverLog += chunk;
  });
  // Ready once Fastify logs that it listens; an early exit fails the file with the server's own words.
  await new Promise<void>((resolve, reject) => {
    server.stdout?.on('data', () => {
      if (serverLog.includes('Server listening')) resolve();
    });
    server.once('exit', (code) => reject(new Error(`server exited (${code}):\n${serverLog}`)));
  });
}, 30_000);

afterAll(async () => {
  // SIGTERM runs the server's own shutdown, so its pool is closed before the database is dropped.
  if (server && server.exitCode === null) {
    server.kill('SIGTERM');
    await once(server, 'exit');
  }
});

/** A browser on the frontend's page: its Origin on every call, and the session cookie it was given. */
function browser() {
  let cookie: string | undefined;
  async function call(operationId: string, path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    headers.set('origin', localEnv.APP_BASE_URL);
    if (cookie) headers.set('cookie', cookie);
    const res = await fetch(`${base}${path}`, { ...init, headers });
    const session = res.headers
      .getSetCookie()
      .find((c) => c.startsWith('watheeq_session='))
      ?.split(';')[0];
    if (session) cookie = session;
    const body = await res.text();
    assertMatchesContract(operationId, {
      statusCode: res.status,
      headers: Object.fromEntries(res.headers),
      body,
    });
    return { status: res.status, json: () => JSON.parse(body) };
  }
  const json = (method: string, payload: object): RequestInit => ({
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { call, json };
}

describe('phase 1 exit demos, against a running server with the clock pinned', () => {
  it('pins the server clock to Sunday 2026-11-08 10:00 Riyadh', () => {
    expect(new Date(PINNED)).toEqual(DEMO_INSTANT);
    expect(serverLog).toContain('clock pinned by WATHEEQ_NOW');
  });

  it('a new requester on acme.sa signs up, verifies, uploads a PDF, and submits an urgent contract_review the GC sees due at 12:00', async () => {
    const requester = browser();
    const email = `sara-${randomUUID()}@acme.sa`;
    await clearMailTo(email);

    const signup = await requester.call(
      'signup',
      '/auth/signup',
      requester.json('POST', {
        email,
        name: 'Sara Al-Qahtani',
        password: 'correct-horse-battery',
        locale: 'en',
      }),
    );
    expect(signup.status).toBe(202);

    await createSweep(t.deps, { log: { info: () => {}, error: () => {} } }).tick();
    const [message] = await mailTo(email);
    const link = new URL(message?.text.match(/https?:\/\/\S+/)?.[0] ?? '');
    expect(`${link.origin}${link.pathname}`).toBe(`${localEnv.APP_BASE_URL}/verify-email`);

    const verify = await requester.call(
      'verifyEmail',
      '/auth/verify-email',
      requester.json('POST', { token: link.searchParams.get('token') }),
    );
    expect(verify.status).toBe(204);

    const login = await requester.call(
      'login',
      '/auth/login',
      requester.json('POST', { email, password: 'correct-horse-battery' }),
    );
    expect(login.status).toBe(200);

    const form = new FormData();
    const pdf = new Blob([`%PDF-1.7\n${'NDA text '.repeat(200)}\n%%EOF\n`], {
      type: 'application/pdf',
    });
    form.append('file', pdf, 'NDA - Gulf Logistics.pdf');
    const upload = await requester.call('uploadAttachment', '/attachments', {
      method: 'POST',
      body: form,
    });
    expect(upload.status).toBe(201);

    const submit = await requester.call(
      'createRequest',
      '/requests',
      requester.json('POST', {
        serviceType: 'contract_review',
        priority: 'urgent',
        urgentReason: 'Supplier signs on Thursday.',
        subject: 'NDA with Gulf Logistics',
        description: 'Please review the attached NDA before we sign.',
        attachmentIds: [upload.json().id],
        onBehalfOf: null,
        acceptNow: null,
      }),
    );
    expect(submit.status).toBe(201);
    expect(submit.json().submittedAt).toBe('2026-11-08T07:00:00.000Z');

    const gc = browser();
    const gcLogin = await gc.call(
      'login',
      '/auth/login',
      gc.json('POST', { email: 'gc@acme.sa', password: DEMO_PASSWORD }),
    );
    expect(gcLogin.status).toBe(200);

    const triage = await gc.call('listRequests', '/requests?queue=triage');
    expect(triage.status).toBe(200);
    const seen = triage.json().items.find((i: { id: string }) => i.id === submit.json().id);
    expect(seen).toMatchObject({
      reference: submit.json().reference,
      serviceType: 'contract_review',
      priority: 'urgent',
      clock: { kind: 'notice', deadlineAt: '2026-11-08T09:00:00.000Z' }, // 12:00 Riyadh
    });
  });

  it('a sign-up on gmail.com is refused with domain_not_registered', async () => {
    const stranger = browser();

    const res = await stranger.call(
      'signup',
      '/auth/signup',
      stranger.json('POST', {
        email: `sara-${randomUUID()}@gmail.com`,
        name: 'Sara',
        password: 'correct-horse-battery',
        locale: 'ar',
      }),
    );

    expect(res.status).toBe(422);
    expect(res.json().errors).toEqual([{ field: 'email', code: 'domain_not_registered' }]);
  });
});
