import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { useTestDeps } from '../../test/support/deps.ts';
import { makeTenant } from '../../test/support/tenant.ts';
import { buildApp } from '../app.ts';
import { login } from './commands/login.ts';
import { hashPassword } from './password.ts';

/**
 * The hook over HTTP, through stand-in routes: one that needs a session and one that does not.
 * The real routes behind it (`GET /me`, logout) are tested with their own routes.
 */
const t = useTestDeps();
let app: ReturnType<typeof buildApp>;
let tenant: Awaited<ReturnType<typeof makeTenant>>;
let sessionId: string;

beforeAll(async () => {
  app = buildApp(t.deps);
  app.get('/needs-session', (request) => ({ actor: request.actor }));
  app.post('/needs-session', (request) => ({ actor: request.actor }));
  app.post('/open', { config: { public: true } }, (request) => ({ actor: request.actor }));

  tenant = await makeTenant(t.deps, { domain: `hook-${randomUUID()}.sa` });
  await t.deps.db
    .updateTable('users')
    .set({ password_hash: await hashPassword('correct-horse-battery') })
    .where('tenant_id', '=', tenant.tenantId)
    .where('id', '=', tenant.gc.id)
    .execute();
  ({ sessionId } = await login(t.deps, {
    email: tenant.gc.email,
    password: 'correct-horse-battery',
  }));
});
afterAll(() => app.close());

const frontend = () => t.deps.config.APP_BASE_URL;
const cookie = (id: string) => `watheeq_session=${id}`;

describe('session check', () => {
  it('turns a live session cookie into the actor', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/needs-session',
      headers: { cookie: cookie(sessionId) },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().actor).toMatchObject({ tenantId: tenant.tenantId, userId: tenant.gc.id });
  });

  it.each([
    ['no cookie', {}],
    ['a cookie with an unknown ID', { cookie: cookie('not-a-session') }],
  ])('answers 401 unauthenticated for %s', async (_, headers) => {
    const res = await app.inject({ method: 'GET', url: '/needs-session', headers });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: 'unauthenticated' });
  });

  it('lets a public route through without a session, with no actor', async () => {
    const res = await app.inject({ method: 'POST', url: '/open', headers: { origin: frontend() } });

    expect(res.statusCode).toBe(200);
    expect(res.json().actor).toBeNull();
  });

  it('answers 401 before reading a body, so a logged-out bad body is not a 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/needs-session',
      headers: { origin: frontend(), 'content-type': 'application/json' },
      payload: '{not json',
    });

    expect(res.statusCode).toBe(401);
  });
});

describe('Origin check on state-changing calls', () => {
  it.each([
    ['another site', { origin: 'https://evil.example' }],
    ['no Origin at all', {}],
  ])('answers 403 origin_not_allowed for %s, even on a public route', async (_, headers) => {
    const res = await app.inject({ method: 'POST', url: '/open', headers });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'origin_not_allowed' });
  });

  it('refuses a foreign Origin even with a live session', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/needs-session',
      headers: { origin: 'https://evil.example', cookie: cookie(sessionId) },
    });

    expect(res.statusCode).toBe(403);
  });

  it('does not ask a GET for an Origin', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/needs-session',
      headers: { cookie: cookie(sessionId) },
    });

    expect(res.statusCode).toBe(200);
  });
});

describe('unknown URLs', () => {
  it('still answer 404 not_found, with no session and no Origin', async () => {
    const res = await app.inject({ method: 'POST', url: '/no-such-route' });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'not_found' });
  });
});
