import { describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import { builtInDay } from '../../../test/support/calendar-days.ts';
import { useTestDeps } from '../../../test/support/deps.ts';
import { heldOpen, waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import { makeTenant } from '../../../test/support/tenant.ts';
import type { Weekday } from '../../core/calendar/working-calendar.ts';
import { Refusal } from '../../core/refusal.ts';
import { listCalendarDays } from '../settings.ts';
import { addCalendarDay } from './add-calendar-day.ts';
import { changeCalendarDayYear } from './change-calendar-day-year.ts';
import { removeCalendarDay } from './remove-calendar-day.ts';
import { resetCalendarDayYear } from './reset-calendar-day-year.ts';
import { updateCalendar } from './update-calendar.ts';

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

const change = (
  tenant: Tenant,
  dayId: string,
  repeatYear: number,
  startDate: string,
  lengthDays = 1,
) => changeCalendarDayYear(t.deps, adminOf(tenant), { dayId, repeatYear, startDate, lengthDays });
const reset = (tenant: Tenant, dayId: string, repeatYear: number) =>
  resetCalendarDayYear(t.deps, adminOf(tenant), { dayId, repeatYear });

/** A tenant with Eid al-Fitr picked and 1448 moved to 10 March. */
async function tenantWithMovedEid() {
  const own = await makeTenant(t.deps);
  const dayId = await builtInDay(t.deps, own, 'eid_al_fitr');
  await change(own, dayId, 1448, '2027-03-10', 4);
  return { own, dayId };
}

/**
 * A yearly holiday from 2027-05-10, 1 day, with 2028 on 2028-06-01 and 2027 on 2028-05-20:
 * 2028 cannot go back to 2028-05-10, which is before the year before it.
 */
async function tenantWithPassedNeighbour() {
  const own = await makeTenant(t.deps);
  const dayId = await addCalendarDay(t.deps, adminOf(own), yearlyHoliday);
  await change(own, dayId, 2028, '2028-06-01');
  await change(own, dayId, 2027, '2028-05-20');
  return { own, dayId };
}

const changedRows = (tenant: Tenant) =>
  t.deps.db
    .selectFrom('calendar_day_changes')
    .select(['repeat_year', 'start_date'])
    .where('tenant_id', '=', tenant.tenantId)
    .orderBy('repeat_year')
    .execute();
const resetEvents = (tenant: Tenant) =>
  t.deps.db
    .selectFrom('audit_events')
    .select(['actor_id', 'target_type', 'target_id', 'data'])
    .where('tenant_id', '=', tenant.tenantId)
    .where('action', '=', 'calendar_day.year_reset')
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

/** Starts two commands in turn on the held calendar row, each waiting before the next starts. */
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

const notFound = { kind: 'not_found', code: 'not_found' };
const taken = { kind: 'conflict', code: 'invalid_transition' };

describe('resetCalendarDayYear', () => {
  it('puts the Eid of 1448 back on the rule, and writes calendar_day.year_reset', async () => {
    const { own, dayId } = await tenantWithMovedEid();

    await reset(own, dayId, 1448);

    const { items } = await listCalendarDays(t.deps, adminOf(own), { year: 2027 });
    expect(items.find((day) => day.id === dayId)?.occurrences).toEqual([
      {
        repeatYear: 1448,
        startDate: '2027-03-09',
        endDate: '2027-03-12',
        lengthDays: 4,
        changed: false,
      },
    ]);
    expect(await changedRows(own)).toEqual([]);
    expect(await resetEvents(own)).toEqual([
      {
        actor_id: own.tenantAdmin.id,
        target_type: 'calendar_day',
        target_id: dayId,
        data: {
          builtIn: 'eid_al_fitr',
          repeatYear: 1448,
          fromStartDate: '2027-03-10',
          toStartDate: '2027-03-09',
          fromLengthDays: 4,
          toLengthDays: 4,
        },
      },
    ]);
  });

  it('writes nothing for a year that was not changed, a second reset included', async () => {
    const { own, dayId } = await tenantWithMovedEid();

    await reset(own, dayId, 1449);
    expect(await resetEvents(own)).toEqual([]);
    expect(await changedRows(own)).toHaveLength(1);

    await reset(own, dayId, 1448);
    await reset(own, dayId, 1448);
    expect(await resetEvents(own)).toHaveLength(1);
  });

  // Guard: the yearCollides call in reset-calendar-day-year.ts.
  it('refuses with 409 while another season holds the expected dates, and works once it is gone', async () => {
    const own = await makeTenant(t.deps);
    const dayId = await addCalendarDay(t.deps, adminOf(own), summer);
    await change(own, dayId, 2028, '2028-10-01', 30);
    const other = await addCalendarDay(t.deps, adminOf(own), {
      ...summer,
      startDate: '2028-07-10',
      lengthDays: 3,
      repeats: 'once',
    });

    const refusal = await refusalOf(reset(own, dayId, 2028));

    expect(refusal).toMatchObject(taken);
    expect(await changedRows(own)).toEqual([{ repeat_year: 2028, start_date: '2028-10-01' }]);
    expect(await resetEvents(own)).toEqual([]);

    await removeCalendarDay(t.deps, adminOf(own), { dayId: other });
    await reset(own, dayId, 2028);
    expect(await changedRows(own)).toEqual([]);
  });

  // Guard: the yearCollides call in reset-calendar-day-year.ts.
  it('refuses with 409 while a changed neighbour is past the expected date, until that one is put back', async () => {
    const { own, dayId } = await tenantWithPassedNeighbour();

    const refusal = await refusalOf(reset(own, dayId, 2028));

    expect(refusal).toMatchObject(taken);
    expect(await changedRows(own)).toHaveLength(2);
    expect(await resetEvents(own)).toEqual([]);

    await reset(own, dayId, 2027);
    await reset(own, dayId, 2028);
    expect(await changedRows(own)).toEqual([]);
    expect(await resetEvents(own)).toHaveLength(2);
  });

  // Guard: the yearExists call in reset-calendar-day-year.ts, and the tenant in its queries.
  it("answers 404 for another tenant's entry, an unknown ID, a once entry, and a year the entry does not have", async () => {
    const { own, dayId } = await tenantWithMovedEid();
    const other = await tenantWithMovedEid();
    const once = await addCalendarDay(t.deps, adminOf(own), { ...yearlyHoliday, repeats: 'once' });

    for (const [name, id, repeatYear] of [
      ["another tenant's entry", other.dayId, 1448],
      ['an unknown ID', '01933b71-0000-7000-8000-00000000ffff', 1448],
      ['a once entry', once, 2027],
      ['the year before the first', dayId, 1447],
      ['a year that would start after 2200', dayId, 1628],
    ] as const) {
      expect(await refusalOf(reset(own, id, repeatYear)), name).toMatchObject(notFound);
    }
    const gc = await refusalOf(
      resetCalendarDayYear(t.deps, gcOf(own), { dayId, repeatYear: 1447 }),
    );

    expect(gc).toMatchObject(notFound);
    for (const tenant of [own, other.own]) {
      expect(await changedRows(tenant)).toHaveLength(1);
      expect(await resetEvents(tenant)).toEqual([]);
    }
  });

  // Guard: the canManageOrg check in reset-calendar-day-year.ts, before the calendar row lock.
  it('refuses the GC and a handler with 403, at once while another writer holds the calendar row', async () => {
    const { own, dayId } = await tenantWithMovedEid();
    const handler = testActor(own.tenantId, own.handlerOne.id, ['handler']);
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
        const call = resetCalendarDayYear(t.deps, actor, { dayId, repeatYear: 1448 });
        refusals.push(await Promise.race([refusalOf(call), gaveUp]));
      }
    } finally {
      clearTimeout(timer);
      held.release();
    }
    await held.done;

    for (const refusal of refusals) {
      expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
    }
    expect(await changedRows(own)).toHaveLength(1);
    expect(await resetEvents(own)).toEqual([]);
  });

  it('answers 409 before 403 when both hold', async () => {
    const { own, dayId } = await tenantWithPassedNeighbour();

    const refusal = await refusalOf(
      resetCalendarDayYear(t.deps, gcOf(own), { dayId, repeatYear: 2028 }),
    );

    expect(refusal).toMatchObject(taken);
  });
});

