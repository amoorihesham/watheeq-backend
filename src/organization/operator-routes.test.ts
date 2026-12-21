import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import {
  addActiveOperator,
  authenticatorCode,
  clearOperators,
} from '../../test/support/operators.ts';
import { makeBareTenant, makeTenant, TEST_PASSWORD } from '../../test/support/tenant.ts';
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
const get = (url: string, headers: Record<string, string> = {}) =>
  app.inject({ method: 'GET', url, headers: { host: 'ops.localhost', ...headers } });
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
    const before = await writes();
    const attempts = [
      { payload: { ...body, domain: 'gmail.com' }, status: 422, code: 'validation_failed' },
      { payload: { ...body, domain: 'held-route.sa' }, status: 409, code: 'domain_taken' },
      {
        payload: { ...body, adminEmail: other.tenantAdmin.email, domain: null },
        status: 409,
        code: 'email_taken',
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

    const denied = await post('/tenants', body, billing.headers);
    expect(denied.statusCode).toBe(403);
    assertMatchesContract('createTenant', denied, contract);
    const anonymous = await post('/tenants', body);
    expect(anonymous.statusCode).toBe(401);
    assertMatchesContract('createTenant', anonymous, contract);

    expect(await writes()).toBe(before);
  });
});

describe('GET /tenants', () => {
  it('answers 200 with the contract shape to every role, and 401 with no session', async () => {
    const made = await makeBareTenant(t.deps, { name: 'Listed Route' });
    for (const role of ['owner', 'support', 'billing'] as const) {
      const operator = await signedIn(role);
      const res = await get('/tenants?limit=100', operator.headers);

      expect(res.statusCode).toBe(200);
      assertMatchesContract('listTenants', res, contract);
      const items = (reply(res).items as { id: string; name: string; state: string }[]) ?? [];
      expect(items.find((tenant) => tenant.id === made.tenantId)).toMatchObject({
        name: 'Listed Route',
        state: 'setting_up',
      });
    }
    const anonymous = await get('/tenants');
    expect(anonymous.statusCode).toBe(401);
    assertMatchesContract('listTenants', anonymous, contract);
  });

  it('refuses a bad cursor with 422 and a limit of 0 with 400, in the contract shape', async () => {
    const owner = await signedIn('owner');

    const cursor = await get('/tenants?cursor=nope', owner.headers);
    expect([cursor.statusCode, reply(cursor).code]).toEqual([422, 'validation_failed']);
    assertMatchesContract('listTenants', cursor, contract);
    const limit = await get('/tenants?limit=0', owner.headers);
    expect(limit.statusCode).toBeGreaterThanOrEqual(400);
    assertMatchesContract('listTenants', limit, contract);
  });
});

describe('GET /tenants/{id}', () => {
  it('answers 200 with the tenant to every role, 404 for a stranger, 401 with no session', async () => {
    const made = await makeBareTenant(t.deps, { name: 'One Route' });
    for (const role of ['owner', 'support', 'billing'] as const) {
      const operator = await signedIn(role);
      const res = await get(`/tenants/${made.tenantId}`, operator.headers);

      expect(res.statusCode).toBe(200);
      assertMatchesContract('getTenant', res, contract);
      expect(reply(res)).toMatchObject({
        id: made.tenantId,
        name: 'One Route',
        state: 'setting_up',
        adminInvite: { email: made.tenantAdmin.email, state: 'accepted' },
      });
    }
    const owner = await signedIn('owner');
    const missing = await get('/tenants/00000000-0000-7000-8000-000000000000', owner.headers);
    expect([missing.statusCode, reply(missing).code]).toEqual([404, 'not_found']);
    assertMatchesContract('getTenant', missing, contract);
    const anonymous = await get(`/tenants/${made.tenantId}`);
    expect(anonymous.statusCode).toBe(401);
    assertMatchesContract('getTenant', anonymous, contract);
  });
});

describe('POST /tenants/{id}/rename', () => {
  it('answers 200 with the renamed tenant, and the same name again 200 writing nothing', async () => {
    const support = await signedIn('support');
    const made = await makeBareTenant(t.deps, { name: 'Before Route' });

    const res = await post(
      `/tenants/${made.tenantId}/rename`,
      { name: 'After Route' },
      support.headers,
    );

    expect(res.statusCode).toBe(200);
    assertMatchesContract('renameTenant', res, contract);
    expect(reply(res)).toMatchObject({ id: made.tenantId, name: 'After Route' });
    const afterFirst = await writes();

    const again = await post(
      `/tenants/${made.tenantId}/rename`,
      { name: 'After Route' },
      support.headers,
    );

    expect(again.statusCode).toBe(200);
    assertMatchesContract('renameTenant', again, contract);
    expect(await writes()).toBe(afterFirst);
  });

  it('refuses with the contract shape: 403 for Billing, 404, 422, 401, writing nothing', async () => {
    const owner = await signedIn('owner');
    const billing = await signedIn('billing');
    const made = await makeBareTenant(t.deps, { name: 'Refused Route' });
    const before = await writes();
    const url = `/tenants/${made.tenantId}/rename`;
    const attempts = [
      { url, payload: { name: 'Nope' }, headers: billing.headers, status: 403, code: 'forbidden' },
      {
        url: '/tenants/00000000-0000-7000-8000-000000000000/rename',
        payload: { name: 'Nope' },
        headers: owner.headers,
        status: 404,
        code: 'not_found',
      },
      {
        url,
        payload: { name: '   ' },
        headers: owner.headers,
        status: 422,
        code: 'validation_failed',
      },
      { url, payload: {}, headers: owner.headers, status: 422, code: 'validation_failed' },
      { url, payload: { name: 'Nope' }, headers: {}, status: 401, code: 'unauthenticated' },
    ];
    for (const { url: target, payload, headers, status, code } of attempts) {
      const res = await post(target, payload, headers);
      expect([res.statusCode, reply(res).code]).toEqual([status, code]);
      assertMatchesContract('renameTenant', res, contract);
    }

    expect(await writes()).toBe(before);
  });
});
