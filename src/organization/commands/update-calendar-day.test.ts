import { describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import { builtInDay } from '../../../test/support/calendar-days.ts';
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
