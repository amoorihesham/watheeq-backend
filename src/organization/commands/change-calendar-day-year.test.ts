import { describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import { builtInDay } from '../../../test/support/calendar-days.ts';
import { useTestDeps } from '../../../test/support/deps.ts';
import { heldOpen, waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import { makeTenant } from '../../../test/support/tenant.ts';
import { Refusal } from '../../core/refusal.ts';
import { getCalendarDayYear, listCalendarDays } from '../settings.ts';
import { addCalendarDay } from './add-calendar-day.ts';
import { changeCalendarDayYear } from './change-calendar-day-year.ts';
import { removeCalendarDay } from './remove-calendar-day.ts';
import { updateCalendarDay } from './update-calendar-day.ts';

const t = useTestDeps();
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const adminOf = (tenant: Tenant) =>
  testActor(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']);
const gcOf = (tenant: Tenant) => testActor(tenant.tenantId, tenant.gc.id, ['gc']);

const yearlyHoliday = {
  kind: 'holiday' as const,
  nameAr: 'إجازة الشركة',
  nameEn: 'Company holiday',
  startDate: '2027-05-10',
  lengthDays: 1,
  repeats: 'yearly' as const,
  hours: null,
};
const summer = {
  ...yearlyHoliday,
  kind: 'seasonal_hours' as const,
  nameAr: 'دوام الصيف',
  nameEn: 'Summer hours',
  startDate: '2027-07-01',
  lengthDays: 62,
  hours: { start: '07:00', end: '14:00' },
};
/** The built-in Eid al-Fitr as it is stored, to send back with a change of the entry. */
const eid = {
  ...yearlyHoliday,
  nameAr: 'عيد الفطر',
  nameEn: 'Eid al-Fitr',
  startDate: '2027-03-09',
  lengthDays: 4,
};

/** A tenant with Eid al-Fitr picked: 1448 is 2027-03-09 to 12 until it is changed. */
async function tenantWithEid() {
  const own = await makeTenant(t.deps);
  return { own, dayId: await builtInDay(t.deps, own, 'eid_al_fitr') };
}

const periodsOf = async (tenant: Tenant, dayId: string, year: number) =>
  (await listCalendarDays(t.deps, adminOf(tenant), { year })).items.find((day) => day.id === dayId)
    ?.occurrences;
const changedRows = (tenant: Tenant) =>
  t.deps.db
    .selectFrom('calendar_day_changes')
    .select(['calendar_day_id', 'repeat_year', 'start_date', 'length_days'])
    .where('tenant_id', '=', tenant.tenantId)
    .orderBy('repeat_year')
    .execute();
const changeEvents = (tenant: Tenant) =>
  t.deps.db
    .selectFrom('audit_events')
    .select(['actor_id', 'target_type', 'target_id', 'data'])
    .where('tenant_id', '=', tenant.tenantId)
    .where('action', '=', 'calendar_day.year_changed')
    .orderBy('id')
    .execute();

async function refusalOf(work: Promise<unknown>) {
  const error = await work.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Refusal);
  return error as Refusal;
}

const holdCalendar = (tenant: Tenant) =>
  heldOpen(t.deps.db, (tx) =>
    tx
      .selectFrom('working_calendars')
      .select('tenant_id')
      .where('tenant_id', '=', tenant.tenantId)
      .forUpdate()
      .execute(),
  );

const notFound = { kind: 'not_found', code: 'not_found' };
const OVERLAPS = [{ field: 'startDate', code: 'overlaps' }];

describe('changeCalendarDayYear', () => {
  it('moves the Eid of 1448 alone, and writes calendar_day.year_changed', async () => {
    const { own, dayId } = await tenantWithEid();

    await changeCalendarDayYear(t.deps, adminOf(own), {
      dayId,
      repeatYear: 1448,
      startDate: '2027-03-10',
      lengthDays: 4,
    });

    expect(await changedRows(own)).toEqual([
      { calendar_day_id: dayId, repeat_year: 1448, start_date: '2027-03-10', length_days: 4 },
    ]);
    expect(await periodsOf(own, dayId, 2027)).toEqual([
      {
        repeatYear: 1448,
        startDate: '2027-03-10',
        endDate: '2027-03-13',
        lengthDays: 4,
        changed: true,
      },
    ]);
    expect(await periodsOf(own, dayId, 2028)).toEqual([
      {
        repeatYear: 1449,
        startDate: '2028-02-26',
        endDate: '2028-02-29',
        lengthDays: 4,
        changed: false,
      },
    ]);
    expect(await changeEvents(own)).toEqual([
      {
        actor_id: own.tenantAdmin.id,
        target_type: 'calendar_day',
        target_id: dayId,
        data: {
          builtIn: 'eid_al_fitr',
          repeatYear: 1448,
          fromStartDate: '2027-03-09',
          toStartDate: '2027-03-10',
          fromLengthDays: 4,
          toLengthDays: 4,
        },
      },
    ]);
  });

  it('replaces the first change with a second, whose event starts from the first', async () => {
    const { own, dayId } = await tenantWithEid();
    const change = (startDate: string, lengthDays: number) =>
      changeCalendarDayYear(t.deps, adminOf(own), {
        dayId,
        repeatYear: 1448,
        startDate,
        lengthDays,
      });

    await change('2027-03-10', 4);
    await change('2027-03-11', 3);

    expect(await changedRows(own)).toEqual([
      { calendar_day_id: dayId, repeat_year: 1448, start_date: '2027-03-11', length_days: 3 },
    ]);
    const events = await changeEvents(own);
    expect(events).toHaveLength(2);
    expect(events.map((event) => event.data)).toContainEqual({
      builtIn: 'eid_al_fitr',
      repeatYear: 1448,
      fromStartDate: '2027-03-10',
      toStartDate: '2027-03-11',
      fromLengthDays: 4,
      toLengthDays: 3,
    });
  });

  it('keeps the expected dates sent as a change when the entry is then moved', async () => {
    const { own, dayId } = await tenantWithEid();

    await changeCalendarDayYear(t.deps, adminOf(own), {
      dayId,
      repeatYear: 1448,
      startDate: '2027-03-09',
      lengthDays: 4,
    });
    await updateCalendarDay(t.deps, adminOf(own), { dayId, ...eid, startDate: '2027-03-10' });

    expect(await periodsOf(own, dayId, 2027)).toEqual([
      {
        repeatYear: 1448,
        startDate: '2027-03-09',
        endDate: '2027-03-12',
        lengthDays: 4,
        changed: true,
      },
    ]);
  });

  // Guard: the yearExists calls in change-calendar-day-year.ts, and the tenant in its queries.
  it("answers 404 for another tenant's entry, an unknown ID, a once entry, and a year the entry does not have", async () => {
    const { own, dayId } = await tenantWithEid();
    const other = await tenantWithEid();
    const once = await addCalendarDay(t.deps, adminOf(own), { ...yearlyHoliday, repeats: 'once' });
    const value = { startDate: '2027-03-10', lengthDays: 4 };

    for (const [name, id, repeatYear] of [
      ["another tenant's entry", other.dayId, 1448],
      ['an unknown ID', '01933b71-0000-7000-8000-00000000ffff', 1448],
      ['a once entry', once, 2027],
      ['the year before the first', dayId, 1447],
      ['a year that would start after 2200', dayId, 1628],
    ] as const) {
      const refusal = await refusalOf(
        changeCalendarDayYear(t.deps, adminOf(own), { dayId: id, repeatYear, ...value }),
      );
      expect(refusal, name).toMatchObject(notFound);
    }
    const gc = await refusalOf(
      changeCalendarDayYear(t.deps, gcOf(own), { dayId, repeatYear: 1447, ...value }),
    );

    expect(gc).toMatchObject(notFound);
    for (const tenant of [own, other.own]) {
      expect(await changedRows(tenant)).toEqual([]);
      expect(await changeEvents(tenant)).toEqual([]);
    }
  });

  // Guard: the canManageOrg check in change-calendar-day-year.ts, before the calendar row lock.
  it('refuses the GC and a handler with 403, at once while another writer holds the calendar row', async () => {
    const { own, dayId } = await tenantWithEid();
    const handler = testActor(own.tenantId, own.handlerOne.id, ['handler']);
    // A start the rules would refuse: the permission is judged first.
    const value = { dayId, repeatYear: 1448, startDate: '1969-12-31', lengthDays: 4 };
    const held = await holdCalendar(own);
    let timer: NodeJS.Timeout | undefined;
    const gaveUp = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('the refused caller waited behind the lock')),
        2000,
      );
    });
    const refusals: Refusal[] = [];
    try {
      for (const actor of [gcOf(own), handler]) {
        refusals.push(
          await Promise.race([refusalOf(changeCalendarDayYear(t.deps, actor, value)), gaveUp]),
        );
      }
    } finally {
      clearTimeout(timer);
      held.release();
    }
    await held.done;

    for (const refusal of refusals) {
      expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
    }
    expect(await changedRows(own)).toEqual([]);
    expect(await changeEvents(own)).toEqual([]);
  });

  // Guard: the canManageOrg check of getCalendarDayYear in settings.ts, the read of the reply.
  it('reads one year back only for a caller who may manage the organization', async () => {
    const { own, dayId } = await tenantWithEid();
    const year = { dayId, repeatYear: 1448 };

    expect(await getCalendarDayYear(t.deps, adminOf(own), year)).toEqual({
      repeatYear: 1448,
      startDate: '2027-03-09',
      endDate: '2027-03-12',
      lengthDays: 4,
      changed: false,
    });
    expect(await refusalOf(getCalendarDayYear(t.deps, gcOf(own), year))).toMatchObject({
      kind: 'forbidden',
    });
  });

  // Guard: the checkChangedYear call in change-calendar-day-year.ts.
  it.each([
    ['a start before 1970', '1969-12-31', 1, 'invalid_value'],
    ['a start after 2200', '2201-01-01', 1, 'invalid_value'],
    ['a period that reaches the year after', '2028-02-24', 3, 'overlaps'],
    ['a period that reaches the year before', '2026-03-23', 1, 'overlaps'],
  ])('refuses %s with 422 and writes nothing', async (_name, startDate, lengthDays, code) => {
    const { own, dayId } = await tenantWithEid();

    const refusal = await refusalOf(
      changeCalendarDayYear(t.deps, adminOf(own), {
        dayId,
        repeatYear: 1448,
        startDate,
        lengthDays,
      }),
    );

    expect(refusal).toMatchObject({ kind: 'invalid', code: 'validation_failed' });
    expect(refusal.errors).toEqual([{ field: 'startDate', code }]);
    expect(await changedRows(own)).toEqual([]);
    expect(await changeEvents(own)).toEqual([]);
  });

  // Guard: the others change-calendar-day-year.ts passes to checkChangedYear, for its season part.
  it('refuses a year of seasonal hours moved onto other seasonal hours with 422 overlaps', async () => {
    const own = await makeTenant(t.deps);
    const dayId = await addCalendarDay(t.deps, adminOf(own), summer);
    await addCalendarDay(t.deps, adminOf(own), {
      ...summer,
      startDate: '2028-10-10',
      lengthDays: 5,
      repeats: 'once',
    });
    const change = (lengthDays: number) =>
      changeCalendarDayYear(t.deps, adminOf(own), {
        dayId,
        repeatYear: 2028,
        startDate: '2028-09-15',
        lengthDays,
      });

    const refusal = await refusalOf(change(30));

    expect(refusal.errors).toEqual(OVERLAPS);
    expect(await changedRows(own)).toEqual([]);
    expect(await changeEvents(own)).toEqual([]);

    // To 9 October, the day before the other season.
    await change(25);
    expect(await changedRows(own)).toHaveLength(1);
  });
});

