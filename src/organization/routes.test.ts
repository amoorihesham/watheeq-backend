import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { builtInDay } from '../../test/support/calendar-days.ts';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { DEMO_INSTANT, liveDay, useTestDeps } from '../../test/support/deps.ts';
import { addActiveOperator } from '../../test/support/operators.ts';
import { submitRequest } from '../../test/support/requests.ts';
import { addRequester, addUser, makeTenant, TEST_PASSWORD } from '../../test/support/tenant.ts';
import {
  dateOfDay,
  deletionDay,
  endDateOnDay,
  lastReadOnlyDay,
  openSuspensionRow,
  setEndsOn,
} from '../../test/support/tenant-lifecycle.ts';
import { readZip } from '../../test/support/zip-reader.ts';
import { buildApp } from '../app.ts';
import { permissionsOf } from '../core/permissions.ts';
import { fixedNow } from '../platform/time/now.ts';
import { acceptRequest } from '../requests/commands/accept-request.ts';
import { buildTenantExport } from './commands/build-tenant-export.ts';
import { cancelTenantEnd } from './commands/cancel-tenant-end.ts';
import { SHORTEST_DAY_MINUTES } from './core/calendar-rules.ts';
import { addDays, riyadhDate } from './core/tenant-lifecycle.ts';

