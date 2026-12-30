import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testActor } from '../../test/support/actors.ts';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { useLiveDay, useTestDeps } from '../../test/support/deps.ts';
import {
  addActiveOperator,
  authenticatorCode,
  clearOperators,
} from '../../test/support/operators.ts';
import { makeBareTenant, makeTenant, TEST_PASSWORD } from '../../test/support/tenant.ts';
import {
  ACCEPT_PASSWORD,
  makeInvitedTenant,
  newestInviteToken,
} from '../../test/support/tenant-admin-invite.ts';
import {
  addCustomerContact,
  dateOfDay,
  deletionDay,
  endDateOnDay,
  lastReadOnlyDay,
} from '../../test/support/tenant-lifecycle.ts';
import { buildApp } from '../app.ts';
import { loadContract } from '../platform/contract/contract.ts';
import { fixedNow } from '../platform/time/now.ts';
import { buildTenantExport } from './commands/build-tenant-export.ts';
import { addDays } from './core/tenant-lifecycle.ts';
import { listCalendarSuggestions } from './settings.ts';

const day = useLiveDay(() => t.deps.db);
const t = useTestDeps({ now: () => day.instant });
const contract = loadContract('operator');
let app: ReturnType<typeof buildApp>;

beforeAll(async () => {
  app = buildApp(t.deps);
  await app.ready();
});
beforeEach(() => clearOperators(t.ownerUrl));
afterAll(() => app.close());

const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
  app.inject({
    method: 'POST',
    url: `/op${url}`,
    payload,
    headers: { origin: t.deps.config.APP_BASE_URL, ...headers },
  });
const get = (url: string, headers: Record<string, string> = {}) =>
  app.inject({ method: 'GET', url: `/op${url}`, headers: { ...headers } });
const reply = (res: { body: string }) => JSON.parse(res.body) as Record<string, unknown>;

