import { describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import { builtInDay, insertChangedYear, insertDay } from '../../../test/support/calendar-days.ts';
import { useTestDeps } from '../../../test/support/deps.ts';
import { heldOpen, waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import { makeTenant } from '../../../test/support/tenant.ts';
import { Refusal } from '../../core/refusal.ts';
import { listCalendarDays } from '../settings.ts';
import { addCalendarDay } from './add-calendar-day.ts';

const t = useTestDeps();
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const adminOf = (tenant: Tenant) =>
  testActor(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']);

const holiday = (change: object = {}) => ({
  kind: 'holiday' as const,
  nameAr: 'إجازة الشركة',
  nameEn: 'Company holiday',
  startDate: '2027-05-04',
  lengthDays: 1,
  repeats: 'once' as const,
  hours: null,
  ...change,
});
const season = (change: object = {}) => ({
  kind: 'seasonal_hours' as const,
  nameAr: 'دوام الشتاء',
  nameEn: 'Winter hours',
  startDate: '2031-01-01',
  lengthDays: 30,
  repeats: 'once' as const,
  hours: { start: '10:00', end: '16:00' },
  ...change,
});
/** "Company anniversary", 20 February, one day. */
const anniversary = (repeats: 'once' | 'yearly') =>
  holiday({
    nameAr: 'ذكرى التأسيس',
    nameEn: 'Company anniversary',
    startDate: '2027-02-20',
    repeats,
  });

/** The tenant's entries of `year`; a fresh tenant holds none. */
const daysOf = async (tenant: Tenant, year: number) =>
  (await listCalendarDays(t.deps, adminOf(tenant), { year })).items;

/** The first dates and lengths that the entry `id` has in `year`; empty when it is not listed. */
const occurrencesOf = async (tenant: Tenant, id: string, year: number) =>
  (await daysOf(tenant, year))
    .filter((day) => day.id === id)
    .flatMap((day) => day.occurrences.map((o) => [o.startDate, o.endDate, o.lengthDays]));

const dayEvents = (tenant: Tenant) =>
  t.deps.db
    .selectFrom('audit_events')
    .select(['actor_id', 'target_type', 'target_id', 'data'])
    .where('tenant_id', '=', tenant.tenantId)
    .where('action', '=', 'calendar_day.added')
    .execute();

async function refusalOf(work: Promise<unknown>) {
  const error = await work.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Refusal);
  return error as Refusal;
}

describe('addCalendarDay', () => {
  it('adds a holiday, its names trimmed, and writes calendar_day.added with its seven values', async () => {
    const own = await makeTenant(t.deps);

    const id = await addCalendarDay(
      t.deps,
      adminOf(own),
      holiday({ nameAr: '  إجازة الشركة ', nameEn: ' Company holiday  ', startDate: '2031-05-04' }),
    );

    expect(await daysOf(own, 2031)).toContainEqual({
      id,
      kind: 'holiday',
      builtIn: null,
      nameAr: 'إجازة الشركة',
      nameEn: 'Company holiday',
      startDate: '2031-05-04',
      lengthDays: 1,
      repeats: 'once',
      hours: null,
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
    expect(await dayEvents(own)).toEqual([
      {
        actor_id: own.tenantAdmin.id,
        target_type: 'calendar_day',
        target_id: id,
        data: {
          kind: 'holiday',
          builtIn: null,
          repeats: 'once',
          startDate: '2031-05-04',
          lengthDays: 1,
          startTime: null,
          endTime: null,
        },
      },
    ]);
  });

  it('stores a backdated holiday (Q5)', async () => {
    const own = await makeTenant(t.deps);

    const id = await addCalendarDay(t.deps, adminOf(own), holiday({ startDate: '2001-03-05' }));

    expect(await occurrencesOf(own, id, 2001)).toEqual([['2001-03-05', '2001-03-05', 1]]);
  });

  it('lists a yearly entry in its first year and every later one, not before, and a once one in its year only', async () => {
    const own = await makeTenant(t.deps);

    const yearly = await addCalendarDay(t.deps, adminOf(own), anniversary('yearly'));
    const once = await addCalendarDay(t.deps, adminOf(own), anniversary('once'));

    expect(await occurrencesOf(own, yearly, 2026)).toEqual([]);
    expect(await occurrencesOf(own, yearly, 2027)).toEqual([['2027-02-20', '2027-02-20', 1]]);
    expect(await occurrencesOf(own, yearly, 2028)).toEqual([['2028-02-20', '2028-02-20', 1]]);
    expect(await occurrencesOf(own, yearly, 2040)).toEqual([['2040-02-20', '2040-02-20', 1]]);
    expect(await occurrencesOf(own, once, 2026)).toEqual([]);
    expect(await occurrencesOf(own, once, 2027)).toEqual([['2027-02-20', '2027-02-20', 1]]);
    expect(await occurrencesOf(own, once, 2028)).toEqual([]);
    expect(await occurrencesOf(own, once, 2040)).toEqual([]);
  });

  it('lists a range from 2026-12-30 to 2027-01-02 under 2026 and under 2027', async () => {
    const own = await makeTenant(t.deps);

    const id = await addCalendarDay(
      t.deps,
      adminOf(own),
      holiday({ nameEn: 'Year end', startDate: '2026-12-30', lengthDays: 4 }),
    );

    expect((await daysOf(own, 2026)).map((d) => d.id)).toContain(id);
    expect((await daysOf(own, 2027)).map((d) => d.id)).toContain(id);
    expect((await daysOf(own, 2028)).map((d) => d.id)).not.toContain(id);
  });

  it('lists a yearly entry across New Year once, with both of its periods, whole', async () => {
    const own = await makeTenant(t.deps);

    const id = await addCalendarDay(
      t.deps,
      adminOf(own),
      holiday({ startDate: '2026-12-30', lengthDays: 4, repeats: 'yearly' }),
    );

    expect((await daysOf(own, 2027)).filter((d) => d.id === id)).toHaveLength(1);
    expect(await occurrencesOf(own, id, 2027)).toEqual([
      ['2026-12-30', '2027-01-02', 4],
      ['2027-12-30', '2028-01-02', 4],
    ]);
  });

  it('orders the list by the first period in the year, not by the first date', async () => {
    const own = await makeTenant(t.deps);

    const december = await addCalendarDay(
      t.deps,
      adminOf(own),
      holiday({ startDate: '2020-12-01', repeats: 'yearly' }),
    );
    const may = await addCalendarDay(
      t.deps,
      adminOf(own),
      holiday({ startDate: '2027-05-01', repeats: 'yearly' }),
    );

    const ids = (await daysOf(own, 2027)).map((d) => d.id);
    expect(ids.filter((id) => id === may || id === december)).toEqual([may, december]);
  });

  it('stores seasonal hours and writes them as startTime and endTime', async () => {
    const own = await makeTenant(t.deps);

    await addCalendarDay(t.deps, adminOf(own), season({ hours: { start: '09:00', end: '14:00' } }));

    expect((await dayEvents(own))[0]?.data).toMatchObject({
      kind: 'seasonal_hours',
      builtIn: null,
      startTime: '09:00',
      endTime: '14:00',
    });
  });

  it.each([
    [
      'a holiday with hours',
      holiday({ hours: { start: '09:00', end: '12:00' } }),
      'hours',
      'invalid_value',
    ],
    ['seasonal hours without hours', season({ hours: null }), 'hours', 'invalid_value'],
    ['a name of only spaces', holiday({ nameAr: '   ' }), 'nameAr', 'required'],
    [
      'a yearly holiday of 366 days',
      holiday({ lengthDays: 366, repeats: 'yearly' }),
      'lengthDays',
      'invalid_value',
    ],
    [
      'a season sharing days with the one there',
      season({ startDate: '2031-07-30', lengthDays: 2 }),
      'startDate',
      'overlaps',
    ],
  ])('refuses %s with 422 and writes nothing', async (_name, input, field, code) => {
    const own = await makeTenant(t.deps);
    await insertDay(t.deps.db, own.tenantId, {
      startDate: '2031-07-01',
      lengthDays: 30,
      hours: { start: '07:00', end: '14:00' },
    });
    const before = await daysOf(own, 2031);

    const refusal = await refusalOf(addCalendarDay(t.deps, adminOf(own), input));

    expect(refusal).toMatchObject({ kind: 'invalid', code: 'validation_failed' });
    expect(refusal.errors).toEqual([{ field, code }]);
    expect(await dayEvents(own)).toEqual([]);
    expect(await daysOf(own, 2031)).toEqual(before);
  });

  it('judges a season against the changed year of the one there', async () => {
    const own = await makeTenant(t.deps);
    const admin = adminOf(own);
    const summer = await addCalendarDay(
      t.deps,
      admin,
      season({ startDate: '2027-07-01', lengthDays: 62, repeats: 'yearly' }),
    );
    await insertChangedYear(t.deps.db, own.tenantId, summer, {
      repeatYear: 2028,
      startDate: '2028-10-01',
      lengthDays: 30,
    });

    const refusal = await refusalOf(
      addCalendarDay(t.deps, admin, season({ startDate: '2028-10-30', lengthDays: 3 })),
    );
    const free = await addCalendarDay(
      t.deps,
      admin,
      season({ startDate: '2028-07-10', lengthDays: 3 }),
    );

    expect(refusal.errors).toEqual([{ field: 'startDate', code: 'overlaps' }]);
    expect(await occurrencesOf(own, free, 2028)).toEqual([['2028-07-10', '2028-07-12', 3]]);
    expect(await dayEvents(own)).toHaveLength(2);
  });

  it('lets a holiday and a season share days with the built-in Ramadan', async () => {
    const own = await makeTenant(t.deps);
    // The built-in Ramadan runs from 2027-02-08 for 30 days.
    await builtInDay(t.deps, own, 'ramadan');

    await addCalendarDay(
      t.deps,
      adminOf(own),
      holiday({ startDate: '2027-02-08', lengthDays: 30 }),
    );
    await addCalendarDay(
      t.deps,
      adminOf(own),
      season({ startDate: '2027-01-01', lengthDays: 90, repeats: 'yearly' }),
    );

    // The pick of Ramadan wrote the first of them.
    const events = await dayEvents(own);
    expect(events).toHaveLength(3);
    expect(events[0]?.data).toMatchObject({ builtIn: 'ramadan' });
  });

  it('refuses the GC and a handler with 403', async () => {
    const own = await makeTenant(t.deps);
    const gc = testActor(own.tenantId, own.gc.id, ['gc']);
    const handler = testActor(own.tenantId, own.handlerOne.id, ['handler']);

    for (const actor of [gc, handler]) {
      const refusal = await refusalOf(addCalendarDay(t.deps, actor, holiday()));
      expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
    }
    expect(await dayEvents(own)).toEqual([]);
  });

  // Guard: the findWorkingCalendarForUpdate call in add-calendar-day.ts (a lock the other calendar
  // commands also take in their own files; this test removes only this command's call).
  it('ends with one row and one 422 when two overlapping seasons are added at once', async () => {
    const own = await makeTenant(t.deps);
    const admin = adminOf(own);
    // Hold the calendar row so both adds are certainly in flight before either may go on.
    const held = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('working_calendars')
        .select('tenant_id')
        .where('tenant_id', '=', own.tenantId)
        .forUpdate()
        .execute(),
    );
    const one = addCalendarDay(t.deps, admin, season());
    const two = addCalendarDay(t.deps, admin, season({ startDate: '2031-01-20', lengthDays: 22 }));
    const settled = Promise.allSettled([one, two]);
    try {
      // Without the lock nobody waits, and the wait fails with "never waited on a lock".
      await waitForLockWaiters(t.deps.db, 2);
    } finally {
      // Release even when the check fails, so a broken lock never leaves a transaction open.
      held.release();
    }
    await held.done;
    const results = await settled;

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      kind: 'invalid',
      errors: [{ field: 'startDate', code: 'overlaps' }],
    });
    const seasons = (await daysOf(own, 2031)).filter(
      (d) => d.kind === 'seasonal_hours' && d.builtIn === null,
    );
    expect(seasons).toHaveLength(1);
    expect(await dayEvents(own)).toHaveLength(1);
  });
});

// Guard: the leavesNoWork call in add-calendar-day.ts.
describe('addCalendarDay, when the holiday would leave no work', () => {
  const TOO_LONG = [{ field: 'lengthDays', code: 'invalid_value' }];
  const add = (tenant: Tenant, change: object) =>
    addCalendarDay(t.deps, adminOf(tenant), holiday(change));
  const rows = (tenant: Tenant) =>
    t.deps.db
      .selectFrom('calendar_days')
      .select(['kind', 'start_date', 'length_days'])
      .where('tenant_id', '=', tenant.tenantId)
      .orderBy('start_date')
      .execute();

  it('refuses 366 days once from a Sunday with 422 on lengthDays, and writes nothing', async () => {
    const own = await makeTenant(t.deps);

    const refusal = await refusalOf(add(own, { startDate: '2026-11-15', lengthDays: 366 }));

    expect(refusal).toMatchObject({ kind: 'invalid', code: 'validation_failed' });
    expect(refusal.errors).toEqual(TOO_LONG);
    expect(await rows(own)).toEqual([]);
    expect(await dayEvents(own)).toEqual([]);
  });

  it('counts the holiday beside it: 182 days are added, 183 are refused', async () => {
    const own = await makeTenant(t.deps);
    await add(own, { startDate: '2026-11-15', lengthDays: 182 });

    const refusal = await refusalOf(add(own, { startDate: '2027-05-16', lengthDays: 183 }));

    expect(refusal.errors).toEqual(TOO_LONG);
    expect(await rows(own)).toEqual([
      { kind: 'holiday', start_date: '2026-11-15', length_days: 182 },
    ]);
    expect(await dayEvents(own)).toHaveLength(1);

    await add(own, { startDate: '2027-05-16', lengthDays: 182 });
    expect(await rows(own)).toHaveLength(2);
  });

  it('adds seasonal hours of the same dates, which take no day away', async () => {
    const own = await makeTenant(t.deps);

    await addCalendarDay(
      t.deps,
      adminOf(own),
      season({ startDate: '2026-11-15', lengthDays: 366 }),
    );

    expect(await rows(own)).toEqual([
      { kind: 'seasonal_hours', start_date: '2026-11-15', length_days: 366 },
    ]);
  });
});
