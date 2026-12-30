import { describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import { builtInDay, insertChangedYear, insertDay } from '../../../test/support/calendar-days.ts';
import { useTestDeps } from '../../../test/support/deps.ts';
import { heldOpen, waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import { makeTenant } from '../../../test/support/tenant.ts';
import { Refusal } from '../../core/refusal.ts';
import { listCalendarDays } from '../settings.ts';
import { addCalendarDay } from './add-calendar-day.ts';
import { updateCalendarDay } from './update-calendar-day.ts';

const t = useTestDeps();
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const adminOf = (tenant: Tenant) =>
  testActor(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']);

const holiday = {
  kind: 'holiday' as const,
  nameAr: 'إجازة الشركة',
  nameEn: 'Company holiday',
  startDate: '2031-05-04',
  lengthDays: 1,
  repeats: 'once' as const,
  hours: null,
};
const season = {
  kind: 'seasonal_hours' as const,
  nameAr: 'دوام الشتاء',
  nameEn: 'Winter hours',
  startDate: '2031-01-01',
  lengthDays: 30,
  repeats: 'once' as const,
  hours: { start: '10:00', end: '16:00' },
};
/** The built-in Ramadan as it is stored, to send back with a change. */
const ramadan = {
  kind: 'seasonal_hours' as const,
  nameAr: 'رمضان',
  nameEn: 'Ramadan',
  startDate: '2027-02-08',
  lengthDays: 30,
  repeats: 'yearly' as const,
  hours: { start: '10:00', end: '16:00' },
};

const daysOf = async (tenant: Tenant, year = 2031) =>
  (await listCalendarDays(t.deps, adminOf(tenant), { year })).items;

const updateEvents = (tenant: Tenant) =>
  t.deps.db
    .selectFrom('audit_events')
    .select(['actor_id', 'target_type', 'target_id', 'data'])
    .where('tenant_id', '=', tenant.tenantId)
    .where('action', '=', 'calendar_day.updated')
    .execute();

const rowOf = (id: string) =>
  t.deps.db.selectFrom('calendar_days').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

async function refusalOf(work: Promise<unknown>) {
  const error = await work.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Refusal);
  return error as Refusal;
}

describe('updateCalendarDay', () => {
  it('changes a day and writes calendar_day.updated with before and after', async () => {
    const own = await makeTenant(t.deps);
    const dayId = await addCalendarDay(t.deps, adminOf(own), holiday);

    await updateCalendarDay(t.deps, adminOf(own), {
      dayId,
      ...holiday,
      nameEn: ' Moved day ',
      startDate: '2031-05-05',
      lengthDays: 2,
    });

    expect((await daysOf(own)).find((d) => d.id === dayId)).toEqual({
      id: dayId,
      builtIn: null,
      ...holiday,
      nameEn: 'Moved day',
      startDate: '2031-05-05',
      lengthDays: 2,
      occurrences: [
        {
          repeatYear: null,
          startDate: '2031-05-05',
          endDate: '2031-05-06',
          lengthDays: 2,
          changed: false,
        },
      ],
    });
    expect(await updateEvents(own)).toEqual([
      {
        actor_id: own.tenantAdmin.id,
        target_type: 'calendar_day',
        target_id: dayId,
        data: {
          builtIn: null,
          fromKind: 'holiday',
          toKind: 'holiday',
          fromRepeats: 'once',
          toRepeats: 'once',
          fromStartDate: '2031-05-04',
          toStartDate: '2031-05-05',
          fromLengthDays: 1,
          toLengthDays: 2,
          fromStartTime: null,
          toStartTime: null,
          fromEndTime: null,
          toEndTime: null,
          namesChanged: true,
          droppedYears: [],
        },
      },
    ]);
  });

  it('records a new name only as namesChanged, with neither name in the event', async () => {
    const own = await makeTenant(t.deps);
    const dayId = await addCalendarDay(t.deps, adminOf(own), holiday);

    await updateCalendarDay(t.deps, adminOf(own), {
      dayId,
      ...holiday,
      nameAr: 'ذكرى التأسيس',
      nameEn: 'Company anniversary',
    });

    const [event] = await updateEvents(own);
    expect(event?.data).toEqual({
      builtIn: null,
      fromKind: 'holiday',
      toKind: 'holiday',
      fromRepeats: 'once',
      toRepeats: 'once',
      fromStartDate: '2031-05-04',
      toStartDate: '2031-05-04',
      fromLengthDays: 1,
      toLengthDays: 1,
      fromStartTime: null,
      toStartTime: null,
      fromEndTime: null,
      toEndTime: null,
      namesChanged: true,
      droppedYears: [],
    });
    const text = JSON.stringify(event);
    for (const name of ['إجازة الشركة', 'Company holiday', 'ذكرى التأسيس', 'Company anniversary']) {
      expect(text).not.toContain(name);
    }
  });

  it('records a change of length with namesChanged false', async () => {
    const own = await makeTenant(t.deps);
    const dayId = await addCalendarDay(t.deps, adminOf(own), holiday);

    await updateCalendarDay(t.deps, adminOf(own), { dayId, ...holiday, lengthDays: 3 });

    expect((await updateEvents(own))[0]?.data).toMatchObject({
      toLengthDays: 3,
      namesChanged: false,
    });
  });

  it('leaves the row as it was when an item of a later year is sent back', async () => {
    const own = await makeTenant(t.deps);
    const dayId = await addCalendarDay(t.deps, adminOf(own), {
      ...holiday,
      startDate: '2027-02-20',
      repeats: 'yearly',
    });
    const before = await rowOf(dayId);
    const item = (await daysOf(own, 2028)).find((d) => d.id === dayId);
    if (!item) throw new Error('The entry is not in the list of 2028');
    const { id: _, builtIn: __, occurrences, ...sent } = item;
    expect(occurrences.map((o) => o.startDate)).toEqual(['2028-02-20']);

    await updateCalendarDay(t.deps, adminOf(own), { dayId, ...sent });

    expect(await rowOf(dayId)).toEqual(before);
    expect((await daysOf(own, 2027)).map((d) => d.id)).toContain(dayId);
  });

  it('does not count a season as overlapping itself', async () => {
    const own = await makeTenant(t.deps);
    const dayId = await addCalendarDay(t.deps, adminOf(own), season);

    await updateCalendarDay(t.deps, adminOf(own), {
      dayId,
      ...season,
      lengthDays: 31,
      hours: { start: '09:00', end: '15:00' },
    });

    expect((await daysOf(own)).find((d) => d.id === dayId)).toMatchObject({
      lengthDays: 31,
      hours: { start: '09:00', end: '15:00' },
    });
  });

  it('refuses the built-in Ramadan as a holiday, and lets it have 29 days, keeping its mark', async () => {
    const own = await makeTenant(t.deps);
    const dayId = await builtInDay(t.deps, own, 'ramadan');

    const refusal = await refusalOf(
      updateCalendarDay(t.deps, adminOf(own), {
        dayId,
        ...ramadan,
        kind: 'holiday',
        hours: null,
      }),
    );
    await updateCalendarDay(t.deps, adminOf(own), { dayId, ...ramadan, lengthDays: 29 });

    expect(refusal.errors).toEqual([{ field: 'kind', code: 'invalid_value' }]);
    expect(await rowOf(dayId)).toMatchObject({
      kind: 'seasonal_hours',
      built_in: 'ramadan',
      length_days: 29,
    });
    expect((await updateEvents(own))[0]?.data).toMatchObject({
      builtIn: 'ramadan',
      namesChanged: false,
    });
  });

  it.each([
    ['hours on a holiday', { hours: { start: '09:00', end: '12:00' } }, 'hours', 'invalid_value'],
    [
      'a once entry of 366 days made yearly',
      { lengthDays: 366, repeats: 'yearly' as const },
      'lengthDays',
      'invalid_value',
    ],
    ['a name of only spaces', { nameEn: '  ' }, 'nameEn', 'required'],
  ])('refuses %s with 422 and leaves the day as it was', async (_name, change, field, code) => {
    const own = await makeTenant(t.deps);
    const dayId = await addCalendarDay(t.deps, adminOf(own), holiday);

    const refusal = await refusalOf(
      updateCalendarDay(t.deps, adminOf(own), { dayId, ...holiday, ...change }),
    );

    expect(refusal.errors).toEqual([{ field, code }]);
    expect((await daysOf(own)).find((d) => d.id === dayId)).toMatchObject(holiday);
    expect(await updateEvents(own)).toEqual([]);
  });

  it('refuses a season moved onto another one with 422 overlaps', async () => {
    const own = await makeTenant(t.deps);
    await addCalendarDay(t.deps, adminOf(own), season);
    const second = await addCalendarDay(t.deps, adminOf(own), {
      ...season,
      startDate: '2031-03-01',
    });

    const refusal = await refusalOf(
      updateCalendarDay(t.deps, adminOf(own), {
        dayId: second,
        ...season,
        startDate: '2031-01-30',
        lengthDays: 4,
      }),
    );

    expect(refusal.errors).toEqual([{ field: 'startDate', code: 'overlaps' }]);
    expect(await updateEvents(own)).toEqual([]);
  });

  it('answers 404 for another tenant day and for an unknown ID, and 403 for the GC', async () => {
    const own = await makeTenant(t.deps);
    const other = await makeTenant(t.deps);
    const theirs = await addCalendarDay(t.deps, adminOf(other), holiday);
    const mine = await addCalendarDay(t.deps, adminOf(own), holiday);

    const crossed = await refusalOf(
      updateCalendarDay(t.deps, adminOf(own), { dayId: theirs, ...holiday, nameEn: 'taken' }),
    );
    const unknown = await refusalOf(
      updateCalendarDay(t.deps, adminOf(own), {
        dayId: '01933b71-0000-7000-8000-00000000ffff',
        ...holiday,
      }),
    );
    const gc = await refusalOf(
      updateCalendarDay(t.deps, testActor(own.tenantId, own.gc.id, ['gc']), {
        dayId: mine,
        ...holiday,
      }),
    );

    expect(crossed).toMatchObject({ kind: 'not_found' });
    expect(unknown).toMatchObject({ kind: 'not_found' });
    expect(gc).toMatchObject({ kind: 'forbidden' });
    expect((await daysOf(other)).find((d) => d.id === theirs)?.nameEn).toBe('Company holiday');
  });

  // Guard: the unlocked findCalendarDay read before the permission check in update-calendar-day.ts.
  it('refuses the GC at once while another writer holds the calendar row', async () => {
    const own = await makeTenant(t.deps);
    const dayId = await addCalendarDay(t.deps, adminOf(own), holiday);
    const held = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('working_calendars')
        .select('tenant_id')
        .where('tenant_id', '=', own.tenantId)
        .forUpdate()
        .execute(),
    );
    const call = updateCalendarDay(t.deps, testActor(own.tenantId, own.gc.id, ['gc']), {
      dayId,
      ...holiday,
      nameEn: 'taken',
    });
    let timer: NodeJS.Timeout | undefined;
    const gaveUp = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('the refused caller waited behind the lock')),
        2000,
      );
    });
    let refusal: Refusal | undefined;
    try {
      // A refused caller must answer while the lock is held: waiting for it would be the defect.
      refusal = await Promise.race([refusalOf(call), gaveUp]);
    } finally {
      clearTimeout(timer);
      held.release();
    }
    await held.done;

    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
    expect((await daysOf(own)).find((d) => d.id === dayId)?.nameEn).toBe('Company holiday');
  });

  // Guard: the findWorkingCalendarForUpdate call in update-calendar-day.ts (a lock the other
  // calendar commands also take in their own files; this test removes only this command's call).
  it('ends with one success and one 422 when a season is moved onto one being added', async () => {
    const own = await makeTenant(t.deps);
    const moved = await addCalendarDay(t.deps, adminOf(own), {
      ...season,
      startDate: '2031-03-01',
    });
    const held = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('working_calendars')
        .select('tenant_id')
        .where('tenant_id', '=', own.tenantId)
        .forUpdate()
        .execute(),
    );
    // Alone, either call would succeed; together their seasons share 2031-01-20 to 01-30.
    const move = updateCalendarDay(t.deps, adminOf(own), {
      dayId: moved,
      ...season,
      startDate: '2031-01-20',
      lengthDays: 22,
    });
    const add = addCalendarDay(t.deps, adminOf(own), season);
    const settled = Promise.allSettled([move, add]);
    try {
      // Without the lock nobody waits there, and the wait fails with "never waited on a lock".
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
    // Add first leaves two seasons (the move is refused); the move first leaves one (the add is).
    const stored = (await daysOf(own))
      .filter((d) => d.kind === 'seasonal_hours' && d.builtIn === null)
      .flatMap((d) => d.occurrences)
      .sort((x, y) => x.startDate.localeCompare(y.startDate));
    expect([1, 2]).toContain(stored.length);
    for (let i = 1; i < stored.length; i++) {
      expect(
        (stored[i - 1] as { endDate: string }).endDate <
          (stored[i] as { startDate: string }).startDate,
      ).toBe(true);
    }
  });
});

