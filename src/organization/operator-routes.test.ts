import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import {
  addActiveOperator,
  authenticatorCode,
  clearOperators,
} from '../../test/support/operators.ts';
import { makeTenant, TEST_PASSWORD } from '../../test/support/tenant.ts';
import { buildApp } from '../app.ts';
import { loadContract } from '../platform/contract/contract.ts';

const t = useTestDeps();
const contract = loadContract('operator');
let app: ReturnType<typeof buildApp>;

beforeAll(async () => {
  app = buildApp(t.deps);
  await app.ready();
});
beforeEach(() => clearOperators(t.deps.db));
afterAll(() => app.close());

const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
  app.inject({
    method: 'POST',
    url,
    payload,
    headers: { host: 'ops.localhost', origin: t.deps.config.OPERATOR_APP_BASE_URL, ...headers },
  });
const reply = (res: { body: string }) => JSON.parse(res.body) as Record<string, unknown>;

async function signedIn(role: 'owner' | 'support' | 'billing') {
  const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role });
  const res = await post('/auth/login', {
    email: operator.email,
    password: TEST_PASSWORD,
    code: authenticatorCode(operator.secret, DEMO_INSTANT),
  });
  const cookie = res.cookies.find((c) => c.name === 'watheeq_ops_session')?.value ?? '';
  return { ...operator, headers: { cookie: `watheeq_ops_session=${cookie}` } };
}

async function writes() {
  const count = async (table: 'tenants' | 'users' | 'audit_events' | 'operator_events') =>
    (await t.deps.db.selectFrom(table).select('id').execute()).length;
  return JSON.stringify([
    await count('tenants'),
    await count('users'),
    await count('audit_events'),
    await count('operator_events'),
  ]);
}

describe('POST /tenants', () => {
  const body = {
    name: 'Nakheel',
    adminEmail: 'admin@nakheel.sa',
    adminName: 'Layla Al-Otaibi',
    domain: 'nakheel.sa',
  };

  it('answers 201 with the tenant, setting up, with its invited Tenant-Admin', async () => {
    const support = await signedIn('support');

    const res = await post('/tenants', body, support.headers);

    expect(res.statusCode).toBe(201);
    assertMatchesContract('createTenant', res, contract);
    expect(reply(res)).toMatchObject({
      name: 'Nakheel',
      state: 'setting_up',
      setupDays: 0,
      domains: ['nakheel.sa'],
      userCounts: { prepared: 0, invited: 1, pendingVerification: 0, active: 0, deactivated: 0 },
      adminInvite: { email: 'admin@nakheel.sa', state: 'pending' },
    });
  });

  it('refuses with the contract shape: 422 for gmail.com, 409 for a taken domain and address, 403 for Billing, 401 with no session, 422 for a body with a missing field', async () => {
    const owner = await signedIn('owner');
    const other = await makeTenant(t.deps, { domain: 'held-route.sa' });
    const billing = await signedIn('billing');
    const outside = { ...body, adminEmail: 'dup@dup-route.sa', domain: null };
    expect((await post('/tenants', outside, owner.headers)).statusCode).toBe(201);
    const before = await writes();
    const attempts = [
      { payload: { ...body, domain: 'gmail.com' }, status: 422, code: 'validation_failed' },
      {
        payload: { ...body, adminEmail: 'a@held-route.sa', domain: 'held-route.sa' },
        status: 409,
        code: 'domain_taken',
      },
      { payload: outside, status: 409, code: 'email_taken' },
      {
        payload: { ...body, adminEmail: other.tenantAdmin.email, domain: null },
        status: 422,
        code: 'validation_failed',
      },
      { payload: { name: 'Only a name' }, status: 422, code: 'validation_failed' },
    ];
    for (const { payload, status, code } of attempts) {
      const res = await post('/tenants', payload, owner.headers);
      expect([res.statusCode, reply(res).code]).toEqual([status, code]);
      assertMatchesContract('createTenant', res, contract);
    }
    const gmail = await post('/tenants', { ...body, domain: 'gmail.com' }, owner.headers);
    expect(reply(gmail).errors).toEqual([{ field: 'domain', code: 'public_email_domain' }]);
    const theirs = await post(
      '/tenants',
      { ...body, adminEmail: other.tenantAdmin.email, domain: null },
      owner.headers,
    );
    expect(reply(theirs).errors).toEqual([{ field: 'adminEmail', code: 'domain_not_registered' }]);

    const denied = await post('/tenants', body, billing.headers);
    expect(denied.statusCode).toBe(403);
    assertMatchesContract('createTenant', denied, contract);
    const anonymous = await post('/tenants', body);
    expect(anonymous.statusCode).toBe(401);
    assertMatchesContract('createTenant', anonymous, contract);

    expect(await writes()).toBe(before);
  });
});
