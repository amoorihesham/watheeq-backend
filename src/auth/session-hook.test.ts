import { randomUUID } from 'node:crypto';
import cookiePlugin from '@fastify/cookie';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { useTestDeps } from '../../test/support/deps.ts';
import { makeTenant, TEST_PASSWORD } from '../../test/support/tenant.ts';
import { createHttpApp } from '../platform/http/http-app.ts';
import { login } from './commands/login.ts';
import { registerSessionHook } from './session-hook.ts';

/**
 * The hook over HTTP, through stand-in routes: one that needs a session and one that does not.
 * The real routes behind it (`GET /me`, logout) are tested with their own routes.
 */
const t = useTestDeps();
let app: ReturnType<typeof createHttpApp>;
let tenant: Awaited<ReturnType<typeof makeTenant>>;
let sessionId: string;

beforeAll(async () => {
  app = createHttpApp(t.deps);
  app.register(cookiePlugin);
  app.register(async (scope) => {
    registerSessionHook(scope, t.deps);
    scope.get('/needs-session', (request) => ({ actor: request.actor }));
    scope.post('/needs-session', (request) => ({ actor: request.actor }));
    scope.post('/open', { config: { public: true } }, (request) => ({ actor: request.actor }));
  });

  tenant = await makeTenant(t.deps, { domain: `hook-${randomUUID()}.sa` });
  ({ sessionId } = await login(t.deps, {
    email: tenant.gc.email,
    password: TEST_PASSWORD,
    ip: '127.0.0.1',
  }));
});
afterAll(() => app.close());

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
    const res = await app.inject({ method: 'POST', url: '/open' });

    expect(res.statusCode).toBe(200);
    expect(res.json().actor).toBeNull();
  });

  it('answers 401 before reading a body, so a logged-out bad body is not a 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/needs-session',
      headers: { 'content-type': 'application/json' },
      payload: '{not json',
    });

    expect(res.statusCode).toBe(401);
  });
});
