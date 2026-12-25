import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { DEMO_INSTANT, useTestDeps } from './support/deps.ts';
import { addActiveOperator, authenticatorCode, clearOperators } from './support/operators.ts';
import { addRequester, makeTenant, TEST_PASSWORD } from './support/tenant.ts';

/**
 * FR-O5.1 and FR-O5.3 over both hosts: an operator suspends a tenant, its requester is refused a
 * new request with 409 `tenant_suspended`, the operator resumes it, and the requester submits.
 */
const t = useTestDeps();
let app: ReturnType<typeof buildApp>;

beforeAll(async () => {
  app = buildApp(t.deps);
  await app.ready();
});
beforeEach(() => clearOperators(t.ownerUrl));
afterAll(() => app.close());

const newRequest = {
  serviceType: 'legal_opinion',
  priority: 'normal',
  urgentReason: null,
  subject: 'Filed around a suspension',
  description: 'A request filed by a requester of a tenant an operator suspends and resumes.',
  attachmentIds: [],
  onBehalfOf: null,
  acceptNow: null,
};

async function cookieOf(url: string, host: string | null, payload: object, origin: string) {
  const res = await app.inject({
    method: 'POST',
    url,
    payload,
    headers: { ...(host ? { host } : {}), origin },
  });
  const cookie = res.cookies[0];
  if (res.statusCode !== 200 || !cookie) throw new Error(`Sign-in at ${url}: ${res.statusCode}`);
  return `${cookie.name}=${cookie.value}`;
}

describe('suspending and resuming a tenant', () => {
  it('refuses the requester a new request while suspended and accepts it after the resume', async () => {
    const tenant = await makeTenant(t.deps, { domain: `suspend-${randomUUID()}.sa` });
    const sami = await addRequester(t.deps, tenant, 'Sami');
    const billing = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'billing' });
    const opsCookie = await cookieOf(
      '/op/auth/login',
      'ops.localhost',
      {
        email: billing.email,
        password: TEST_PASSWORD,
        code: authenticatorCode(billing.secret, DEMO_INSTANT),
      },
      t.deps.config.OPERATOR_APP_BASE_URL,
    );
    const requesterCookie = await cookieOf(
      '/api/auth/login',
      null,
      { email: sami.email, password: TEST_PASSWORD },
      t.deps.config.APP_BASE_URL,
    );
    const operate = (action: 'suspend' | 'resume') =>
      app.inject({
        method: 'POST',
        url: `/op/tenants/${tenant.tenantId}/${action}`,
        payload: {},
        headers: {
          host: 'ops.localhost',
          origin: t.deps.config.OPERATOR_APP_BASE_URL,
          cookie: opsCookie,
        },
      });
    const submit = () =>
      app.inject({
        method: 'POST',
        url: '/api/requests',
        payload: newRequest,
        headers: { origin: t.deps.config.APP_BASE_URL, cookie: requesterCookie },
      });

    expect((await submit()).statusCode).toBe(201);
    expect((await operate('suspend')).statusCode).toBe(200);
    const refused = await submit();
    expect([refused.statusCode, refused.json().code]).toEqual([409, 'tenant_suspended']);
    expect((await operate('resume')).statusCode).toBe(200);

    expect((await submit()).statusCode).toBe(201);
  });
});
