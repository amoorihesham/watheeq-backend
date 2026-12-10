import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { useTestDeps } from '../../test/support/deps.ts';
import { addUser, makeTenant, TEST_PASSWORD } from '../../test/support/tenant.ts';
import { buildApp } from '../app.ts';

const t = useTestDeps();
let app: ReturnType<typeof buildApp>;
let tenant: Awaited<ReturnType<typeof makeTenant>>;

beforeAll(async () => {
  app = buildApp(t.deps);
  tenant = await makeTenant(t.deps, { domain: `org-routes-${randomUUID()}.sa` });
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

async function call(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  email: string | null,
  payload?: object,
) {
  return app.inject({
    method,
    url,
    ...(payload ? { payload } : {}),
    headers: {
      origin: t.deps.config.APP_BASE_URL,
      ...(email ? { cookie: await cookieFor(email) } : {}),
    },
  });
}

describe('email domain routes', () => {
  it('adds, lists, and removes a domain as the Tenant-Admin, each reply valid to the contract', async () => {
    const domain = `routes-${randomUUID()}.sa`;

    const added = await call('POST', '/email-domains', tenant.tenantAdmin.email, { domain });
    expect(added.statusCode).toBe(201);
    expect(added.json()).toEqual({
      id: expect.any(String),
      domain,
      createdAt: t.deps.now().toISOString(),
    });
    assertMatchesContract('addEmailDomain', added);

    const listed = await call('GET', '/email-domains', tenant.tenantAdmin.email);
    expect(listed.statusCode).toBe(200);
    expect(listed.json().items.map((item: { domain: string }) => item.domain)).toContain(domain);
    assertMatchesContract('listEmailDomains', listed);

    const removed = await call(
      'DELETE',
      `/email-domains/${added.json().id}`,
      tenant.tenantAdmin.email,
    );
    expect(removed.statusCode).toBe(204);
    assertMatchesContract('removeEmailDomain', removed);
    const again = await call(
      'DELETE',
      `/email-domains/${added.json().id}`,
      tenant.tenantAdmin.email,
    );
    expect(again.statusCode).toBe(404);
    assertMatchesContract('removeEmailDomain', again);
  });

  it('answers 422 with the field code for a bad or public domain', async () => {
    const bad = await call('POST', '/email-domains', tenant.tenantAdmin.email, { domain: 'acme' });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().errors).toEqual([{ field: 'domain', code: 'invalid_value' }]);
    assertMatchesContract('addEmailDomain', bad);

    const gmail = await call('POST', '/email-domains', tenant.tenantAdmin.email, {
      domain: 'gmail.com',
    });
    expect(gmail.statusCode).toBe(422);
    expect(gmail.json().errors).toEqual([{ field: 'domain', code: 'public_email_domain' }]);
    assertMatchesContract('addEmailDomain', gmail);
  });

  it('answers 409 domain_taken for a registered domain', async () => {
    const res = await call('POST', '/email-domains', tenant.tenantAdmin.email, {
      domain: tenant.domain,
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('domain_taken');
    assertMatchesContract('addEmailDomain', res);
  });

  it('answers 401 without a session', async () => {
    const res = await call('GET', '/email-domains', null);

    expect(res.statusCode).toBe(401);
    assertMatchesContract('listEmailDomains', res);
  });

  it.each([
    ['a GC', () => tenant.gc.email],
    ['a handler', () => tenant.handlerOne.email],
  ])('answers 403 forbidden to %s on all three operations', async (_who, email) => {
    const domain = `denied-${randomUUID()}.sa`;
    const own = await call('POST', '/email-domains', tenant.tenantAdmin.email, { domain });

    const list = await call('GET', '/email-domains', email());
    const add = await call('POST', '/email-domains', email(), { domain: `x-${domain}` });
    const remove = await call('DELETE', `/email-domains/${own.json().id}`, email());

    for (const [operationId, res] of [
      ['listEmailDomains', list],
      ['addEmailDomain', add],
      ['removeEmailDomain', remove],
    ] as const) {
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('forbidden');
      assertMatchesContract(operationId, res);
    }
  });
});

describe('calendar routes', () => {
  const week = {
    timezone: 'Asia/Riyadh',
    workDays: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'],
    workingHours: { start: '08:00', end: '17:00' },
  };

  it('reads and changes the calendar as the Tenant-Admin, each reply valid to the contract', async () => {
    const own = await makeTenant(t.deps);

    const read = await call('GET', '/calendar', own.tenantAdmin.email);
    expect(read.statusCode).toBe(200);
    expect(read.json()).toEqual(week);
    assertMatchesContract('getCalendar', read);

    const changed = {
      ...week,
      workDays: ['sunday', 'monday'],
      workingHours: { start: '09:00', end: '15:00' },
    };
    const put = await call('PUT', '/calendar', own.tenantAdmin.email, changed);
    expect(put.statusCode).toBe(200);
    expect(put.json()).toEqual(changed);
    assertMatchesContract('updateCalendar', put);
    expect((await call('GET', '/calendar', own.tenantAdmin.email)).json()).toEqual(changed);
  });

  it('answers 422 with the field code', async () => {
    const own = await makeTenant(t.deps);

    const res = await call('PUT', '/calendar', own.tenantAdmin.email, {
      ...week,
      timezone: 'Mars/Olympus',
    });

    expect(res.statusCode).toBe(422);
    expect(res.json().errors).toEqual([{ field: 'timezone', code: 'invalid_value' }]);
    assertMatchesContract('updateCalendar', res);
  });

  it('answers 403 to the GC and 401 without a session', async () => {
    const gc = await call('GET', '/calendar', tenant.gc.email);
    expect(gc.statusCode).toBe(403);
    assertMatchesContract('getCalendar', gc);
    const put = await call('PUT', '/calendar', tenant.gc.email, week);
    expect(put.statusCode).toBe(403);
    assertMatchesContract('updateCalendar', put);

    const anon = await call('GET', '/calendar', null);
    expect(anon.statusCode).toBe(401);
    assertMatchesContract('getCalendar', anon);
  });
});

describe('calendar day routes', () => {
  const holiday = {
    kind: 'holiday',
    label: 'company_day',
    startDate: '2031-05-04',
    endDate: '2031-05-04',
    hours: null,
  };

  it('adds, lists, changes, and removes a day, each reply valid to the contract', async () => {
    const own = await makeTenant(t.deps);
    const admin = own.tenantAdmin.email;

    const added = await call('POST', '/calendar/days', admin, holiday);
    expect(added.statusCode).toBe(201);
    expect(added.json()).toEqual({ id: expect.any(String), ...holiday });
    assertMatchesContract('addCalendarDay', added);
    const id = added.json().id;

    const listed = await call('GET', '/calendar/days?year=2031', admin);
    expect(listed.statusCode).toBe(200);
    expect(listed.json().items).toContainEqual({ id, ...holiday });
    assertMatchesContract('listCalendarDays', listed);
    const defaultYear = await call('GET', '/calendar/days', admin);
    expect(defaultYear.statusCode).toBe(200);
    assertMatchesContract('listCalendarDays', defaultYear);

    const changed = { ...holiday, label: 'moved_day', endDate: '2031-05-05' };
    const put = await call('PUT', `/calendar/days/${id}`, admin, changed);
    expect(put.statusCode).toBe(200);
    expect(put.json()).toEqual({ id, ...changed });
    assertMatchesContract('updateCalendarDay', put);

    const removed = await call('DELETE', `/calendar/days/${id}`, admin);
    expect(removed.statusCode).toBe(204);
    assertMatchesContract('removeCalendarDay', removed);
    const again = await call('DELETE', `/calendar/days/${id}`, admin);
    expect(again.statusCode).toBe(404);
    assertMatchesContract('removeCalendarDay', again);
    const missing = await call('PUT', `/calendar/days/${id}`, admin, changed);
    expect(missing.statusCode).toBe(404);
    assertMatchesContract('updateCalendarDay', missing);
  });

  it('answers 422 with the field code for hours and for an overlap', async () => {
    const own = await makeTenant(t.deps);
    const admin = own.tenantAdmin.email;

    const hours = await call('POST', '/calendar/days', admin, {
      ...holiday,
      hours: { start: '09:00', end: '12:00' },
    });
    expect(hours.statusCode).toBe(422);
    expect(hours.json().errors).toEqual([{ field: 'hours', code: 'invalid_value' }]);
    assertMatchesContract('addCalendarDay', hours);

    const ramadan = {
      kind: 'ramadan',
      label: 'ramadan',
      startDate: '2031-01-01',
      endDate: '2031-01-30',
      hours: { start: '10:00', end: '16:00' },
    };
    expect((await call('POST', '/calendar/days', admin, ramadan)).statusCode).toBe(201);
    const overlap = await call('POST', '/calendar/days', admin, {
      ...ramadan,
      startDate: '2031-01-30',
      endDate: '2031-02-02',
    });
    expect(overlap.statusCode).toBe(422);
    expect(overlap.json().errors).toEqual([{ field: 'startDate', code: 'overlaps' }]);
    assertMatchesContract('addCalendarDay', overlap);
  });

  it('answers 422, not 500, for a year outside 1970 to 2200', async () => {
    for (const year of [0, 1969, 2201]) {
      const res = await call('GET', `/calendar/days?year=${year}`, tenant.tenantAdmin.email);
      expect(res.statusCode).toBe(422);
      expect(res.json().code).toBe('validation_failed');
      assertMatchesContract('listCalendarDays', res);
    }
    const ok = await call('GET', '/calendar/days?year=2200', tenant.tenantAdmin.email);
    expect(ok.statusCode).toBe(200);
  });

  it('answers 422 for a label that is not a lowercase code', async () => {
    const own = await makeTenant(t.deps);

    const res = await call('POST', '/calendar/days', own.tenantAdmin.email, {
      ...holiday,
      label: 'Eid Day',
    });

    expect(res.statusCode).toBe(422);
    assertMatchesContract('addCalendarDay', res);
  });

  it('answers 403 to the GC and a handler, and 401 without a session', async () => {
    const own = await makeTenant(t.deps);
    const day = await call('POST', '/calendar/days', own.tenantAdmin.email, holiday);
    const id = day.json().id;

    for (const email of [own.gc.email, own.handlerOne.email]) {
      for (const [operationId, res] of [
        ['listCalendarDays', await call('GET', '/calendar/days', email)],
        ['addCalendarDay', await call('POST', '/calendar/days', email, holiday)],
        ['updateCalendarDay', await call('PUT', `/calendar/days/${id}`, email, holiday)],
        ['removeCalendarDay', await call('DELETE', `/calendar/days/${id}`, email)],
      ] as const) {
        expect(res.statusCode).toBe(403);
        expect(res.json().code).toBe('forbidden');
        assertMatchesContract(operationId, res);
      }
    }
    const anon = await call('GET', '/calendar/days', null);
    expect(anon.statusCode).toBe(401);
    assertMatchesContract('listCalendarDays', anon);
  });
});

describe('SLA policy routes', () => {
  it('lists for the GC and changes a row as the GC, each reply valid to the contract', async () => {
    const own = await makeTenant(t.deps);

    const read = await call('GET', '/sla-policies', own.gc.email);
    expect(read.statusCode).toBe(200);
    expect(read.json().items).toHaveLength(10);
    expect(read.json().items[0]).toMatchObject({
      serviceType: 'contract_review',
      priority: 'normal',
      slaWorkingDays: 5,
      noticeWorkingHours: 8,
    });
    assertMatchesContract('listSlaPolicies', read);

    const put = await call('PUT', '/sla-policies/contract_review/normal', own.gc.email, {
      slaWorkingDays: 3,
      noticeWorkingHours: 6,
    });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({
      serviceType: 'contract_review',
      priority: 'normal',
      slaWorkingDays: 3,
      noticeWorkingHours: 6,
    });
    assertMatchesContract('updateSlaPolicy', put);
    const again = await call('GET', '/sla-policies', own.tenantAdmin.email);
    expect(again.json().items[0]).toMatchObject({ slaWorkingDays: 3, noticeWorkingHours: 6 });
  });

  it('answers 422 for a number below one', async () => {
    const own = await makeTenant(t.deps);

    const res = await call('PUT', '/sla-policies/contract_review/normal', own.gc.email, {
      slaWorkingDays: 0,
      noticeWorkingHours: 6,
    });

    expect(res.statusCode).toBe(422);
    assertMatchesContract('updateSlaPolicy', res);
  });

  it.each([
    ['261 working days', { slaWorkingDays: 261, noticeWorkingHours: 6 }, 'slaWorkingDays'],
    ['241 notice hours', { slaWorkingDays: 3, noticeWorkingHours: 241 }, 'noticeWorkingHours'],
  ])('answers 422 too_large for %s and writes nothing', async (_name, body, field) => {
    const own = await makeTenant(t.deps);

    const res = await call('PUT', '/sla-policies/contract_review/normal', own.gc.email, body);

    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('validation_failed');
    expect(res.json().errors).toEqual([{ field, code: 'too_large' }]);
    assertMatchesContract('updateSlaPolicy', res);
    const list = await call('GET', '/sla-policies', own.gc.email);
    expect(list.json().items[0]).toMatchObject({ slaWorkingDays: 5, noticeWorkingHours: 8 });
    const events = await t.deps.db
      .selectFrom('audit_events')
      .select('id')
      .where('tenant_id', '=', own.tenantId)
      .where('action', '=', 'sla_policy.updated')
      .execute();
    expect(events).toEqual([]);
  });

  it('accepts the largest allowed numbers, 260 days and 240 hours', async () => {
    const own = await makeTenant(t.deps);

    const res = await call('PUT', '/sla-policies/contract_review/normal', own.gc.email, {
      slaWorkingDays: 260,
      noticeWorkingHours: 240,
    });

    expect(res.statusCode).toBe(200);
    assertMatchesContract('updateSlaPolicy', res);
  });

  it('answers 403 to the IT-Admin and a handler, and 401 without a session', async () => {
    const own = await makeTenant(t.deps);
    const itAdmin = await addUser(t.deps, own, 'Ita', 'it_admin');
    const change = { slaWorkingDays: 3, noticeWorkingHours: 6 };

    for (const email of [itAdmin.email, own.handlerOne.email]) {
      const list = await call('GET', '/sla-policies', email);
      expect(list.statusCode).toBe(403);
      assertMatchesContract('listSlaPolicies', list);
      const put = await call('PUT', '/sla-policies/contract_review/normal', email, change);
      expect(put.statusCode).toBe(403);
      assertMatchesContract('updateSlaPolicy', put);
    }
    const anon = await call('GET', '/sla-policies', null);
    expect(anon.statusCode).toBe(401);
    assertMatchesContract('listSlaPolicies', anon);
  });
});
