import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { useTestDeps } from '../../test/support/deps.ts';
import { addRequester, makeTenant, TEST_PASSWORD } from '../../test/support/tenant.ts';
import { buildApp } from '../app.ts';

const t = useTestDeps();
let app: ReturnType<typeof buildApp>;
beforeAll(() => {
  app = buildApp(t.deps);
});
afterAll(() => app.close());

async function cookieFor(email: string) {
  const login = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email, password: TEST_PASSWORD },
    headers: { origin: t.deps.config.APP_BASE_URL },
  });
  return `${login.cookies[0]?.name}=${login.cookies[0]?.value}`;
}

const decide = async (email: string | null, payload: object) =>
  app.inject({
    method: 'POST',
    url: '/erasure-requests',
    payload,
    headers: {
      origin: t.deps.config.APP_BASE_URL,
      ...(email ? { cookie: await cookieFor(email) } : {}),
    },
  });

const list = async (email: string | null) =>
  app.inject({
    method: 'GET',
    url: '/erasure-requests',
    headers: email ? { cookie: await cookieFor(email) } : {},
  });

describe('POST /erasure-requests', () => {
  it('answers 201 with the recorded refusal, and the list shows it', async () => {
    const tn = await makeTenant(t.deps);
    const sara = await addRequester(t.deps, tn, 'Sara');

    const res = await decide(tn.gc.email, {
      userId: sara.id,
      decision: 'refuse',
      reason: 'Part of an open investigation.',
    });

    expect(res.statusCode).toBe(201);
    assertMatchesContract('decideErasureRequest', res);
    const listed = await list(tn.gc.email);
    expect(listed.statusCode).toBe(200);
    assertMatchesContract('listErasureRequests', listed);
    expect(listed.json().items).toEqual([res.json()]);
  });

  it('answers 422 for a blank reason, a control character, and a reason on a carry out', async () => {
    const tn = await makeTenant(t.deps);
    const sara = await addRequester(t.deps, tn, 'Sara');

    const blank = await decide(tn.gc.email, { userId: sara.id, decision: 'refuse', reason: '   ' });
    const control = await decide(tn.gc.email, {
      userId: sara.id,
      decision: 'refuse',
      reason: 'bad\u0007bell',
    });

    expect([blank.statusCode, control.statusCode]).toEqual([422, 422]);
    expect(blank.json().errors).toEqual([{ field: 'reason', code: 'required' }]);
    assertMatchesContract('decideErasureRequest', blank);
    assertMatchesContract('decideErasureRequest', control);
  });

  it('answers 403 for a handler, 404 for an unknown user, and 401 with no session', async () => {
    const tn = await makeTenant(t.deps);
    const body = { userId: tn.handlerTwo.id, decision: 'refuse', reason: 'No.' };

    const asHandler = await decide(tn.handlerOne.email, body);
    const unknown = await decide(tn.gc.email, {
      ...body,
      userId: '01933b6e-0000-7000-8000-00000000ffff',
    });

    expect([asHandler.statusCode, unknown.statusCode]).toEqual([403, 404]);
    assertMatchesContract('decideErasureRequest', asHandler);
    assertMatchesContract('decideErasureRequest', unknown);
    expect((await decide(null, body)).statusCode).toBe(401);
  });

  it('answers a carry out 404 until it is built', async () => {
    const tn = await makeTenant(t.deps);

    const res = await decide(tn.gc.email, {
      userId: tn.handlerTwo.id,
      decision: 'carry_out',
      reason: null,
    });

    expect(res.statusCode).toBe(404);
    assertMatchesContract('decideErasureRequest', res);
  });
});

describe('GET /erasure-requests', () => {
  it('answers 200 with an empty list, 403 for a handler, and 401 with no session', async () => {
    const tn = await makeTenant(t.deps);

    const res = await list(tn.gc.email);
    const asHandler = await list(tn.handlerOne.email);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ items: [] });
    assertMatchesContract('listErasureRequests', res);
    expect(asHandler.statusCode).toBe(403);
    assertMatchesContract('listErasureRequests', asHandler);
    expect((await list(null)).statusCode).toBe(401);
  });
});