const quietLog = { error: () => {} };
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
    url: '/api/auth/login',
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
    url: `/api${url}`,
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
    nameAr: 'إجازة الشركة',
    nameEn: 'Company holiday',
    startDate: '2031-05-04',
    lengthDays: 1,
    repeats: 'once',
    hours: null,
  };
  const season = {
    ...holiday,
    kind: 'seasonal_hours',
    nameAr: 'دوام الشتاء',
    nameEn: 'Winter hours',
    startDate: '2031-01-01',
    lengthDays: 30,
    hours: { start: '10:00', end: '16:00' },
  };

  it('adds, lists, changes, and removes a day, each reply valid to the contract', async () => {
    const own = await makeTenant(t.deps);
    const admin = own.tenantAdmin.email;

    const added = await call('POST', '/calendar/days', admin, holiday);
    expect(added.statusCode).toBe(201);
    expect(added.json()).toEqual({ id: expect.any(String), builtIn: null, ...holiday });
    assertMatchesContract('addCalendarDay', added);
    const id = added.json().id;

    const listed = await call('GET', '/calendar/days?year=2031', admin);
    expect(listed.statusCode).toBe(200);
    expect(listed.json().items).toContainEqual({
      id,
      builtIn: null,
      ...holiday,
      occurrences: [
        {
          repeatYear: null,
          startDate: '2031-05-04',
          endDate: '2031-05-04',
          lengthDays: 1,
          changed: false,
        },
      ],
    });
    assertMatchesContract('listCalendarDays', listed);
    const defaultYear = await call('GET', '/calendar/days', admin);
    expect(defaultYear.statusCode).toBe(200);
    assertMatchesContract('listCalendarDays', defaultYear);

    const changed = { ...holiday, nameEn: 'Moved day', lengthDays: 2 };
    const put = await call('PUT', `/calendar/days/${id}`, admin, changed);
    expect(put.statusCode).toBe(200);
    expect(put.json()).toEqual({ id, builtIn: null, ...changed });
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

  it('lists a yearly anniversary in 2027, 2028, and 2040 but not 2026, and a once one in 2027 only', async () => {
    const own = await makeTenant(t.deps);
    const admin = own.tenantAdmin.email;
    const anniversary = {
      ...holiday,
      nameAr: 'ذكرى التأسيس',
      nameEn: 'Company anniversary',
      startDate: '2027-02-20',
    };
    const add = async (repeats: string) =>
      (await call('POST', '/calendar/days', admin, { ...anniversary, repeats })).json().id;
    const yearly = await add('yearly');
    const once = await add('once');

    const datesIn = async (year: number) => {
      const res = await call('GET', `/calendar/days?year=${year}`, admin);
      assertMatchesContract('listCalendarDays', res);
      const items: { id: string; occurrences: { startDate: string }[] }[] = res.json().items;
      const of = (id: string) =>
        items.filter((i) => i.id === id).flatMap((i) => i.occurrences.map((o) => o.startDate));
      return { yearly: of(yearly), once: of(once) };
    };

    expect(await datesIn(2026)).toEqual({ yearly: [], once: [] });
    expect(await datesIn(2027)).toEqual({ yearly: ['2027-02-20'], once: ['2027-02-20'] });
    expect(await datesIn(2028)).toEqual({ yearly: ['2028-02-20'], once: [] });
    expect(await datesIn(2040)).toEqual({ yearly: ['2040-02-20'], once: [] });
  });

  it('names each period of a yearly holiday across New Year by the year it starts in', async () => {
    const own = await makeTenant(t.deps);
    const admin = own.tenantAdmin.email;
    const added = await call('POST', '/calendar/days', admin, {
      ...holiday,
      startDate: '2026-12-30',
      lengthDays: 4,
      repeats: 'yearly',
    });

    const listed = await call('GET', '/calendar/days?year=2027', admin);

    assertMatchesContract('listCalendarDays', listed);
    expect(listed.json().items).toEqual([
      expect.objectContaining({
        id: added.json().id,
        occurrences: [
          {
            repeatYear: 2026,
            startDate: '2026-12-30',
            endDate: '2027-01-02',
            lengthDays: 4,
            changed: false,
          },
          {
            repeatYear: 2027,
            startDate: '2027-12-30',
            endDate: '2028-01-02',
            lengthDays: 4,
            changed: false,
          },
        ],
      }),
    ]);
  });

  it('answers 422 with the field code for hours and for an overlap, and accepts a season over Ramadan', async () => {
    const own = await makeTenant(t.deps);
    const admin = own.tenantAdmin.email;

    const hours = await call('POST', '/calendar/days', admin, {
      ...holiday,
      hours: { start: '09:00', end: '12:00' },
    });
    expect(hours.statusCode).toBe(422);
    expect(hours.json().errors).toEqual([{ field: 'hours', code: 'invalid_value' }]);
    assertMatchesContract('addCalendarDay', hours);

    expect((await call('POST', '/calendar/days', admin, season)).statusCode).toBe(201);
    const overlap = await call('POST', '/calendar/days', admin, {
      ...season,
      startDate: '2031-01-30',
      lengthDays: 4,
    });
    expect(overlap.statusCode).toBe(422);
    expect(overlap.json().errors).toEqual([{ field: 'startDate', code: 'overlaps' }]);
    assertMatchesContract('addCalendarDay', overlap);

    // The built-in Ramadan starts on 2027-02-08, and a season may run over it.
    await builtInDay(t.deps, own, 'ramadan');
    const over = await call('POST', '/calendar/days', admin, {
      ...season,
      startDate: '2027-02-01',
    });
    expect(over.statusCode).toBe(201);
  });

  /** The 422 errors of adding the holiday with `change`; an `undefined` value leaves the key out. */
  async function errorsOf(email: string, change: object) {
    const res = await call('POST', '/calendar/days', email, { ...holiday, ...change });
    expect(res.statusCode).toBe(422);
    assertMatchesContract('addCalendarDay', res);
    return res.json().errors;
  }

  it.each([
    ['label', 'company_day'],
    ['endDate', '2031-05-04'],
    ['builtIn', 'national_day'],
    ['occurrences', []],
  ])('answers unknown_field when %s is sent', async (field, value) => {
    expect(await errorsOf(tenant.tenantAdmin.email, { [field]: value })).toEqual([
      { field, code: 'unknown_field' },
    ]);
  });

  it.each(['kind', 'nameAr', 'nameEn', 'startDate', 'lengthDays', 'repeats', 'hours'])(
    'answers required when %s is left out',
    async (field) => {
      expect(await errorsOf(tenant.tenantAdmin.email, { [field]: undefined })).toEqual([
        { field, code: 'required' },
      ]);
    },
  );

  it.each([
    ['nameEn', '', 'too_short'],
    ['nameEn', 'a'.repeat(101), 'too_long'],
    ['nameEn', 'Eid\u202eDay', 'invalid_format'],
    ['nameAr', '   ', 'required'],
    ['lengthDays', 0, 'too_small'],
    ['lengthDays', 84_372, 'too_large'],
    ['kind', 'ramadan', 'invalid_value'],
    ['repeats', 'monthly', 'invalid_value'],
  ])('answers 422 on %s = %j with %s', async (field, value, code) => {
    expect(await errorsOf(tenant.tenantAdmin.email, { [field]: value })).toEqual([{ field, code }]);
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

describe('calendar year routes', () => {
  const holiday = {
    kind: 'holiday',
    nameAr: 'إجازة الشركة',
    nameEn: 'Company holiday',
    startDate: '2027-05-10',
    lengthDays: 1,
    repeats: 'yearly',
    hours: null,
  };

  async function changeYear(
    email: string | null,
    id: string,
    repeatYear: number | string,
    body: object,
  ) {
    const res = await call('PUT', `/calendar/days/${id}/years/${repeatYear}`, email, body);
    assertMatchesContract('changeCalendarDayYear', res);
    return res;
  }
  async function resetYear(email: string | null, id: string, repeatYear: number | string) {
    const res = await call('DELETE', `/calendar/days/${id}/years/${repeatYear}`, email);
    assertMatchesContract('resetCalendarDayYear', res);
    return res;
  }
  /** The entry's periods in the list of one year. */
  async function periodsOf(email: string, id: string, year: number) {
    const res = await call('GET', `/calendar/days?year=${year}`, email);
    assertMatchesContract('listCalendarDays', res);
    const items: { id: string; occurrences: { repeatYear: number; startDate: string }[] }[] =
      res.json().items;
    return items.find((item) => item.id === id)?.occurrences;
  }
  const period = (
    repeatYear: number,
    startDate: string,
    endDate: string,
    lengthDays: number,
    changed = false,
  ) => ({ repeatYear, startDate, endDate, lengthDays, changed });

  // Exit criterion 4 of the calendar plan; the deadline part is in test/calendar-edits.test.ts.
  it('moves the Eid of 2027 by one day and leaves the Eid of 2028, and puts it back', async () => {
    const own = await makeTenant(t.deps);
    const admin = own.itAdmin.email;
    const id = await builtInDay(t.deps, own, 'eid_al_fitr');

    const put = await changeYear(admin, id, 1448, { startDate: '2027-03-10', lengthDays: 4 });

    expect(put.statusCode).toBe(200);
    expect(put.json()).toEqual(period(1448, '2027-03-10', '2027-03-13', 4, true));
    expect(await periodsOf(admin, id, 2027)).toEqual([put.json()]);
    expect(await periodsOf(admin, id, 2028)).toEqual([period(1449, '2028-02-26', '2028-02-29', 4)]);

    const removed = await resetYear(admin, id, 1448);

    expect(removed.statusCode).toBe(204);
    expect(await periodsOf(admin, id, 2027)).toEqual([period(1448, '2027-03-09', '2027-03-12', 4)]);
  });

  // Exit criterion 5 of the calendar plan.
  it('changes either Ramadan of 2030 and either Eid al-Fitr of 2033 alone', async () => {
    const own = await makeTenant(t.deps);
    const admin = own.tenantAdmin.email;
    const ramadan = await builtInDay(t.deps, own, 'ramadan');
    const eid = await builtInDay(t.deps, own, 'eid_al_fitr');
    const change = async (id: string, repeatYear: number, startDate: string, lengthDays: number) =>
      expect((await changeYear(admin, id, repeatYear, { startDate, lengthDays })).statusCode).toBe(
        200,
      );

    await change(ramadan, 1452, '2030-12-27', 29);
    await change(eid, 1455, '2033-12-24', 4);

    expect(await periodsOf(admin, ramadan, 2030)).toEqual([
      period(1451, '2030-01-05', '2030-02-03', 30),
      period(1452, '2030-12-27', '2031-01-24', 29, true),
    ]);
    expect(await periodsOf(admin, eid, 2033)).toEqual([
      period(1454, '2033-01-03', '2033-01-06', 4),
      period(1455, '2033-12-24', '2033-12-27', 4, true),
    ]);

    await change(ramadan, 1451, '2030-01-06', 30);
    await change(eid, 1454, '2033-01-04', 4);

    expect(await periodsOf(admin, ramadan, 2030)).toEqual([
      period(1451, '2030-01-06', '2030-02-04', 30, true),
      period(1452, '2030-12-27', '2031-01-24', 29, true),
    ]);
    expect(await periodsOf(admin, eid, 2033)).toEqual([
      period(1454, '2033-01-04', '2033-01-07', 4, true),
      period(1455, '2033-12-24', '2033-12-27', 4, true),
    ]);
  });

  it('takes the repeatYear the list gave, and answers 404 to any other', async () => {
    const own = await makeTenant(t.deps);
    const admin = own.tenantAdmin.email;
    const id = await builtInDay(t.deps, own, 'eid_al_fitr');
    const [listed] = (await periodsOf(admin, id, 2028)) ?? [];
    const body = { startDate: '2028-02-27', lengthDays: 4 };

    expect((await changeYear(admin, id, listed?.repeatYear ?? 'none', body)).statusCode).toBe(200);
    expect((await resetYear(admin, id, listed?.repeatYear ?? 'none')).statusCode).toBe(204);

    for (const [email, years] of [
      [admin, ['1447', '1388', '2201', 'abc']],
      [own.gc.email, ['1388', '2201', 'abc']],
    ] as const) {
      for (const year of years) {
        for (const res of [
          await changeYear(email, id, year, body),
          await resetYear(email, id, year),
        ]) {
          expect(res.statusCode, year).toBe(404);
          expect(res.json().code).toBe('not_found');
        }
      }
    }
  });

  // The move shifts the expected start of 2028 by more than 183 days, which the year's own dates
  // have no part in: only putting it back lifts the refusal.
  it('lets a holiday be moved over New Year once the year changed there is put back', async () => {
    const own = await makeTenant(t.deps);
    const admin = own.tenantAdmin.email;
    const entry = { ...holiday, startDate: '2028-01-01' };
    const id = (await call('POST', '/calendar/days', admin, entry)).json().id;
    const changed = await changeYear(admin, id, 2028, { startDate: '2028-01-02', lengthDays: 1 });
    expect(changed.statusCode).toBe(200);
    const move = async () => {
      const res = await call('PUT', `/calendar/days/${id}`, admin, {
        ...entry,
        startDate: '2027-12-30',
      });
      assertMatchesContract('updateCalendarDay', res);
      return res;
    };

    const refused = await move();
    expect(refused.statusCode).toBe(422);
    expect(refused.json().errors).toEqual([{ field: 'startDate', code: 'overlaps' }]);
    const again = await changeYear(admin, id, 2028, { startDate: '2027-12-31', lengthDays: 1 });
    expect(again.statusCode).toBe(200);
    const stillRefused = await move();
    expect(stillRefused.statusCode).toBe(422);
    expect(stillRefused.json().errors).toEqual([{ field: 'startDate', code: 'overlaps' }]);
    expect((await resetYear(admin, id, 2028)).statusCode).toBe(204);
    expect((await move()).statusCode).toBe(200);

    expect(await periodsOf(admin, id, 2028)).toEqual([period(2028, '2028-12-30', '2028-12-30', 1)]);
  });

  const good = { startDate: '2027-05-11', lengthDays: 1 };
  it.each([
    ['no startDate', { lengthDays: 1 }, 'startDate', 'required'],
    ['no lengthDays', { startDate: '2027-05-11' }, 'lengthDays', 'required'],
    ['an endDate', { ...good, endDate: '2027-05-11' }, 'endDate', 'unknown_field'],
    ['hours', { ...good, hours: null }, 'hours', 'unknown_field'],
    ['a name', { ...good, nameEn: 'Other' }, 'nameEn', 'unknown_field'],
    ['a length of 0', { ...good, lengthDays: 0 }, 'lengthDays', 'too_small'],
    ['a length of 84,372', { ...good, lengthDays: 84_372 }, 'lengthDays', 'too_large'],
    ['a start before 1970', { ...good, startDate: '1969-12-31' }, 'startDate', 'invalid_value'],
    ['a start after 2200', { ...good, startDate: '2201-01-01' }, 'startDate', 'invalid_value'],
    ['a start past the next year', { ...good, startDate: '2028-05-10' }, 'startDate', 'overlaps'],
  ])('refuses %s with 422 on the field', async (_name, body, field, code) => {
    const own = await makeTenant(t.deps);
    const admin = own.tenantAdmin.email;
    const id = (await call('POST', '/calendar/days', admin, holiday)).json().id;

    const res = await changeYear(admin, id, 2027, body);

    expect(res.statusCode).toBe(422);
    expect(res.json().errors).toEqual([{ field, code }]);
    expect(await periodsOf(admin, id, 2027)).toEqual([period(2027, '2027-05-10', '2027-05-10', 1)]);
  });

  it('answers 422 to a season on another season, and 409 to a reset onto one', async () => {
    const own = await makeTenant(t.deps);
    const admin = own.tenantAdmin.email;
    const summer = {
      ...holiday,
      kind: 'seasonal_hours',
      startDate: '2027-07-01',
      lengthDays: 62,
      hours: { start: '07:00', end: '14:00' },
    };
    const id = (await call('POST', '/calendar/days', admin, summer)).json().id;
    const moved = await changeYear(admin, id, 2028, { startDate: '2028-10-01', lengthDays: 30 });
    expect(moved.statusCode).toBe(200);
    const other = { ...summer, startDate: '2028-07-10', lengthDays: 3, repeats: 'once' };
    expect((await call('POST', '/calendar/days', admin, other)).statusCode).toBe(201);

    const onto = await changeYear(admin, id, 2028, { startDate: '2028-07-12', lengthDays: 3 });
    const back = await resetYear(admin, id, 2028);

    expect(onto.statusCode).toBe(422);
    expect(onto.json().errors).toEqual([{ field: 'startDate', code: 'overlaps' }]);
    expect(back.statusCode).toBe(409);
    expect(back.json().code).toBe('invalid_transition');
  });

  // From 2027-01-02, 730 days end on 2028-12-31; one more reaches 1 January 2029.
  it('lets one year run for longer than a year, up to the year after it', async () => {
    const own = await makeTenant(t.deps);
    const admin = own.tenantAdmin.email;
    const newYear = { ...holiday, startDate: '2027-01-01' };
    const id = (await call('POST', '/calendar/days', admin, newYear)).json().id;
    const run = (lengthDays: number) =>
      changeYear(admin, id, 2028, { startDate: '2027-01-02', lengthDays });

    const fits = await run(730);
    const over = await run(731);

    expect(fits.statusCode).toBe(200);
    assertMatchesContract('changeCalendarDayYear', fits);
    expect(over.statusCode).toBe(422);
    expect(over.json().errors).toEqual([{ field: 'startDate', code: 'overlaps' }]);
    assertMatchesContract('changeCalendarDayYear', over);
  });

  it('answers 403 to the GC and a handler, and 401 without a session', async () => {
    const own = await makeTenant(t.deps);
    const id = (await call('POST', '/calendar/days', own.tenantAdmin.email, holiday)).json().id;

    for (const [email, status, code] of [
      [own.gc.email, 403, 'forbidden'],
      [own.handlerOne.email, 403, 'forbidden'],
      [null, 401, 'unauthenticated'],
    ] as const) {
      for (const res of [
        await changeYear(email, id, 2027, good),
        await resetYear(email, id, 2027),
      ]) {
        expect(res.statusCode).toBe(status);
        expect(res.json().code).toBe(code);
      }
    }
  });
});

describe('calendar suggestion routes', () => {
  const eid = {
    builtIn: 'eid_al_adha',
    kind: 'holiday',
    nameAr: 'عيد الأضحى',
    nameEn: 'Eid al-Adha',
    startDate: '2027-05-16',
    lengthDays: 4,
    repeats: 'yearly',
    hours: null,
  };
  const marks = (res: { json(): { items: { builtIn: string }[] } }) =>
    res.json().items.map((item) => item.builtIn);

  // Exit criterion 3 of the calendar plan; the deadline part is in test/calendar-edits.test.ts.
  it('starts a new tenant with no entry and five suggestions, and lists Eid al-Fitr every year once picked', async () => {
    const own = await makeTenant(t.deps);
    const admin = own.itAdmin.email;
    const occurrencesOf = async (year: number) => {
      const listed = await call('GET', `/calendar/days?year=${year}`, admin);
      expect(listed.statusCode).toBe(200);
      assertMatchesContract('listCalendarDays', listed);
      return listed.json().items.map((item: { occurrences: object[] }) => item.occurrences);
    };

    for (const year of [2026, 2027, 2028]) expect(await occurrencesOf(year)).toEqual([]);
    const suggestions = await call('GET', '/calendar/suggestions', admin);
    expect(
      suggestions
        .json()
        .items.map((item: { builtIn: string; startDate: string }) => [
          item.builtIn,
          item.startDate,
        ]),
    ).toEqual([
      ['ramadan', '2027-02-08'],
      ['founding_day', '2027-02-22'],
      ['eid_al_fitr', '2027-03-09'],
      ['eid_al_adha', '2027-05-16'],
      ['national_day', '2027-09-23'],
    ]);

    const picked = await call('POST', '/calendar/suggestions/eid_al_fitr/accept', admin);
    expect(picked.statusCode).toBe(201);

    expect(await occurrencesOf(2027)).toEqual([
      [
        {
          repeatYear: 1448,
          startDate: '2027-03-09',
          endDate: '2027-03-12',
          lengthDays: 4,
          changed: false,
        },
      ],
    ]);
    expect(await occurrencesOf(2028)).toEqual([
      [
        {
          repeatYear: 1449,
          startDate: '2028-02-26',
          endDate: '2028-02-29',
          lengthDays: 4,
          changed: false,
        },
      ],
    ]);
  });

  it('lists and picks as the Tenant-Admin, each reply valid to the contract', async () => {
    const own = await makeTenant(t.deps);
    const admin = own.tenantAdmin.email;

    const listed = await call('GET', '/calendar/suggestions', admin);
    expect(listed.statusCode).toBe(200);
    expect(marks(listed)).toEqual([
      'ramadan',
      'founding_day',
      'eid_al_fitr',
      'eid_al_adha',
      'national_day',
    ]);
    expect(listed.json().items[3]).toEqual(eid);
    assertMatchesContract('listCalendarSuggestions', listed);

    const picked = await call('POST', '/calendar/suggestions/eid_al_adha/accept', admin);
    expect(picked.statusCode).toBe(201);
    expect(picked.json()).toEqual({ id: expect.any(String), ...eid });
    assertMatchesContract('acceptCalendarSuggestion', picked);

    const again = await call('POST', '/calendar/suggestions/eid_al_adha/accept', admin);
    expect(again.statusCode).toBe(404);
    expect(again.json().code).toBe('not_found');
    assertMatchesContract('acceptCalendarSuggestion', again);

    const after = await call('GET', '/calendar/suggestions', admin);
    expect(marks(after)).toEqual(['ramadan', 'founding_day', 'eid_al_fitr', 'national_day']);
    assertMatchesContract('listCalendarSuggestions', after);
  });

  // Exit criterion 11 of the calendar plan; the deadline part is in test/calendar-edits.test.ts.
  it('offers the Eid al-Adha the IT-Admin deleted and brings back its Hijri dates on a pick', async () => {
    const own = await makeTenant(t.deps);
    const admin = own.itAdmin.email;
    for (const builtIn of ['ramadan', 'founding_day', 'eid_al_fitr', 'national_day'] as const) {
      await builtInDay(t.deps, own, builtIn);
    }
    const id = await builtInDay(t.deps, own, 'eid_al_adha');

    expect((await call('DELETE', `/calendar/days/${id}`, admin)).statusCode).toBe(204);
    expect((await call('GET', '/calendar/suggestions', admin)).json().items).toEqual([eid]);
    expect((await call('POST', '/calendar/suggestions/eid_al_adha/accept', admin)).statusCode).toBe(
      201,
    );

    for (const [year, repeatYear, startDate, endDate] of [
      [2027, 1448, '2027-05-16', '2027-05-19'],
      [2028, 1449, '2028-05-05', '2028-05-08'],
    ]) {
      const listed = await call('GET', `/calendar/days?year=${year}`, admin);
      const items: { builtIn: string | null; occurrences: object[] }[] = listed.json().items;
      expect(items.find((item) => item.builtIn === 'eid_al_adha')?.occurrences).toEqual([
        { repeatYear, startDate, endDate, lengthDays: 4, changed: false },
      ]);
    }
  });

  it.each(['eid', 'Ramadan', '01933b71-0000-7000-8000-0000000000c1'])(
    'answers 404 to a pick of %s, for the Tenant-Admin and for the GC',
    async (code) => {
      for (const email of [tenant.tenantAdmin.email, tenant.gc.email]) {
        const res = await call('POST', `/calendar/suggestions/${code}/accept`, email);
        expect(res.statusCode).toBe(404);
        expect(res.json().code).toBe('not_found');
        assertMatchesContract('acceptCalendarSuggestion', res);
      }
    },
  );

  it('answers 403 to the GC and a handler, and 401 without a session', async () => {
    const calls = [
      ['listCalendarSuggestions', 'GET', '/calendar/suggestions'],
      ['acceptCalendarSuggestion', 'POST', '/calendar/suggestions/national_day/accept'],
    ] as const;
    for (const [operationId, method, url] of calls) {
      for (const [email, status, code] of [
        [tenant.gc.email, 403, 'forbidden'],
        [tenant.handlerOne.email, 403, 'forbidden'],
        [null, 401, 'unauthenticated'],
      ] as const) {
        const res = await call(method, url, email);
        expect(res.statusCode).toBe(status);
        expect(res.json().code).toBe(code);
        assertMatchesContract(operationId, res);
      }
    }
  });
});

/*
 * A company closes for as long as it wants and every page of its requests keeps answering
 * (FR-1.15). The request is accepted on Sunday 2026-11-08 at 10:00, the pinned instant; its ten
 * working days are 90 hours, and 47 are left when the company closes on the 15th. The week is
 * Sunday to Thursday, 08:00 to 17:00, unless a row says otherwise. Each deadline was counted by
 * hand.
 */
describe('a closure of any length', () => {
  const closure = (startDate: string, lengthDays: number, repeats: 'once' | 'yearly' = 'once') => ({
    kind: 'holiday',
    nameAr: 'إغلاق',
    nameEn: 'Closure',
    startDate,
    lengthDays,
    repeats,
    hours: null,
  });
  const thursdaysOnly = {
    timezone: 'Asia/Riyadh',
    workDays: ['thursday'],
    workingHours: { start: '08:00', end: '17:00' },
  };

  it.each([
    ['366 days once', [closure('2026-11-15', 366)], null, '2027-11-23T07:00:00.000Z'],
    [
      '412 days and then all of 2028',
      [closure('2026-11-15', 412), closure('2028-01-01', 366)],
      null,
      '2029-01-08T07:00:00.000Z',
    ],
    [
      '365 days every year',
      [closure('2026-11-15', 365, 'yearly')],
      null,
      '2056-11-14T07:00:00.000Z',
    ],
    ['to the end of 2200', [closure('2026-11-15', 63599)], null, '2201-01-08T07:00:00.000Z'],
    [
      'every day of every year',
      [closure('2026-11-15', 365, 'yearly'), closure('2026-11-14', 1, 'yearly')],
      null,
      '2201-01-08T07:00:00.000Z',
    ],
    [
      'all but a few days of every year, on a week of one day',
      [closure('2027-01-01', 360, 'yearly')],
      thursdaysOnly,
      '2028-12-28T14:00:00.000Z',
    ],
  ])('accepts %s, and the request pages still answer', async (_name, closures, week, deadline) => {
    const own = await makeTenant(t.deps);
    const admin = own.tenantAdmin.email;
    const { id } = await submitRequest(t.deps, own, 'Sara');
    const gc = {
      tenantId: own.tenantId,
      userId: own.gc.id,
      roles: ['gc' as const],
      permissions: permissionsOf(['gc']),
    };
    await acceptRequest(t.deps, gc, id, { handlerId: own.handlerOne.id });

    for (const entry of closures) {
      const added = await call('POST', '/calendar/days', admin, entry);
      expect(added.statusCode).toBe(201);
      assertMatchesContract('addCalendarDay', added);
    }
    if (week) {
      const cut = await call('PUT', '/calendar', admin, week);
      expect(cut.statusCode).toBe(200);
      assertMatchesContract('updateCalendar', cut);
    }

    const open = await call('GET', '/requests?queue=open', own.gc.email);
    const detail = await call('GET', `/requests/${id}`, own.gc.email);
    const mine = await call('GET', '/requests', own.handlerOne.email);
    const oversight = await call('GET', '/oversight', own.gc.email);

    expect([open, detail, mine, oversight].map((res) => res.statusCode)).toEqual([
      200, 200, 200, 200,
    ]);
    expect(detail.json().clock.deadlineAt).toBe(deadline);
    assertMatchesContract('listRequests', open);
    assertMatchesContract('getRequest', detail);
    assertMatchesContract('listRequests', mine);
    assertMatchesContract('getOversight', oversight);
  });
});

describe('the shortest working day (FR-1.16)', () => {
  const short = { start: '08:00', end: '08:59' };
  const week = (workingHours: { start: string; end: string }) => ({
    timezone: 'Asia/Riyadh',
    workDays: ['sunday'],
    workingHours,
  });
  const season = {
    kind: 'seasonal_hours',
    nameAr: 'دوام الصيف',
    nameEn: 'Summer hours',
    startDate: '2027-07-01',
    lengthDays: 30,
    repeats: 'once',
    hours: { start: '08:00', end: '09:00' },
  };

  it('answers 422 to 59 minutes on each of the three writes', async () => {
    const own = await makeTenant(t.deps);
    const admin = own.tenantAdmin.email;
    const added = await call('POST', '/calendar/days', admin, season);
    expect(added.statusCode).toBe(201);

    const writes = [
      ['updateCalendar', 'workingHours', await call('PUT', '/calendar', admin, week(short))],
      [
        'addCalendarDay',
        'hours',
        await call('POST', '/calendar/days', admin, {
          ...season,
          startDate: '2028-07-01',
          hours: short,
        }),
      ],
      [
        'updateCalendarDay',
        'hours',
        await call('PUT', `/calendar/days/${added.json().id}`, admin, { ...season, hours: short }),
      ],
    ] as const;

    for (const [operation, field, res] of writes) {
      expect(res.statusCode, operation).toBe(422);
      expect(res.json().errors).toEqual([{ field, code: 'invalid_value' }]);
      assertMatchesContract(operation, res);
    }
  });

  it('publishes the number on the three operations that take hours', () => {
    const contract = parse(
      readFileSync(new URL('../../contracts/openapi.yaml', import.meta.url), 'utf8'),
    );
    const operations = [
      contract.paths['/calendar'].put,
      contract.paths['/calendar/days'].post,
      contract.paths['/calendar/days/{id}'].put,
    ];

    expect(operations.map((o) => [o.operationId, o['x-shortest-day-minutes']])).toEqual([
      ['updateCalendar', SHORTEST_DAY_MINUTES],
      ['addCalendarDay', SHORTEST_DAY_MINUTES],
      ['updateCalendarDay', SHORTEST_DAY_MINUTES],
    ]);
    expect(SHORTEST_DAY_MINUTES).toBe(60);
  });

  /*
   * 260 days of 9 hours are 2,340 hours. Accepted on Sunday 2026-11-08 at 10:00, so the first
   * Sunday of 08:00 to 09:00 is 15 November; 2,339 weeks later is Sunday 13 September 2071.
   */
  it('gives the largest SLA a deadline on a week of one hour', async () => {
    const own = await makeTenant(t.deps);
    const policy = await call('PUT', '/sla-policies/legal_opinion/normal', own.gc.email, {
      slaWorkingDays: 260,
      noticeWorkingHours: 8,
    });
    expect(policy.statusCode).toBe(200);
    const { id } = await submitRequest(t.deps, own, 'Sara');
    const gc = {
      tenantId: own.tenantId,
      userId: own.gc.id,
      roles: ['gc' as const],
      permissions: permissionsOf(['gc']),
    };
    await acceptRequest(t.deps, gc, id, { handlerId: own.handlerOne.id });

    const cut = await call(
      'PUT',
      '/calendar',
      own.tenantAdmin.email,
      week({ start: '08:00', end: '09:00' }),
    );
    const detail = await call('GET', `/requests/${id}`, own.gc.email);

    expect([cut.statusCode, detail.statusCode]).toEqual([200, 200]);
    expect(detail.json().clock.deadlineAt).toBe('2071-09-13T06:00:00.000Z');
    assertMatchesContract('getRequest', detail);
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

/**
 * getTenantExport, GET /tenant-export (FR-8.12b). Guards, each removed alone at its line in get-tenant-export.ts
 * and restored after (results in docs/phases/phase-11.md notes): the `tenant.export` check, the
 * read-only window, the `ready` status, the current `ends_on` of the lookup, and the tenant of the
 * lookup (the last one in test/tenant-isolation.test.ts).
 */
const TODAY = riyadhDate(DEMO_INSTANT);
const DAY_MS = 86_400_000;
const apps: ReturnType<typeof buildApp>[] = [];

function appAt(now: Date) {
  const built = buildApp({ ...t.deps, now: fixedNow(now) });
  apps.push(built);
  return built;
}

afterAll(async () => {
  await Promise.all(apps.map((a) => a.close()));
});

async function ask(email: string, at = app) {
  const login = await at.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: TEST_PASSWORD },
    headers: { origin: t.deps.config.APP_BASE_URL },
  });
  const session = login.cookies[0];
  return at.inject({
    method: 'GET',
    url: '/api/tenant-export',
    headers: session ? { cookie: `${session.name}=${session.value}` } : {},
  });
}

const newTenant = () => makeTenant(t.deps, { domain: `export-${randomUUID()}.sa` });

/** Rows a refused call must not touch, as counts. */
async function written(tenantId: string) {
  const count = async (table: 'audit_events' | 'outbox_emails' | 'tenant_exports') => {
    const { n } = await t.deps.db
      .selectFrom(table)
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('tenant_id', '=', tenantId)
      .executeTakeFirstOrThrow();
    return n;
  };
  return [await count('audit_events'), await count('outbox_emails'), await count('tenant_exports')];
}

/** The tenant ends on `endsOn` and its export for that date is built and stored. */
async function endedAndBuilt(tenantId: string, endsOn = TODAY) {
  await setEndsOn(t.ownerDb, tenantId, endsOn);
  await buildTenantExport(t.deps, { tenantId, endsOn });
}

const startedBuilding = (tenantId: string, endsOn: string) =>
  t.deps.db
    .insertInto('tenant_exports')
    .values({
      tenant_id: tenantId,
      ends_on: endsOn,
      next_attempt_at: DEMO_INSTANT,
      created_at: DEMO_INSTANT,
    })
    .execute();

describe('GET /tenant-export', () => {
  it('gives the GC a one-hour link that downloads the archive, matching the contract', async () => {
    // The app runs at the real time here, so `expiresAt` and the end date are today's.
    const issuedAt = new Date();
    const today = riyadhDate(issuedAt);
    const site = await newTenant();
    await endedAndBuilt(site.tenantId, today);

    const res = await ask(site.gc.email, appAt(issuedAt));

    expect(res.statusCode).toBe(200);
    assertMatchesContract('getTenantExport', res);
    const { url, expiresAt, sizeBytes, deletesOn } = res.json();
    expect(new URL(url).searchParams.get('X-Amz-Expires')).toBe('3600');
    expect(new URL(url).pathname).toMatch(
      new RegExp(`/exports/${site.tenantId}/${today}/[0-9a-f-]{36}/export\\.zip$`),
    );
    expect(expiresAt).toBe(new Date(issuedAt.getTime() + 3_600_000).toISOString());
    expect(deletesOn).toBe(dateOfDay(today, deletionDay));
    const stored = await fetch(url);
    expect(stored.status).toBe(200);
    expect(stored.headers.get('content-disposition')).toContain(`watheeq-export-${today}.zip`);
    const bytes = Buffer.from(await stored.arrayBuffer());
    expect(bytes.length).toBe(sizeBytes);
    const archive = await readZip(bytes);
    expect(JSON.parse(archive.get('export.json')?.toString() ?? '')).toEqual({ formatVersion: 1 });
  });

  it('gives a link the store opens while the app clock is pinned to 2026-11-08', async () => {
    const site = await newTenant();
    await endedAndBuilt(site.tenantId, '2026-11-08');

    const res = await ask(site.gc.email);

    expect(res.statusCode).toBe(200);
    assertMatchesContract('getTenantExport', res);
    const { url, sizeBytes } = res.json();
    expect(new URL(url).searchParams.get('X-Amz-Expires')).toBe('3600');
    const stored = await fetch(url, { signal: AbortSignal.timeout(4_000) });
    const bytes = Buffer.from(await stored.arrayBuffer());
    expect(stored.status, bytes.toString('utf8', 0, 500)).toBe(200);
    expect(stored.headers.get('content-disposition')).toMatch(
      /^attachment;.*watheeq-export-2026-11-08\.zip/,
    );
    expect(bytes.length).toBe(sizeBytes);
    const archive = await readZip(bytes);
    expect(JSON.parse(archive.get('export.json')?.toString() ?? '')).toEqual({ formatVersion: 1 });
  });

  it('says the link expires one hour after the pinned instant', async () => {
    const site = await newTenant();
    await endedAndBuilt(site.tenantId, '2026-11-08');

    const res = await ask(site.gc.email);

    expect(res.statusCode).toBe(200);
    expect(res.json().expiresAt).toBe('2026-11-08T08:00:00.000Z');
  });

  it('links the file the row names, also one stored with no build folder', async () => {
    const site = await newTenant();
    await setEndsOn(t.ownerDb, site.tenantId, TODAY);
    await startedBuilding(site.tenantId, TODAY);
    const oldKey = `exports/${site.tenantId}/${TODAY}/export.zip`;
    await t.deps.db
      .updateTable('tenant_exports')
      .set({ status: 'ready', storage_key: oldKey, size_bytes: 10, built_at: DEMO_INSTANT })
      .where('tenant_id', '=', site.tenantId)
      .execute();

    const res = await ask(site.gc.email);

    expect(res.statusCode).toBe(200);
    expect(new URL(res.json().url).pathname.endsWith(`/${oldKey}`)).toBe(true);
  });

  it('answers 409 export_not_ready while the export is building and when none was started', async () => {
    const building = await newTenant();
    await setEndsOn(t.ownerDb, building.tenantId, TODAY);
    await startedBuilding(building.tenantId, TODAY);
    const none = await newTenant();
    await setEndsOn(t.ownerDb, none.tenantId, TODAY);
    // A building row names its build's file, also after a failure: the status alone says "not ready".
    const named = await newTenant();
    await setEndsOn(t.ownerDb, named.tenantId, TODAY);
    await startedBuilding(named.tenantId, TODAY);
    await t.deps.db
      .updateTable('tenant_exports')
      .set({ storage_key: `exports/${named.tenantId}/${TODAY}/export.zip`, size_bytes: 10 })
      .where('tenant_id', '=', named.tenantId)
      .execute();
    const before = [await written(building.tenantId), await written(none.tenantId)];

    for (const site of [building, none, named]) {
      const res = await ask(site.gc.email);
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('export_not_ready');
      assertMatchesContract('getTenantExport', res);
    }

    expect([await written(building.tenantId), await written(none.tenantId)]).toEqual(before);
  });

  it('answers 404 for a tenant with no end date, an end date to come, and a cancelled end', async () => {
    const open = await newTenant();
    const future = await newTenant();
    await endedAndBuilt(future.tenantId, addDays(TODAY, 1));
    const cancelled = await newTenant();
    await endedAndBuilt(cancelled.tenantId);
    await setEndsOn(t.ownerDb, cancelled.tenantId, null);
    const before = [await written(open.tenantId), await written(cancelled.tenantId)];

    for (const site of [open, future, cancelled]) {
      const res = await ask(site.gc.email);
      expect(res.statusCode).toBe(404);
      expect(res.json().code).toBe('not_found');
      assertMatchesContract('getTenantExport', res);
    }

    expect([await written(open.tenantId), await written(cancelled.tenantId)]).toEqual(before);
  });

  it('serves the export of the current end date only, never the one of a cancelled end', async () => {
    const site = await newTenant();
    await endedAndBuilt(site.tenantId, endDateOnDay(TODAY, 4));
    await setEndsOn(t.ownerDb, site.tenantId, null);
    await setEndsOn(t.ownerDb, site.tenantId, TODAY);
    await startedBuilding(site.tenantId, TODAY);

    const res = await ask(site.gc.email);

    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('export_not_ready');
  });

  it('answers 404 after the end is cancelled, since there is no end and the row is gone', async () => {
    const site = await newTenant();
    // The cancel reads the database's own date too, so this case runs on the database's day.
    const day = await liveDay(t.deps.db);
    const live = appAt(day.instant);
    await endedAndBuilt(site.tenantId, day.date);
    expect((await ask(site.gc.email, live)).statusCode).toBe(200);
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });

    await cancelTenantEnd(
      { ...t.deps, now: fixedNow(day.instant) },
      { operatorId: operator.operatorId, role: 'owner' },
      site.tenantId,
      quietLog,
    );

    const res = await ask(site.gc.email, live);
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('not_found');
    assertMatchesContract('getTenantExport', res);
    const rows = await t.deps.db
      .selectFrom('tenant_exports')
      .select('ends_on')
      .where('tenant_id', '=', site.tenantId)
      .execute();
    expect(rows).toEqual([]);
  });

  it('answers from day 1 through the last read-only day even when the tenant is also suspended', async () => {
    const site = await newTenant();
    await endedAndBuilt(site.tenantId);
    await openSuspensionRow(t.deps.db, site.tenantId, DEMO_INSTANT);

    for (const day of [1, lastReadOnlyDay]) {
      const at = appAt(new Date(DEMO_INSTANT.getTime() + (day - 1) * DAY_MS));
      expect((await ask(site.gc.email, at)).statusCode, `day ${day}`).toBe(200);
    }
  });

  it('is not reachable on the deletion day: the session is refused before the operation runs', async () => {
    const site = await newTenant();
    await endedAndBuilt(site.tenantId);
    const due = appAt(new Date(DEMO_INSTANT.getTime() + (deletionDay - 1) * DAY_MS));

    expect((await ask(site.gc.email, due)).statusCode).toBe(401);
  });

  it('answers 403 to everyone but the GC, whatever the state of the export', async () => {
    const site = await newTenant();
    await endedAndBuilt(site.tenantId);
    const sami = await addRequester(t.deps, site, 'Sami');
    const before = await written(site.tenantId);

    for (const email of [
      site.handlerOne.email,
      site.tenantAdmin.email,
      site.itAdmin.email,
      sami.email,
    ]) {
      const res = await ask(email);
      expect(res.statusCode, email).toBe(403);
      expect(res.json().code).toBe('forbidden');
    }

    expect(await written(site.tenantId)).toEqual(before);
  });

  it('answers 401 without a session', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/tenant-export' });
    expect(res.statusCode).toBe(401);
  });
});