/*
 * Each race holds the calendar row, starts one command and waits until it is queued on the row,
 * then starts the other and waits for two waiters. The row goes to them in that order, so each
 * order is run and judged on its own. Guard: the findWorkingCalendarForUpdate call in
 * change-calendar-day-year.ts; without it the change never waits, and the test fails on the wait.
 */
describe('changeCalendarDayYear beside another calendar write', () => {
  async function inTurn(
    tenant: Tenant,
    first: () => Promise<unknown>,
    second: () => Promise<unknown>,
  ) {
    const held = await holdCalendar(tenant);
    const running: Promise<unknown>[] = [];
    let settled: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      for (const start of [first, second]) {
        running.push(start());
        settled = Promise.allSettled(running);
        await waitForLockWaiters(t.deps.db, running.length);
      }
    } finally {
      // Release even when the wait fails, so a broken lock never leaves a transaction open.
      held.release();
    }
    await held.done;
    return settled;
  }

  /** A yearly holiday from 2027-05-10, 1 day; alone, each call below would succeed. */
  async function tenantWithHoliday() {
    const own = await makeTenant(t.deps);
    return { own, dayId: await addCalendarDay(t.deps, adminOf(own), yearlyHoliday) };
  }
  const change = (tenant: Tenant, dayId: string, repeatYear: number, startDate: string) => () =>
    changeCalendarDayYear(t.deps, adminOf(tenant), {
      dayId,
      repeatYear,
      startDate,
      lengthDays: 1,
    });

  /** The first days of the years 2027 and 2028, wherever they have been moved to. */
  async function startsOf(tenant: Tenant, dayId: string) {
    const periods = [
      ...((await periodsOf(tenant, dayId, 2027)) ?? []),
      ...((await periodsOf(tenant, dayId, 2028)) ?? []),
    ];
    return [2027, 2028].map((year) => periods.find((p) => p.repeatYear === year)?.startDate);
  }

  const oneSucceededOneOverlapped = (
    results: PromiseSettledResult<unknown>[] | undefined,
    loser: 0 | 1,
  ) => {
    expect(results?.[1 - loser]?.status).toBe('fulfilled');
    expect(results?.[loser]).toMatchObject({
      status: 'rejected',
      reason: { kind: 'invalid', errors: OVERLAPS },
    });
  };

  it.each([
    ['the change first', true, ['2028-05-01', '2028-05-10']],
    ['the edit first', false, ['2027-04-20', '2028-04-20']],
  ])('ends with one 422 against a move of the whole entry, %s', async (_name, first, starts) => {
    const { own, dayId } = await tenantWithHoliday();
    const changed = change(own, dayId, 2027, '2028-05-01');
    const moved = () =>
      updateCalendarDay(t.deps, adminOf(own), {
        dayId,
        ...yearlyHoliday,
        startDate: '2027-04-20',
      });

    const results = first ? await inTurn(own, changed, moved) : await inTurn(own, moved, changed);

    oneSucceededOneOverlapped(results, 1);
    expect(await startsOf(own, dayId)).toEqual(starts);
  });

  it.each([
    ['2027 first', true, ['2028-05-05', '2028-05-10']],
    ['2028 first', false, ['2027-05-10', '2028-05-02']],
  ])('ends with one 422 against a change of the next year, %s', async (_name, first, starts) => {
    const { own, dayId } = await tenantWithHoliday();
    const one = change(own, dayId, 2027, '2028-05-05');
    const two = change(own, dayId, 2028, '2028-05-02');

    const results = first ? await inTurn(own, one, two) : await inTurn(own, two, one);

    oneSucceededOneOverlapped(results, 1);
    expect(await startsOf(own, dayId)).toEqual(starts);
    expect(await changedRows(own)).toHaveLength(1);
  });

  it.each([
    ['the change first', true],
    ['the removal first', false],
  ])('leaves no row when the entry is removed, %s', async (_name, first) => {
    const { own, dayId } = await tenantWithHoliday();
    const changed = change(own, dayId, 2027, '2027-05-11');
    const removed = () => removeCalendarDay(t.deps, adminOf(own), { dayId });

    const results = first
      ? await inTurn(own, changed, removed)
      : await inTurn(own, removed, changed);

    expect(results?.map((r) => r.status)).toEqual(['fulfilled', first ? 'fulfilled' : 'rejected']);
    if (!first) expect(results?.[1]).toMatchObject({ reason: notFound });
    expect(await changedRows(own)).toEqual([]);
    expect(
      await t.deps.db
        .selectFrom('calendar_days')
        .select('id')
        .where('tenant_id', '=', own.tenantId)
        .execute(),
    ).toEqual([]);
  });

  it('keeps one row of two changes of one year, the later starting where the earlier ended', async () => {
    const { own, dayId } = await tenantWithHoliday();

    const results = await inTurn(
      own,
      change(own, dayId, 2027, '2027-05-11'),
      change(own, dayId, 2027, '2027-05-12'),
    );

    expect(results?.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await changedRows(own)).toEqual([
      { calendar_day_id: dayId, repeat_year: 2027, start_date: '2027-05-12', length_days: 1 },
    ]);
    const moves = (await changeEvents(own)).map((event) => {
      const data = event.data as { fromStartDate: string; toStartDate: string };
      return [data.fromStartDate, data.toStartDate];
    });
    expect(moves.sort()).toEqual([
      ['2027-05-10', '2027-05-11'],
      ['2027-05-11', '2027-05-12'],
    ]);
  });
});

