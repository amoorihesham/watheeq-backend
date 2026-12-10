import { describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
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
  label: 'company_day',
  startDate: '2031-05-04',
  endDate: '2031-05-04',
  hours: null,
};
const ramadan = {
  kind: 'ramadan' as const,
  label: 'ramadan',
  startDate: '2031-01-01',
  endDate: '2031-01-30',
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
      label: 'moved_day',
      startDate: '2031-05-05',
      endDate: '2031-05-06',
    });

    expect((await daysOf(own)).find((d) => d.id === dayId)).toEqual({
      id: dayId,
      ...holiday,
      label: 'moved_day',
      startDate: '2031-05-05',
      endDate: '2031-05-06',
    });
    expect(await updateEvents(own)).toEqual([
      {
        actor_id: own.tenantAdmin.id,
        target_type: 'calendar_day',
        target_id: dayId,
        data: {
          fromKind: 'holiday',
          toKind: 'holiday',
          fromLabel: 'company_day',
          toLabel: 'moved_day',
          fromStartDate: '2031-05-04',
          toStartDate: '2031-05-05',
          fromEndDate: '2031-05-04',
          toEndDate: '2031-05-06',
          fromStartTime: null,
          toStartTime: null,
          fromEndTime: null,
          toEndTime: null,
        },
      },
    ]);
  });

  it('does not count the Ramadan range as overlapping itself', async () => {
    const own = await makeTenant(t.deps);
    const dayId = await addCalendarDay(t.deps, adminOf(own), ramadan);

    await updateCalendarDay(t.deps, adminOf(own), {
      dayId,
      ...ramadan,
      endDate: '2031-01-31',
      hours: { start: '09:00', end: '15:00' },
    });

    expect((await daysOf(own)).find((d) => d.id === dayId)).toMatchObject({
      endDate: '2031-01-31',
      hours: { start: '09:00', end: '15:00' },
    });
  });

  it.each([
    ['hours on a holiday', { hours: { start: '09:00', end: '12:00' } }, 'hours', 'invalid_value'],
    ['an end date before the start', { endDate: '2031-05-03' }, 'endDate', 'invalid_value'],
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

  it('refuses a Ramadan range moved onto another one with 422 overlaps', async () => {
    const own = await makeTenant(t.deps);
    await addCalendarDay(t.deps, adminOf(own), ramadan);
    const second = await addCalendarDay(t.deps, adminOf(own), {
      ...ramadan,
      startDate: '2031-03-01',
      endDate: '2031-03-30',
    });

    const refusal = await refusalOf(
      updateCalendarDay(t.deps, adminOf(own), {
        dayId: second,
        ...ramadan,
        startDate: '2031-01-30',
        endDate: '2031-02-02',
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
      updateCalendarDay(t.deps, adminOf(own), { dayId: theirs, ...holiday, label: 'taken' }),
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
    expect((await daysOf(other)).find((d) => d.id === theirs)?.label).toBe('company_day');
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
      label: 'taken',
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
    expect((await daysOf(own)).find((d) => d.id === dayId)?.label).toBe('company_day');
  });

  // Guard: the findWorkingCalendarForUpdate call in update-calendar-day.ts (a lock the other
  // calendar commands also take in their own files; this test removes only this command's call).
  it('ends with one success and one 422 when a range is moved onto one being added', async () => {
    const own = await makeTenant(t.deps);
    const moved = await addCalendarDay(t.deps, adminOf(own), {
      ...ramadan,
      startDate: '2031-03-01',
      endDate: '2031-03-30',
    });
    const held = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('working_calendars')
        .select('tenant_id')
        .where('tenant_id', '=', own.tenantId)
        .forUpdate()
        .execute(),
    );
    // Alone, either call would succeed; together their ranges overlap on 2031-01-20 to 01-30.
    const move = updateCalendarDay(t.deps, adminOf(own), {
      dayId: moved,
      ...ramadan,
      startDate: '2031-01-20',
      endDate: '2031-02-10',
    });
    const add = addCalendarDay(t.deps, adminOf(own), ramadan);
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
    // Add first leaves two ranges (the move is refused); the move first leaves one (the add is).
    const ranges = (await daysOf(own))
      .filter((d) => d.kind === 'ramadan')
      .map((d) => ({ start: d.startDate, end: d.endDate }))
      .sort((x, y) => x.start.localeCompare(y.start));
    expect([1, 2]).toContain(ranges.length);
    for (let i = 1; i < ranges.length; i++) {
      expect((ranges[i - 1] as { end: string }).end < (ranges[i] as { start: string }).start).toBe(
        true,
      );
    }
  });
});