describe('updateCalendarDay on an entry with changed years', () => {
  /** The built-in Eid al-Fitr as it is stored, to send back with a change. */
  const eid = {
    kind: 'holiday' as const,
    nameAr: 'عيد الفطر',
    nameEn: 'Eid al-Fitr',
    startDate: '2027-03-09',
    lengthDays: 4,
    repeats: 'yearly' as const,
    hours: null,
  };
  const yearlyHoliday = { ...holiday, startDate: '2027-05-10', repeats: 'yearly' as const };

  /** A tenant with Eid al-Fitr picked and 1448 moved to 10 March. */
  async function tenantWithMovedEid() {
    const own = await makeTenant(t.deps);
    const dayId = await builtInDay(t.deps, own, 'eid_al_fitr');
    await change(own, dayId, 1448, '2027-03-10');
    return { own, dayId };
  }
  const change = (
    tenant: Tenant,
    dayId: string,
    repeatYear: number,
    startDate: string,
    lengthDays = 4,
  ) => insertChangedYear(t.deps.db, tenant.tenantId, dayId, { repeatYear, startDate, lengthDays });

  const periodsOf = async (tenant: Tenant, dayId: string, year: number) =>
    (await daysOf(tenant, year)).find((day) => day.id === dayId)?.occurrences;
  const changedRows = (tenant: Tenant) =>
    t.deps.db
      .selectFrom('calendar_day_changes')
      .select(['calendar_day_id', 'repeat_year', 'start_date', 'length_days'])
      .where('tenant_id', '=', tenant.tenantId)
      .orderBy('calendar_day_id')
      .orderBy('repeat_year')
      .execute();
  const droppedOf = async (tenant: Tenant) =>
    (await updateEvents(tenant)).map(
      (event) => (event.data as { droppedYears: number[] }).droppedYears,
    );
  const period = (
    repeatYear: number | null,
    startDate: string,
    endDate: string,
    lengthDays: number,
    changed = false,
  ) => ({ repeatYear, startDate, endDate, lengthDays, changed });

  it('keeps the length of a changed year and gives the others the new one', async () => {
    const { own, dayId } = await tenantWithMovedEid();

    await updateCalendarDay(t.deps, adminOf(own), { dayId, ...eid, lengthDays: 6 });

    expect(await periodsOf(own, dayId, 2027)).toEqual([
      period(1448, '2027-03-10', '2027-03-13', 4, true),
    ]);
    expect(await periodsOf(own, dayId, 2028)).toEqual([
      period(1449, '2028-02-26', '2028-03-02', 6),
    ]);
    expect(await droppedOf(own)).toEqual([[]]);
  });

  it('drops the changed year of an entry made once, which does not come back', async () => {
    const { own, dayId } = await tenantWithMovedEid();

    await updateCalendarDay(t.deps, adminOf(own), { dayId, ...eid, repeats: 'once' });

    expect(await periodsOf(own, dayId, 2027)).toEqual([
      period(null, '2027-03-09', '2027-03-12', 4),
    ]);
    expect(await changedRows(own)).toEqual([]);
    expect(await droppedOf(own)).toEqual([[1448]]);

    await updateCalendarDay(t.deps, adminOf(own), { dayId, ...eid });

    expect(await periodsOf(own, dayId, 2027)).toEqual([
      period(1448, '2027-03-09', '2027-03-12', 4),
    ]);
  });

  it('drops only the years before a later start', async () => {
    const { own, dayId } = await tenantWithMovedEid();
    await change(own, dayId, 1455, '2033-12-24');

    await updateCalendarDay(t.deps, adminOf(own), { dayId, ...eid, startDate: '2028-02-26' });

    expect(await droppedOf(own)).toEqual([[1448]]);
    expect(await changedRows(own)).toEqual([
      { calendar_day_id: dayId, repeat_year: 1455, start_date: '2033-12-24', length_days: 4 },
    ]);
    expect(await periodsOf(own, dayId, 2033)).toContainEqual(
      period(1455, '2033-12-24', '2033-12-27', 4, true),
    );
  });

  it('refuses an edit that would put a year over a changed one, and writes nothing', async () => {
    const own = await makeTenant(t.deps);
    const dayId = await addCalendarDay(t.deps, adminOf(own), yearlyHoliday);
    await change(own, dayId, 2027, '2028-05-01', 1);
    const before = await rowOf(dayId);

    const refusal = await refusalOf(
      updateCalendarDay(t.deps, adminOf(own), {
        dayId,
        ...yearlyHoliday,
        startDate: '2027-04-20',
      }),
    );

    expect(refusal).toMatchObject({ kind: 'invalid', code: 'validation_failed' });
    expect(refusal.errors).toEqual([{ field: 'startDate', code: 'overlaps' }]);
    expect(await rowOf(dayId)).toEqual(before);
    expect(await changedRows(own)).toHaveLength(1);
    expect(await updateEvents(own)).toEqual([]);
  });

  // Guard: the kept changes update-calendar-day.ts passes to checkCalendarDay, for its season check.
  it('refuses to make a holiday a season when its changed year is on another season', async () => {
    const own = await makeTenant(t.deps);
    const dayId = await addCalendarDay(t.deps, adminOf(own), yearlyHoliday);
    await change(own, dayId, 2028, '2028-10-01', 30);
    await addCalendarDay(t.deps, adminOf(own), {
      ...season,
      startDate: '2028-10-10',
      lengthDays: 3,
    });

    const refusal = await refusalOf(
      updateCalendarDay(t.deps, adminOf(own), {
        dayId,
        ...yearlyHoliday,
        kind: 'seasonal_hours',
        hours: season.hours,
      }),
    );

    expect(refusal.errors).toEqual([{ field: 'startDate', code: 'overlaps' }]);
    expect(await updateEvents(own)).toEqual([]);
  });

  it.each([
    ['2028-01-01', '2028-01-02', '2027-12-30'],
    ['2027-12-30', '2028-12-28', '2028-01-01'],
  ])(
    'refuses to move a holiday of %s so far that its changed year on %s goes with another period',
    async (from, changedTo, to) => {
      const own = await makeTenant(t.deps);
      const entry = { ...yearlyHoliday, startDate: from };
      const dayId = await addCalendarDay(t.deps, adminOf(own), entry);
      await change(own, dayId, 2028, changedTo, 1);
      const before = await rowOf(dayId);

      const refusal = await refusalOf(
        updateCalendarDay(t.deps, adminOf(own), { dayId, ...entry, startDate: to }),
      );

      expect(refusal.errors).toEqual([{ field: 'startDate', code: 'overlaps' }]);
      expect(await rowOf(dayId)).toEqual(before);
      expect(await changedRows(own)).toEqual([
        { calendar_day_id: dayId, repeat_year: 2028, start_date: changedTo, length_days: 1 },
      ]);
      expect(await updateEvents(own)).toEqual([]);
    },
  );

  it('drops and names a changed year that the new start moves past 2200', async () => {
    const own = await makeTenant(t.deps);
    const dayId = await builtInDay(t.deps, own, 'eid_al_fitr');
    await change(own, dayId, 1627, '2200-11-10');

    await updateCalendarDay(t.deps, adminOf(own), { dayId, ...eid, startDate: '2027-05-16' });

    expect(await droppedOf(own)).toEqual([[1627]]);
    expect(await changedRows(own)).toEqual([]);
  });

  it('drops nothing when the edit that would drop a year is refused', async () => {
    const { own, dayId } = await tenantWithMovedEid();

    const refusal = await refusalOf(
      updateCalendarDay(t.deps, adminOf(own), { dayId, ...eid, repeats: 'once', nameAr: ' ' }),
    );

    expect(refusal.errors).toEqual([{ field: 'nameAr', code: 'required' }]);
    expect(await changedRows(own)).toHaveLength(1);
    expect(await updateEvents(own)).toEqual([]);
  });

  it("leaves another entry's changes when one entry drops its own", async () => {
    const { own, dayId } = await tenantWithMovedEid();
    const adha = await builtInDay(t.deps, own, 'eid_al_adha');
    await change(own, adha, 1448, '2027-05-17');

    await updateCalendarDay(t.deps, adminOf(own), { dayId, ...eid, repeats: 'once' });

    expect(await changedRows(own)).toEqual([
      { calendar_day_id: adha, repeat_year: 1448, start_date: '2027-05-17', length_days: 4 },
    ]);
  });
});