// Guard: the leavesNoWork call in change-calendar-day-year.ts.
describe('changeCalendarDayYear, when the year would leave no work', () => {
  it('gives 2027 of a yearly holiday 365 days, and refuses 366, which meet 2028', async () => {
    const own = await makeTenant(t.deps);
    const dayId = await addCalendarDay(t.deps, adminOf(own), {
      ...yearlyHoliday,
      startDate: '2027-03-01',
      lengthDays: 300,
    });
    const year2027 = (lengthDays: number) =>
      changeCalendarDayYear(t.deps, adminOf(own), {
        dayId,
        repeatYear: 2027,
        startDate: '2027-03-01',
        lengthDays,
      });

    const refusal = await refusalOf(year2027(366));

    expect(refusal).toMatchObject({ kind: 'invalid', code: 'validation_failed' });
    expect(refusal.errors).toEqual([{ field: 'lengthDays', code: 'invalid_value' }]);
    expect(await changedRows(own)).toEqual([]);
    expect(await changeEvents(own)).toEqual([]);

    // To 28 February 2028; Tuesday the 29th works.
    await year2027(365);
    expect(await changedRows(own)).toEqual([
      { calendar_day_id: dayId, repeat_year: 2027, start_date: '2027-03-01', length_days: 365 },
    ]);
  });
});