/*
 * The row goes to the two commands in the order they were queued on it. Guards: the
 * findWorkingCalendarForUpdate call in reset-calendar-day-year.ts (without it the reset never
 * waits), and the 409 judged again under it (the change queued first is not seen before the lock).
 */
describe('resetCalendarDayYear beside a change of the year before', () => {
  it.each([
    ['the change first', true, taken, [2027, 2028]],
    ['the reset first', false, { kind: 'invalid', code: 'validation_failed' }, []],
  ])('ends with one success and one refusal, %s', async (_name, changeFirst, refused, years) => {
    const own = await makeTenant(t.deps);
    const dayId = await addCalendarDay(t.deps, adminOf(own), yearlyHoliday);
    await change(own, dayId, 2028, '2028-06-01');
    // Alone, either call would succeed.
    const putBack = () => reset(own, dayId, 2028);
    const moved = () => change(own, dayId, 2027, '2028-05-20');

    const results = changeFirst
      ? await inTurn(own, moved, putBack)
      : await inTurn(own, putBack, moved);

    expect(results?.[0]?.status).toBe('fulfilled');
    expect(results?.[1]).toMatchObject({ status: 'rejected', reason: refused });
    expect((await changedRows(own)).map((row) => row.repeat_year)).toEqual(years);
  });
});

