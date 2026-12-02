import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { useTestDeps } from '../../test/support/deps.ts';
import { submitRequest } from '../../test/support/requests.ts';
import { makeTenant, TEST_PASSWORD } from '../../test/support/tenant.ts';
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
    url: '/auth/login',
    payload: { email, password: TEST_PASSWORD },
    headers: { origin: t.deps.config.APP_BASE_URL },
  });
  const session = login.cookies[0];
  return `${session?.name}=${session?.value}`;
}

const get = async (email: string | null) =>
  app.inject({
    method: 'GET',
    url: '/oversight',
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

  it('refuses a handler with 403 forbidden', async () => {
    const res = await get(tenant.handlerOne.email);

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
