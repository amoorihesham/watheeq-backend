import { describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import { insertChangedYear } from '../../../test/support/calendar-days.ts';
import { useTestDeps } from '../../../test/support/deps.ts';
import { heldOpen } from '../../../test/support/lock-waiters.ts';
import { makeTenant } from '../../../test/support/tenant.ts';
import { Refusal } from '../../core/refusal.ts';
import { listCalendarDays } from '../settings.ts';
import { addCalendarDay } from './add-calendar-day.ts';
import { removeCalendarDay } from './remove-calendar-day.ts';

const t = useTestDeps();
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const adminOf = (tenant: Tenant) =>
  testActor(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']);

const past = {
  kind: 'holiday' as const,
  nameAr: 'يوم قديم',
  nameEn: 'Old day',
  startDate: '2001-03-05',
  lengthDays: 2,
  repeats: 'once' as const,
  hours: null,
};

const removedEvents = (tenant: Tenant) =>
  t.deps.db
    .selectFrom('audit_events')
    .select(['actor_id', 'target_type', 'target_id', 'data'])
    .where('tenant_id', '=', tenant.tenantId)
    .where('action', '=', 'calendar_day.removed')
    .execute();

async function refusalOf(work: Promise<unknown>) {
  const error = await work.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Refusal);
  return error as Refusal;
}

describe('removeCalendarDay', () => {
  it('removes a past day and writes calendar_day.removed with its values', async () => {
    const own = await makeTenant(t.deps);
    const dayId = await addCalendarDay(t.deps, adminOf(own), past);

    await removeCalendarDay(t.deps, adminOf(own), { dayId });

    expect((await listCalendarDays(t.deps, adminOf(own), { year: 2001 })).items).toEqual([]);
    expect(await removedEvents(own)).toEqual([
      {
        actor_id: own.tenantAdmin.id,
        target_type: 'calendar_day',
        target_id: dayId,
        data: {
          kind: 'holiday',
          builtIn: null,
          repeats: 'once',
          startDate: '2001-03-05',
          lengthDays: 2,
          startTime: null,
          endTime: null,
        },
      },
    ]);
  });

  it('removes an entry with its changed years, and only those', async () => {
    const own = await makeTenant(t.deps);
    const yearly = { ...past, repeats: 'yearly' as const };
    const dayId = await addCalendarDay(t.deps, adminOf(own), yearly);
    const kept = await addCalendarDay(t.deps, adminOf(own), yearly);
    const change = (id: string, repeatYear: number) =>
      insertChangedYear(t.deps.db, own.tenantId, id, {
        repeatYear,
        startDate: `${repeatYear}-03-07`,
        lengthDays: 2,
      });
    await change(dayId, 2002);
    await change(dayId, 2003);
    await change(kept, 2002);

    await removeCalendarDay(t.deps, adminOf(own), { dayId });

    const left = await t.deps.db
      .selectFrom('calendar_day_changes')
      .select(['calendar_day_id', 'repeat_year'])
      .where('tenant_id', '=', own.tenantId)
      .execute();
    expect(left).toEqual([{ calendar_day_id: kept, repeat_year: 2002 }]);
    const [event] = await removedEvents(own);
    expect(Object.keys(event?.data ?? {}).sort()).toEqual([
      'builtIn',
      'endTime',
      'kind',
      'lengthDays',
      'repeats',
      'startDate',
      'startTime',
    ]);
  });

  it('answers 404 for another tenant day, which stays, and for a second removal', async () => {
    const own = await makeTenant(t.deps);
    const other = await makeTenant(t.deps);
    const theirs = await addCalendarDay(t.deps, adminOf(other), past);

    const crossed = await refusalOf(removeCalendarDay(t.deps, adminOf(own), { dayId: theirs }));

    expect(crossed).toMatchObject({ kind: 'not_found' });
    expect((await listCalendarDays(t.deps, adminOf(other), { year: 2001 })).items).toHaveLength(1);
    await removeCalendarDay(t.deps, adminOf(other), { dayId: theirs });
    const again = await refusalOf(removeCalendarDay(t.deps, adminOf(other), { dayId: theirs }));
    expect(again).toMatchObject({ kind: 'not_found' });
    expect(await removedEvents(own)).toEqual([]);
  });

  it('refuses the GC with 403 and keeps the day', async () => {
    const own = await makeTenant(t.deps);
    const dayId = await addCalendarDay(t.deps, adminOf(own), past);

    const refusal = await refusalOf(
      removeCalendarDay(t.deps, testActor(own.tenantId, own.gc.id, ['gc']), { dayId }),
    );

    expect(refusal).toMatchObject({ kind: 'forbidden' });
    expect((await listCalendarDays(t.deps, adminOf(own), { year: 2001 })).items).toHaveLength(1);
  });

  // Guard: the unlocked findCalendarDay read before the permission check in remove-calendar-day.ts.
  it('refuses the GC at once while another writer holds the calendar row', async () => {
    const own = await makeTenant(t.deps);
    const dayId = await addCalendarDay(t.deps, adminOf(own), past);
    const held = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('working_calendars')
        .select('tenant_id')
        .where('tenant_id', '=', own.tenantId)
        .forUpdate()
        .execute(),
    );
    const call = removeCalendarDay(t.deps, testActor(own.tenantId, own.gc.id, ['gc']), { dayId });
    let refusal: Refusal | undefined;

    // A refused caller must answer while the lock is held: waiting for it would be the defect.
    let timer: NodeJS.Timeout | undefined;
    const gaveUp = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('the refused caller waited behind the lock')),
        2000,
      );
    });
    try {
      refusal = await Promise.race([refusalOf(call), gaveUp]);
    } finally {
      clearTimeout(timer);
      held.release();
    }
    await held.done;

    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
    expect((await listCalendarDays(t.deps, adminOf(own), { year: 2001 })).items).toHaveLength(1);
  });
});
