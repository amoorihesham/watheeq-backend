import { describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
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
  label: 'company_day',
  startDate: '2027-05-04',
  endDate: '2027-05-04',
  hours: null,
  ...change,
});
const ramadan = (change: object = {}) => ({
  kind: 'ramadan' as const,
  label: 'ramadan',
  startDate: '2027-02-08',
  endDate: '2027-03-09',
  hours: { start: '10:00', end: '16:00' },
  ...change,
});

/** Every day of the tenant, by `year`; a fresh tenant already holds the default calendar's. */
const daysOf = async (tenant: Tenant, year: number) =>
  (await listCalendarDays(t.deps, adminOf(tenant), { year })).items;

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

/** A tenant with no Ramadan range in 2031, so the ranges of a test are the only ones there. */
describe('addCalendarDay', () => {
  it('adds a holiday and writes calendar_day.added with its values', async () => {
    const own = await makeTenant(t.deps);

    const id = await addCalendarDay(
      t.deps,
      adminOf(own),
      holiday({ startDate: '2031-05-04', endDate: '2031-05-04' }),
    );

    expect(await daysOf(own, 2031)).toContainEqual({
      id,
      kind: 'holiday',
      label: 'company_day',
      startDate: '2031-05-04',
      endDate: '2031-05-04',
      hours: null,
    });
    expect(await dayEvents(own)).toEqual([
      {
        actor_id: own.tenantAdmin.id,
        target_type: 'calendar_day',
        target_id: id,
        data: {
          kind: 'holiday',
          label: 'company_day',
          startDate: '2031-05-04',
          endDate: '2031-05-04',
          startTime: null,
          endTime: null,
        },
      },
    ]);
  });

  it('stores a backdated holiday (Q5)', async () => {
    const own = await makeTenant(t.deps);

    const id = await addCalendarDay(
      t.deps,
      adminOf(own),
      holiday({ startDate: '2001-03-05', endDate: '2001-03-05' }),
    );

    expect((await daysOf(own, 2001)).map((d) => d.id)).toEqual([id]);
  });

  it('lists a range from 2026-12-30 to 2027-01-02 under 2026 and under 2027', async () => {
    const own = await makeTenant(t.deps);

    const id = await addCalendarDay(
      t.deps,
      adminOf(own),
      holiday({ label: 'year_end', startDate: '2026-12-30', endDate: '2027-01-02' }),
    );

    expect((await daysOf(own, 2026)).map((d) => d.id)).toContain(id);
    expect((await daysOf(own, 2027)).map((d) => d.id)).toContain(id);
    expect((await daysOf(own, 2028)).map((d) => d.id)).not.toContain(id);
  });

  it('stores Ramadan hours and writes them as startTime and endTime', async () => {
    const own = await makeTenant(t.deps);

    await addCalendarDay(
      t.deps,
      adminOf(own),
      ramadan({
        startDate: '2031-01-01',
        endDate: '2031-01-30',
        hours: { start: '09:00', end: '14:00' },
      }),
    );

    expect((await dayEvents(own))[0]?.data).toMatchObject({
      kind: 'ramadan',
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
    [
      'a Ramadan range without hours',
      ramadan({ startDate: '2031-01-01', endDate: '2031-01-30', hours: null }),
      'hours',
      'invalid_value',
    ],
    [
      'an end date before the start date',
      holiday({ startDate: '2031-05-05', endDate: '2031-05-04' }),
      'endDate',
      'invalid_value',
    ],
    [
      'a Ramadan range overlapping the default one',
      ramadan({ startDate: '2027-03-01', endDate: '2027-03-02' }),
      'startDate',
      'overlaps',
    ],
  ])('refuses %s with 422 and writes nothing', async (_name, input, field, code) => {
    const own = await makeTenant(t.deps);
    const before = await daysOf(own, 2027);

    const refusal = await refusalOf(addCalendarDay(t.deps, adminOf(own), input));

    expect(refusal).toMatchObject({ kind: 'invalid', code: 'validation_failed' });
    expect(refusal.errors).toEqual([{ field, code }]);
    expect(await dayEvents(own)).toEqual([]);
    expect(await daysOf(own, 2027)).toEqual(before);
  });

  it('lets a holiday overlap a Ramadan range', async () => {
    const own = await makeTenant(t.deps);
    const [existing] = (await daysOf(own, 2027)).filter((d) => d.kind === 'ramadan');

    await addCalendarDay(
      t.deps,
      adminOf(own),
      holiday({ startDate: existing?.startDate, endDate: existing?.endDate }),
    );

    expect(await dayEvents(own)).toHaveLength(1);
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
  it('ends with one row and one 422 when two overlapping Ramadan ranges are added at once', async () => {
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
    const one = addCalendarDay(
      t.deps,
      admin,
      ramadan({ startDate: '2031-01-01', endDate: '2031-01-30' }),
    );
    const two = addCalendarDay(
      t.deps,
      admin,
      ramadan({ startDate: '2031-01-20', endDate: '2031-02-10' }),
    );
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
    expect((await daysOf(own, 2031)).filter((d) => d.kind === 'ramadan')).toHaveLength(1);
    expect(await dayEvents(own)).toHaveLength(1);
  });
});