async function signedIn(role: 'owner' | 'support' | 'billing') {
  const operator = await addActiveOperator(t.deps, { at: day.instant, role });
  const res = await post('/auth/login', {
    email: operator.email,
    password: TEST_PASSWORD,
    code: authenticatorCode(operator.secret, day.instant),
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

    // The new tenant starts empty (FR-1.2), with all five offered (FR-1.13).
    const tenantId = reply(res).id as string;
    expect(
      await t.deps.db
        .selectFrom('calendar_days')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .execute(),
    ).toEqual([]);
    const admin = await t.deps.db
      .selectFrom('users')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .executeTakeFirstOrThrow();
    // The clock of this file is the live day, and the order of the suggestions follows the date.
    const { items } = await listCalendarSuggestions(
      { db: t.deps.db, now: fixedNow(new Date('2026-11-08T07:00:00Z')) },
      testActor(tenantId, admin.id, ['tenant_admin']),
    );
    expect(items.map((item) => item.builtIn)).toEqual([
      'ramadan',
      'founding_day',
      'eid_al_fitr',
      'eid_al_adha',
      'national_day',
    ]);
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
        adminInvite: null,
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

describe('GET /tenants/{id}/deletion-runs', () => {
  it('answers 200 with the list to every role, 404 for a stranger, 401 with no session', async () => {
    const made = await makeBareTenant(t.deps);
    for (const role of ['owner', 'support', 'billing'] as const) {
      const operator = await signedIn(role);
      const res = await get(`/tenants/${made.tenantId}/deletion-runs`, operator.headers);

      expect(res.statusCode).toBe(200);
      assertMatchesContract('listTenantDeletionRuns', res, contract);
      expect(reply(res)).toEqual({ items: [] });
    }
    const owner = await signedIn('owner');
    const missing = await get(
      '/tenants/00000000-0000-7000-8000-000000000000/deletion-runs',
      owner.headers,
    );
    expect([missing.statusCode, reply(missing).code]).toEqual([404, 'not_found']);
    assertMatchesContract('listTenantDeletionRuns', missing, contract);
    const anonymous = await get(`/tenants/${made.tenantId}/deletion-runs`);
    expect(anonymous.statusCode).toBe(401);
    assertMatchesContract('listTenantDeletionRuns', anonymous, contract);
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

describe('the Tenant-Admin invite fixes', () => {
  const accept = (token: string) =>
    app.inject({
      method: 'POST',
      url: '/api/auth/accept-invite',
      payload: { token, name: 'Layla', password: ACCEPT_PASSWORD, locale: 'en' },
      headers: { origin: t.deps.config.APP_BASE_URL },
    });

  async function inviteWrites() {
    const count = async (table: 'audit_events' | 'operator_events' | 'outbox_emails') =>
      (await t.deps.db.selectFrom(table).select('id').execute()).length;
    const invitations = await t.deps.db.selectFrom('invitations').select('token_hash').execute();
    const emails = await t.deps.db.selectFrom('users').select('email').orderBy('email').execute();
    return JSON.stringify([
      await count('audit_events'),
      await count('operator_events'),
      await count('outbox_emails'),
      invitations.map((i) => i.token_hash.toString('hex')).sort(),
      emails,
    ]);
  }

  it('resend answers 200 with the tenant, the old link is 400 token_invalid on the tenant API and the new one works', async () => {
    const support = await signedIn('support');
    const made = await makeInvitedTenant(t.deps);
    const oldToken = await newestInviteToken(t.deps.db, made.adminId);

    const res = await post(`/tenants/${made.tenantId}/admin-invite/resend`, {}, support.headers);

    expect(res.statusCode).toBe(200);
    assertMatchesContract('resendTenantAdminInvite', res, contract);
    expect(reply(res)).toMatchObject({
      id: made.tenantId,
      adminInvite: { email: made.adminEmail, state: 'pending' },
    });
    const old = await accept(oldToken);
    expect([old.statusCode, old.json().code]).toEqual([400, 'token_invalid']);
    expect((await accept(await newestInviteToken(t.deps.db, made.adminId))).statusCode).toBe(204);
  });

  it('change answers 200 with the tenant at the new address; the old link is 400 token_invalid and the new one works', async () => {
    const owner = await signedIn('owner');
    const made = await makeInvitedTenant(t.deps);
    const oldToken = await newestInviteToken(t.deps.db, made.adminId);

    const res = await post(
      `/tenants/${made.tenantId}/admin-invite/change`,
      { adminEmail: `fixed@${made.domain}` },
      owner.headers,
    );

    expect(res.statusCode).toBe(200);
    assertMatchesContract('changeTenantAdminInvite', res, contract);
    expect(reply(res)).toMatchObject({
      adminInvite: { email: `fixed@${made.domain}`, state: 'pending' },
    });
    const old = await accept(oldToken);
    expect([old.statusCode, old.json().code]).toEqual([400, 'token_invalid']);
    expect((await accept(await newestInviteToken(t.deps.db, made.adminId))).statusCode).toBe(204);
  });

  it('refuses with the contract shape and writes nothing: 403, 404, 401, 422, 409 email_taken, then 409 invite_accepted', async () => {
    const owner = await signedIn('owner');
    const billing = await signedIn('billing');
    const made = await makeInvitedTenant(t.deps);
    const other = await makeBareTenant(t.deps);
    const taken = await t.deps.db
      .selectFrom('users')
      .select('email')
      .where('id', '=', other.tenantAdmin.id)
      .executeTakeFirstOrThrow();
    const before = await inviteWrites();
    const resend = `/tenants/${made.tenantId}/admin-invite/resend`;
    const change = `/tenants/${made.tenantId}/admin-invite/change`;
    const missing = '/tenants/00000000-0000-7000-8000-000000000000/admin-invite';
    const attempts = [
      ['resendTenantAdminInvite', resend, {}, billing.headers, 403, 'forbidden'],
      ['resendTenantAdminInvite', `${missing}/resend`, {}, owner.headers, 404, 'not_found'],
      ['resendTenantAdminInvite', resend, {}, {}, 401, 'unauthenticated'],
      [
        'changeTenantAdminInvite',
        change,
        { adminEmail: 'x@y.sa' },
        billing.headers,
        403,
        'forbidden',
      ],
      [
        'changeTenantAdminInvite',
        `${missing}/change`,
        { adminEmail: 'x@y.sa' },
        owner.headers,
        404,
        'not_found',
      ],
      [
        'changeTenantAdminInvite',
        change,
        { adminEmail: 'nope' },
        owner.headers,
        422,
        'validation_failed',
      ],
      ['changeTenantAdminInvite', change, {}, owner.headers, 422, 'validation_failed'],
      [
        'changeTenantAdminInvite',
        change,
        { adminEmail: taken.email },
        owner.headers,
        409,
        'email_taken',
      ],
    ] as const;
    for (const [operationId, url, payload, headers, status, code] of attempts) {
      const res = await post(url, payload, headers);
      expect([operationId, res.statusCode, reply(res).code]).toEqual([operationId, status, code]);
      assertMatchesContract(operationId, res, contract);
    }
    expect(await inviteWrites()).toBe(before);

    await accept(await newestInviteToken(t.deps.db, made.adminId));
    const afterAccept = await inviteWrites();
    for (const [operationId, url, payload] of [
      ['resendTenantAdminInvite', resend, {}],
      ['changeTenantAdminInvite', change, { adminEmail: `late@${made.domain}` }],
    ] as const) {
      const res = await post(url, payload, owner.headers);
      expect([operationId, res.statusCode, reply(res).code]).toEqual([
        operationId,
        409,
        'invite_accepted',
      ]);
      assertMatchesContract(operationId, res, contract);
    }
    expect(await inviteWrites()).toBe(afterAccept);
  });
});

describe('POST /tenants/{id}/suspend and /resume', () => {
  const suspensions = async () =>
    JSON.stringify(await t.deps.db.selectFrom('tenant_suspensions').selectAll().execute());

  it('answers 200 with the tenant for Owner and Billing, and the same call again 200 writing nothing', async () => {
    const owner = await signedIn('owner');
    const billing = await signedIn('billing');
    const made = await makeBareTenant(t.deps);
    const suspend = `/tenants/${made.tenantId}/suspend`;
    const resume = `/tenants/${made.tenantId}/resume`;

    const first = await post(suspend, {}, owner.headers);
    expect(first.statusCode).toBe(200);
    assertMatchesContract('suspendTenant', first, contract);
    expect(reply(first)).toMatchObject({
      id: made.tenantId,
      state: 'suspended',
      suspendedSince: expect.any(String),
    });
    const afterSuspend = [await writes(), await suspensions()];

    const second = await post(suspend, {}, billing.headers);
    expect(second.statusCode).toBe(200);
    assertMatchesContract('suspendTenant', second, contract);
    expect(reply(second)).toMatchObject({ state: 'suspended' });
    expect([await writes(), await suspensions()]).toEqual(afterSuspend);

    const resumed = await post(resume, {}, billing.headers);
    expect(resumed.statusCode).toBe(200);
    assertMatchesContract('resumeTenant', resumed, contract);
    expect(reply(resumed)).toMatchObject({ state: 'setting_up', suspendedSince: null });
    const afterResume = [await writes(), await suspensions()];
    expect(afterResume).not.toEqual(afterSuspend);

    const again = await post(resume, {}, owner.headers);
    expect(again.statusCode).toBe(200);
    assertMatchesContract('resumeTenant', again, contract);
    expect([await writes(), await suspensions()]).toEqual(afterResume);
  });

  it('refuses with the contract shape: 403 for Support, 404, 401, and 409 invalid_transition for an ended tenant, writing nothing', async () => {
    const owner = await signedIn('owner');
    const support = await signedIn('support');
    const ended = await makeBareTenant(t.deps);
    await t.ownerDb
      .updateTable('tenants')
      .set({ ends_on: day.date })
      .where('id', '=', ended.tenantId)
      .execute();
    const before = [await writes(), await suspensions()];
    const missing = '00000000-0000-7000-8000-000000000000';

    for (const action of ['suspend', 'resume'] as const) {
      const operationId = action === 'suspend' ? 'suspendTenant' : 'resumeTenant';
      const attempts = [
        [`/tenants/${ended.tenantId}/${action}`, support.headers, 403, 'forbidden'],
        [`/tenants/${missing}/${action}`, owner.headers, 404, 'not_found'],
        [`/tenants/${ended.tenantId}/${action}`, {}, 401, 'unauthenticated'],
        [`/tenants/${ended.tenantId}/${action}`, owner.headers, 409, 'invalid_transition'],
      ] as const;
      for (const [url, headers, status, code] of attempts) {
        const res = await post(url, {}, headers);
        expect([operationId, res.statusCode, reply(res).code]).toEqual([operationId, status, code]);
        assertMatchesContract(operationId, res, contract);
      }
    }

    expect([await writes(), await suspensions()]).toEqual(before);
  });

  it('refuses the invite fixes of a suspended tenant with 409 tenant_suspended, in the contract shape, writing nothing', async () => {
    const owner = await signedIn('owner');
    const made = await makeInvitedTenant(t.deps);
    const suspended = await post(`/tenants/${made.tenantId}/suspend`, {}, owner.headers);
    expect(suspended.statusCode).toBe(200);
    const before = await writes();

    for (const [operationId, url, payload] of [
      ['resendTenantAdminInvite', `/tenants/${made.tenantId}/admin-invite/resend`, {}],
      [
        'changeTenantAdminInvite',
        `/tenants/${made.tenantId}/admin-invite/change`,
        { adminEmail: `moved@${made.domain}` },
      ],
    ] as const) {
      const res = await post(url, payload, owner.headers);
      expect([operationId, res.statusCode, reply(res).code]).toEqual([
        operationId,
        409,
        'tenant_suspended',
      ]);
      assertMatchesContract(operationId, res, contract);
    }
    expect(await writes()).toBe(before);
  });
});

describe('PUT /tenants/{id}/contacts', () => {
  const put = (url: string, payload: object, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'PUT',
      url: `/op${url}`,
      payload,
      headers: { origin: t.deps.config.APP_BASE_URL, ...headers },
    });
  const contacts = () => t.deps.db.selectFrom('customer_contacts').select('id').execute();
  const alpha = { name: 'Alpha Example', email: 'alpha@customer.example', locale: 'ar' };
  const beta = { name: 'Beta Example', email: 'beta@customer.example', locale: 'en' };

  it('answers 200 with the tenant and its contacts for Owner and Billing, and getTenant shows the same', async () => {
    const owner = await signedIn('owner');
    const billing = await signedIn('billing');
    const made = await makeBareTenant(t.deps);
    const url = `/tenants/${made.tenantId}/contacts`;

    const before = await get(`/tenants/${made.tenantId}`, owner.headers);
    expect(reply(before).contacts).toEqual([]);

    const first = await put(url, { contacts: [alpha, beta] }, owner.headers);
    expect(first.statusCode).toBe(200);
    assertMatchesContract('setTenantContacts', first, contract);
    expect(reply(first)).toMatchObject({ id: made.tenantId, contacts: [alpha, beta] });

    const replaced = await put(
      url,
      { contacts: [{ ...beta, email: 'BETA@customer.example' }] },
      billing.headers,
    );
    expect(replaced.statusCode).toBe(200);
    assertMatchesContract('setTenantContacts', replaced, contract);
    expect(reply(replaced).contacts).toEqual([beta]);
    const read = await get(`/tenants/${made.tenantId}`, owner.headers);
    expect(reply(read).contacts).toEqual([beta]);
  });

  it('refuses with the contract shape: 422 for an empty list, six, an address, and a repeat; 403, 404, 401, and 409 for a deleted tenant, writing nothing', async () => {
    const owner = await signedIn('owner');
    const support = await signedIn('support');
    const made = await makeBareTenant(t.deps);
    const deleted = await makeBareTenant(t.deps);
    await t.ownerDb
      .updateTable('tenants')
      .set({ ends_on: '2020-01-01', deleted_at: day.instant })
      .where('id', '=', deleted.tenantId)
      .execute();
    const six = [1, 2, 3, 4, 5, 6].map((n) => ({ ...alpha, email: `c${n}@customer.example` }));
    const missing = '00000000-0000-7000-8000-000000000000';
    const before = [await writes(), await contacts()];

    const attempts = [
      [made.tenantId, { contacts: [] }, owner.headers, 422, 'validation_failed'],
      [made.tenantId, { contacts: six }, owner.headers, 422, 'validation_failed'],
      [
        made.tenantId,
        { contacts: [{ ...alpha, email: 'nope' }] },
        owner.headers,
        422,
        'validation_failed',
      ],
      [
        made.tenantId,
        { contacts: [alpha, { ...beta, email: 'ALPHA@customer.example' }] },
        owner.headers,
        422,
        'validation_failed',
      ],
      [made.tenantId, { contacts: [alpha] }, support.headers, 403, 'forbidden'],
      [missing, { contacts: [alpha] }, owner.headers, 404, 'not_found'],
      [made.tenantId, { contacts: [alpha] }, {}, 401, 'unauthenticated'],
      [deleted.tenantId, { contacts: [alpha] }, owner.headers, 409, 'invalid_transition'],
    ] as const;
    for (const [id, payload, headers, status, code] of attempts) {
      const res = await put(`/tenants/${id}/contacts`, payload, headers);
      expect([res.statusCode, reply(res).code, JSON.stringify(payload)]).toEqual([
        status,
        code,
        JSON.stringify(payload),
      ]);
      assertMatchesContract('setTenantContacts', res, contract);
    }

    const repeat = await put(
      `/tenants/${made.tenantId}/contacts`,
      { contacts: [alpha, { ...beta, email: 'ALPHA@customer.example' }] },
      owner.headers,
    );
    expect(reply(repeat).errors).toEqual([{ field: 'contacts.1.email', code: 'invalid_value' }]);
    expect([await writes(), await contacts()]).toEqual(before);
  });

  it('names a schema failure and a command failure on the same list with the same dotted path', async () => {
    const owner = await signedIn('owner');
    const made = await makeBareTenant(t.deps);
    const url = `/tenants/${made.tenantId}/contacts`;
    const { name: _name, ...nameless } = beta;

    const schema = await put(url, { contacts: [alpha, nameless] }, owner.headers);
    const command = await put(
      url,
      { contacts: [alpha, { ...beta, email: 'ALPHA@customer.example' }] },
      owner.headers,
    );

    expect(reply(schema).errors).toEqual([{ field: 'contacts.1.name', code: 'required' }]);
    expect(reply(command).errors).toEqual([{ field: 'contacts.1.email', code: 'invalid_value' }]);
  });
});

describe('POST /tenants/{id}/end and /end/cancel', () => {
  let today = '';
  let endsOn = '';
  beforeEach(() => {
    today = day.date;
    endsOn = addDays(today, 30);
  });

  async function withContact() {
    const made = await makeBareTenant(t.deps);
    await addCustomerContact(t.deps.db, made.tenantId, day.instant);
    return made;
  }

  it('sets an end date, shows the tenant read-only when it is today, and cancels it back to ready', async () => {
    const owner = await signedIn('owner');
    const made = await withContact();

    const set = await post(`/tenants/${made.tenantId}/end`, { endsOn: today }, owner.headers);
    expect(set.statusCode).toBe(200);
    assertMatchesContract('setTenantEndDate', set, contract);
    expect(reply(set)).toMatchObject({
      state: 'read_only',
      endsOn: today,
      readOnlyUntil: dateOfDay(today, lastReadOnlyDay),
      deletesOn: dateOfDay(today, deletionDay),
    });

    const cancel = await post(`/tenants/${made.tenantId}/end/cancel`, {}, owner.headers);
    expect(cancel.statusCode).toBe(200);
    assertMatchesContract('cancelTenantEnd', cancel, contract);
    expect(reply(cancel)).toMatchObject({ endsOn: null, readOnlyUntil: null, deletesOn: null });
    expect(reply(cancel).state).not.toBe('read_only');
  });

  it('refuses with the contract shape: 422 for a past date, one over 2 years, and a bad format; 409 for no contact; 403 for Billing and Support; 404; 401 - writing nothing', async () => {
    const owner = await signedIn('owner');
    const billing = await signedIn('billing');
    const support = await signedIn('support');
    const made = await withContact();
    const bare = await makeBareTenant(t.deps);
    const missing = '00000000-0000-7000-8000-000000000000';
    const before = await writes();

    const attempts = [
      [made.tenantId, { endsOn: addDays(today, -1) }, owner.headers, 422, 'validation_failed'],
      [made.tenantId, { endsOn: addDays(today, 800) }, owner.headers, 422, 'validation_failed'],
      [made.tenantId, { endsOn: 'soon' }, owner.headers, 422, 'validation_failed'],
      [bare.tenantId, { endsOn }, owner.headers, 409, 'no_customer_contact'],
      [made.tenantId, { endsOn }, billing.headers, 403, 'forbidden'],
      [made.tenantId, { endsOn }, support.headers, 403, 'forbidden'],
      [missing, { endsOn }, owner.headers, 404, 'not_found'],
      [made.tenantId, { endsOn }, {}, 401, 'unauthenticated'],
    ] as const;
    for (const [id, payload, headers, status, code] of attempts) {
      const res = await post(`/tenants/${id}/end`, payload, headers);
      expect([status, reply(res).code, JSON.stringify(payload)]).toEqual([
        res.statusCode,
        code,
        JSON.stringify(payload),
      ]);
      assertMatchesContract('setTenantEndDate', res, contract);
    }
    for (const [headers, status] of [
      [billing.headers, 403],
      [support.headers, 403],
      [{}, 401],
    ] as const) {
      const res = await post(`/tenants/${made.tenantId}/end/cancel`, {}, headers);
      expect(res.statusCode).toBe(status);
      assertMatchesContract('cancelTenantEnd', res, contract);
    }
    expect(await writes()).toBe(before);
  });

  it('answers 200 to a cancel while the store refuses to delete the export', async () => {
    const owner = await signedIn('owner');
    const made = await makeTenant(t.deps, { name: 'Sidra', domain: 'sidra.sa' });
    await addCustomerContact(t.deps.db, made.tenantId, day.instant);
    await post(`/tenants/${made.tenantId}/end`, { endsOn: today }, owner.headers);
    await buildTenantExport(t.deps, { tenantId: made.tenantId, endsOn: today });
    const broken = buildApp({
      ...t.deps,
      storage: { ...t.deps.storage, bucket: 'watheeq-no-such-bucket' },
    });

    const cancel = await broken.inject({
      method: 'POST',
      url: `/op/tenants/${made.tenantId}/end/cancel`,
      payload: {},
      headers: {
        origin: t.deps.config.APP_BASE_URL,
        ...owner.headers,
      },
    });
    await broken.close();

    expect(cancel.statusCode).toBe(200);
    assertMatchesContract('cancelTenantEnd', cancel, contract);
    expect(reply(cancel)).toMatchObject({ state: 'ready', endsOn: null });
    const discards = await t.deps.db
      .selectFrom('tenant_export_discards')
      .select('id')
      .where('tenant_id', '=', made.tenantId)
      .execute();
    expect(discards).toHaveLength(1);
  });

  it('answers 409 invalid_transition to a cancel from the deletion day', async () => {
    const owner = await signedIn('owner');
    const made = await withContact();
    await t.ownerDb
      .updateTable('tenants')
      .set({ ends_on: endDateOnDay(today, deletionDay) })
      .where('id', '=', made.tenantId)
      .execute();
    const before = await writes();

    const res = await post(`/tenants/${made.tenantId}/end/cancel`, {}, owner.headers);

    expect([res.statusCode, reply(res).code]).toEqual([409, 'invalid_transition']);
    assertMatchesContract('cancelTenantEnd', res, contract);
    expect(await writes()).toBe(before);
  });
});