// Guard: the changed years change-calendar-day-year.ts hands to leavesNoWork.
describe('changeCalendarDayYear, judged with the changed years of the entry', () => {
  const NO_WORK = [{ field: 'lengthDays', code: 'invalid_value' }];
  async function entryOf(lengthDays: number) {
    const own = await makeTenant(t.deps);
    const dayId = await addCalendarDay(t.deps, adminOf(own), {
      ...yearlyHoliday,
      startDate: '2027-03-01',
      lengthDays,
    });
    const change = (repeatYear: number, startDate: string, days: number) =>
      changeCalendarDayYear(t.deps, adminOf(own), {
        dayId,
        repeatYear,
        startDate,
        lengthDays: days,
      });
    return { own, dayId, change };
  }

  // 366 days to 29 February 2028, and the 300 days of 2028 start the next day: 666.
  it('takes the new values of the year over its earlier change', async () => {
    const { own, dayId, change } = await entryOf(300);
    await change(2027, '2027-03-01', 10);

    const refusal = await refusalOf(change(2027, '2027-03-01', 366));

    expect(refusal.errors).toEqual(NO_WORK);
    expect(await changedRows(own)).toEqual([
      { calendar_day_id: dayId, repeat_year: 2027, start_date: '2027-03-01', length_days: 10 },
    ]);
  });

  // 337 days to 31 January 2028 meet 2028 only where it was moved to, 1 February: 637. In March,
  // where the rule has it, February would be free.
  it('counts another changed year of the entry', async () => {
    const { own, dayId, change } = await entryOf(10);
    await change(2028, '2028-02-01', 300);

    const refusal = await refusalOf(change(2027, '2027-03-01', 337));

    expect(refusal.errors).toEqual(NO_WORK);
    expect(await changedRows(own)).toEqual([
      { calendar_day_id: dayId, repeat_year: 2028, start_date: '2028-02-01', length_days: 300 },
    ]);
  });
});