// Guard: the leavesNoWork call in update-calendar-day.ts.
describe('updateCalendarDay, when the holiday would leave no work', () => {
  const yearly = (change: object) => ({ ...holiday, repeats: 'yearly' as const, ...change });
  const once = (change: object) => ({ ...holiday, ...change });

  /** The rows, the changed years, and the events of an update: what a refusal may not touch. */
  const stateOf = async (tenant: Tenant) => ({
    rows: await t.deps.db
      .selectFrom('calendar_days')
      .selectAll()
      .where('tenant_id', '=', tenant.tenantId)
      .orderBy('id')
      .execute(),
    changes: await t.deps.db
      .selectFrom('calendar_day_changes')
      .selectAll()
      .where('tenant_id', '=', tenant.tenantId)
      .execute(),
    events: await updateEvents(tenant),
  });

  async function refused(tenant: Tenant, input: Parameters<typeof updateCalendarDay>[2]) {
    const before = await stateOf(tenant);

    const refusal = await refusalOf(updateCalendarDay(t.deps, adminOf(tenant), input));

    expect(refusal).toMatchObject({ kind: 'invalid', code: 'validation_failed' });
    expect(refusal.errors).toEqual([{ field: 'lengthDays', code: 'invalid_value' }]);
    expect(await stateOf(tenant)).toEqual(before);
  }

  // 365 days from 1 March 2027 leave only 29 February 2028 free before the years run together.
  it('refuses a yearly holiday of 300 days given 365', async () => {
    const own = await makeTenant(t.deps);
    const entry = yearly({ startDate: '2027-03-01', lengthDays: 300 });
    const dayId = await addCalendarDay(t.deps, adminOf(own), entry);

    await refused(own, { dayId, ...entry, lengthDays: 365 });
  });

  it('refuses the second of two holidays side by side given a day more', async () => {
    const own = await makeTenant(t.deps);
    await addCalendarDay(t.deps, adminOf(own), once({ startDate: '2026-11-15', lengthDays: 182 }));
    const second = once({ startDate: '2027-05-16', lengthDays: 182 });
    const dayId = await addCalendarDay(t.deps, adminOf(own), second);

    await refused(own, { dayId, ...second, lengthDays: 183 });
  });

  it('refuses a new name of a stored holiday that leaves no work', async () => {
    const own = await makeTenant(t.deps);
    const stored = yearly({ startDate: '2027-01-01', lengthDays: 364 });
    const dayId = await insertDay(t.deps.db, own.tenantId, {
      startDate: stored.startDate,
      lengthDays: stored.lengthDays,
    });
    await t.deps.db
      .updateTable('calendar_days')
      .set({ repeats: 'yearly' })
      .where('id', '=', dayId)
      .execute();

    await refused(own, { dayId, ...stored, nameEn: 'Renamed' });
  });

  // The new values alone would pass: 30 days a year. With 2028 kept at 350 days, to 16 May 2029,
  // the 2029 period starts the next day, and 2028-06-01 to 2029-06-15 is 380 days.
  it('judges the new values with the changed years the entry keeps', async () => {
    const own = await makeTenant(t.deps);
    const entry = yearly({ startDate: '2027-06-01', lengthDays: 10 });
    const dayId = await addCalendarDay(t.deps, adminOf(own), entry);
    await insertChangedYear(t.deps.db, own.tenantId, dayId, {
      repeatYear: 2028,
      startDate: '2028-06-01',
      lengthDays: 350,
    });

    await refused(own, { dayId, ...entry, startDate: '2027-05-17', lengthDays: 30 });
  });

  it('refuses seasonal hours of 366 days made a holiday', async () => {
    const own = await makeTenant(t.deps);
    const entry = { ...season, startDate: '2026-11-15', lengthDays: 366 };
    const dayId = await addCalendarDay(t.deps, adminOf(own), entry);

    await refused(own, { dayId, ...entry, kind: 'holiday', hours: null });
  });
});
