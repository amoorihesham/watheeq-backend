import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { useTestDeps } from '../../test/support/deps.ts';
import { submitRequest } from '../../test/support/requests.ts';
import { addRequester, makeTenant, TEST_PASSWORD } from '../../test/support/tenant.ts';
import { buildApp } from '../app.ts';

const t = useTestDeps();
let app: ReturnType<typeof buildApp>;
let tenant: Awaited<ReturnType<typeof makeTenant>>;

beforeAll(async () => {
  app = buildApp(t.deps);
  tenant = await makeTenant(t.deps, { domain: `oversight-${randomUUID()}.sa` });
  await submitRequest(t.deps, tenant, 'Sara');
});
afterAll(() => app.close());

async function cookieFor(email: string) {
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: TEST_PASSWORD },
    headers: { origin: t.deps.config.APP_BASE_URL },
  });
  const session = login.cookies[0];
  return `${session?.name}=${session?.value}`;
}

const get = async (email: string | null, query = '') =>
  app.inject({
    method: 'GET',
    url: `/api/oversight${query}`,
    headers: email ? { cookie: await cookieFor(email) } : {},
  });

describe('GET /oversight', () => {
  it("answers the GC's figures, every key present, matching the contract", async () => {
    const res = await get(tenant.gc.email);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      scope: 'tenant',
      sectionId: null,
      counts: { waitingTriage: 1, open: 0 },
      workload: [],
    });
    assertMatchesContract('getOversight', res);
  });

  it('answers the period asked for, one item per bucket, matching the contract', async () => {
    const res = await get(tenant.gc.email, '?from=2026-10-25&to=2026-11-07&bucket=week');

    expect(res.statusCode).toBe(200);
    expect(res.json().timeToAccept).toEqual([
      { periodStart: '2026-10-25', medianMinutes: null, count: 0 },
      { periodStart: '2026-11-01', medianMinutes: null, count: 0 },
    ]);
    assertMatchesContract('getOversight', res);
  });

  it('refuses from after to with 422 invalid_value on from', async () => {
    const res = await get(tenant.gc.email, '?from=2026-11-08&to=2026-11-07');

    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({
      code: 'validation_failed',
      errors: [{ field: 'from', code: 'invalid_value' }],
    });
    assertMatchesContract('getOversight', res);
  });

  it('accepts a period of 731 days inclusive and refuses 732 with 422 invalid_value on from', async () => {
    const ok = await get(tenant.gc.email, '?from=2024-11-07&to=2026-11-07');
    expect(ok.statusCode).toBe(200);
    assertMatchesContract('getOversight', ok);

    const res = await get(tenant.gc.email, '?from=2024-11-06&to=2026-11-07');
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({
      code: 'validation_failed',
      errors: [{ field: 'from', code: 'invalid_value' }],
    });
    assertMatchesContract('getOversight', res);
  });

  it('refuses a bucket outside week and month with 422', async () => {
    const res = await get(tenant.gc.email, '?bucket=day');

    expect(res.statusCode).toBe(422);
    assertMatchesContract('getOversight', res);
  });

  it('refuses a handler with 403 forbidden', async () => {
    const res = await get(tenant.handlerOne.email);

    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('forbidden');
    assertMatchesContract('getOversight', res);
  });

  it('refuses a requester with 403 forbidden', async () => {
    const requester = await addRequester(t.deps, tenant, 'Layla');
    const res = await get(requester.email);

    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('forbidden');
    assertMatchesContract('getOversight', res);
  });

  it('refuses a caller with no session with 401', async () => {
    const res = await get(null);

    expect(res.statusCode).toBe(401);
    assertMatchesContract('getOversight', res);
  });
});