/**
 * A yearly holiday of 200 days from 2027-01-01 with 2028 moved to 2028-01-03 for 10 days. Beside
 * it, 165 days once from 2027-07-20 fill 2027: 1 January 2027 to 1 January 2028 is 366 days, and
 * Sunday 2 January works. With 2028 put back, its 200 days would follow on.
 */
const longYearly = { ...yearlyHoliday, startDate: '2027-01-01', lengthDays: 200 };
const restOf2027 = {
  ...yearlyHoliday,
  startDate: '2027-07-20',
  lengthDays: 165,
  repeats: 'once' as const,
};
async function tenantWithShort2028() {
  const own = await makeTenant(t.deps);
  const dayId = await addCalendarDay(t.deps, adminOf(own), longYearly);
  await change(own, dayId, 2028, '2028-01-03', 10);
  return { own, dayId };
}

// Guard: the leavesNoWork call in judgeReset, reset-calendar-day-year.ts.
describe('resetCalendarDayYear, when the expected period would leave no work', () => {
  it('refuses with 409, to the GC too and not 403, until the other holiday is removed', async () => {
    const { own, dayId } = await tenantWithShort2028();
    const other = await addCalendarDay(t.deps, adminOf(own), restOf2027);

    const refusal = await refusalOf(reset(own, dayId, 2028));
    const gc = await refusalOf(
      resetCalendarDayYear(t.deps, gcOf(own), { dayId, repeatYear: 2028 }),
    );

    expect(refusal).toMatchObject(taken);
    expect(gc).toMatchObject(taken);
    expect(await changedRows(own)).toEqual([{ repeat_year: 2028, start_date: '2028-01-03' }]);
    expect(await resetEvents(own)).toEqual([]);

    await removeCalendarDay(t.deps, adminOf(own), { dayId: other });
    await reset(own, dayId, 2028);
    expect(await changedRows(own)).toEqual([]);
  });
});

/*
 * Guard: the leavesNoWork call in judgeReset under the lock. The add queued first is not seen by
 * the reading made before the lock.
 */
describe('resetCalendarDayYear beside an added holiday', () => {
  it.each([
    ['the add first', true, taken],
    [
      'the put-back first',
      false,
      {
        kind: 'invalid',
        code: 'validation_failed',
        errors: [{ field: 'lengthDays', code: 'invalid_value' }],
      },
    ],
  ])('ends with one success and one refusal, %s', async (_name, addFirst, refused) => {
    const { own, dayId } = await tenantWithShort2028();
    // Alone, either call would succeed.
    const putBack = () => reset(own, dayId, 2028);
    const added = () => addCalendarDay(t.deps, adminOf(own), restOf2027);

    const results = addFirst
      ? await inTurn(own, added, putBack)
      : await inTurn(own, putBack, added);

    expect(results?.[0]?.status).toBe('fulfilled');
    expect(results?.[1]).toMatchObject({ status: 'rejected', reason: refused });
    expect(await changedRows(own)).toHaveLength(addFirst ? 1 : 0);
  });
});

/*
 * Guard: the work days judgeReset is given under the lock. Friday 31 December 2027 is what parts
 * the two years, so the put-back is fine in the week read before the lock and not in the one the
 * cut queued first leaves.
 */
describe('resetCalendarDayYear beside a cut of the work days', () => {
  const week = (workDays: Weekday[]) => ({
    timezone: 'Asia/Riyadh',
    workDays,
    workingHours: { start: '08:00', end: '17:00' },
  });
  const SUNDAY_TO_THURSDAY: Weekday[] = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'];

  it('judges the put-back with the week of the locked row, and refuses it with 409', async () => {
    const own = await makeTenant(t.deps);
    await updateCalendar(t.deps, adminOf(own), week([...SUNDAY_TO_THURSDAY, 'friday']));
    const dayId = await addCalendarDay(t.deps, adminOf(own), longYearly);
    await change(own, dayId, 2028, '2028-01-03', 10);
    // To Thursday 2027-12-30.
    await addCalendarDay(t.deps, adminOf(own), { ...restOf2027, lengthDays: 164 });
    // Alone, either call would succeed.
    const cut = () => updateCalendar(t.deps, adminOf(own), week(SUNDAY_TO_THURSDAY));
    const putBack = () => reset(own, dayId, 2028);

    const results = await inTurn(own, cut, putBack);

    expect(results?.[0]?.status).toBe('fulfilled');
    expect(results?.[1]).toMatchObject({ status: 'rejected', reason: taken });
    expect(await changedRows(own)).toEqual([{ repeat_year: 2028, start_date: '2028-01-03' }]);
  });
});
