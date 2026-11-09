import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { useTestDeps } from '../../test/support/deps.ts';
import { makeTenant, TEST_PASSWORD } from '../../test/support/tenant.ts';
import { buildApp } from '../app.ts';

const t = useTestDeps();
let app: ReturnType<typeof buildApp>;
let tenant: Awaited<ReturnType<typeof makeTenant>>;

beforeAll(async () => {
  app = buildApp(t.deps);
  tenant = await makeTenant(t.deps, { domain: `requests-${randomUUID()}.sa` });
});
afterAll(() => app.close());

async function listFor(email: string) {
  const login = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email, password: TEST_PASSWORD },
    headers: { origin: t.deps.config.APP_BASE_URL },
  });
  const session = login.cookies[0];
  return app.inject({
    method: 'GET',
    url: '/service-types',
    headers: { cookie: `${session?.name}=${session?.value}` },
  });
}

describe('GET /service-types', () => {
  it('gives the GC all five types', async () => {
    const res = await listFor(tenant.gc.email);

    expect(res.statusCode).toBe(200);
    expect(res.json().items.map((i: { key: string }) => i.key)).toContain('investigation');
    expect(res.json().items).toHaveLength(5);
    assertMatchesContract('listServiceTypes', res);
  });

  it('hides investigation from a caller without request.triage', async () => {
    const res = await listFor(tenant.handlerOne.email);

    expect(res.json().items.map((i: { key: string }) => i.key)).not.toContain('investigation');
    expect(res.json().items).toHaveLength(4);
    assertMatchesContract('listServiceTypes', res);
  });

  it('answers 401 with no session', async () => {
    const res = await app.inject({ method: 'GET', url: '/service-types' });
    expect(res.statusCode).toBe(401);
  });
});
