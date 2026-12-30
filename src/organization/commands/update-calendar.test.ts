import { beforeAll, describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import { builtInDay, insertDay } from '../../../test/support/calendar-days.ts';
import { useTestDeps } from '../../../test/support/deps.ts';
import { heldOpen, waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import { addRequester, makeTenant } from '../../../test/support/tenant.ts';
import { Refusal } from '../../core/refusal.ts';
import { acceptRequest } from '../../requests/commands/accept-request.ts';
import { createRequest } from '../../requests/commands/create-request.ts';
import { getRequestDetail } from '../../requests/request-detail.ts';
import { getCalendar } from '../settings.ts';
import { updateCalendar } from './update-calendar.ts';

const t = useTestDeps();
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const adminOf = (tenant: Tenant) =>
  testActor(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']);

const DEFAULT = {
  timezone: 'Asia/Riyadh',
  workDays: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'] as const,
  workingHours: { start: '08:00', end: '17:00' },
};
const input = (change: object = {}) => ({
  ...DEFAULT,
  workDays: [...DEFAULT.workDays],
  ...change,
});

const calendarEvents = (tenant: Tenant) =>
  t.deps.db
    .selectFrom('audit_events')
    .select(['actor_id', 'target_type', 'target_id', 'data'])
    .where('tenant_id', '=', tenant.tenantId)
    .where('action', '=', 'calendar.updated')
    .execute();

async function refusalOf(work: Promise<unknown>) {
  const error = await work.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Refusal);
  return error as Refusal;
}

describe('updateCalendar', () => {
  let tenant: Tenant;
  beforeAll(async () => {
    tenant = await makeTenant(t.deps);
  });

  it('changes the week and hours and writes calendar.updated with before and after', async () => {
    const own = await makeTenant(t.deps);

    await updateCalendar(
      t.deps,
      adminOf(own),
      input({
        timezone: 'Europe/London',
        workDays: ['monday', 'friday'],
        workingHours: { start: '09:30', end: '16:00' },
      }),
    );

    expect(await getCalendar(t.deps, adminOf(own))).toEqual({
      timezone: 'Europe/London',
      workDays: ['monday', 'friday'],
      workingHours: { start: '09:30', end: '16:00' },
    });
    expect(await calendarEvents(own)).toEqual([
      {
        actor_id: own.tenantAdmin.id,
        target_type: 'calendar',
        target_id: own.tenantId,
        data: {
          fromTimezone: 'Asia/Riyadh',
          toTimezone: 'Europe/London',
          fromWorkDays: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'],
          toWorkDays: ['monday', 'friday'],
          fromStartTime: '08:00',
          toStartTime: '09:30',
          fromEndTime: '17:00',
          toEndTime: '16:00',
        },
      },
    ]);
  });

  it.each([
    ['an unknown zone', { timezone: 'Mars/Olympus' }, 'timezone'],
    ['no work days', { workDays: [] }, 'workDays'],
    ['a repeated work day', { workDays: ['sunday', 'sunday'] }, 'workDays'],
    [
      'hours ending before they start',
      { workingHours: { start: '17:00', end: '08:00' } },
      'workingHours',
    ],
  ])('refuses %s with 422 and writes nothing', async (_name, change, field) => {
    const own = await makeTenant(t.deps);

    const refusal = await refusalOf(updateCalendar(t.deps, adminOf(own), input(change)));

    expect(refusal).toMatchObject({ kind: 'invalid', code: 'validation_failed' });
    expect(refusal.errors).toEqual([{ field, code: 'invalid_value' }]);
    expect(await calendarEvents(own)).toEqual([]);
    expect(await getCalendar(t.deps, adminOf(own))).toEqual(DEFAULT);
  });

  it('refuses the GC with 403 and a handler too', async () => {
    const gc = testActor(tenant.tenantId, tenant.gc.id, ['gc']);
    const handler = testActor(tenant.tenantId, tenant.handlerOne.id, ['handler']);

    for (const actor of [gc, handler]) {
      const refusal = await refusalOf(
        updateCalendar(t.deps, actor, input({ workDays: ['sunday'] })),
      );
      expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
    }
    expect(await calendarEvents(tenant)).toEqual([]);
  });

  it('moves an open request deadline when Thursday stops being a work day', async () => {
    const own = await makeTenant(t.deps);
    const sara = await addRequester(t.deps, own, 'Sara');
    const gc = testActor(own.tenantId, own.gc.id, ['gc']);
    const { id } = await createRequest(t.deps, testActor(own.tenantId, sara.id, ['requester']), {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: 'Overtime policy',
      description: 'Does the new overtime policy comply with the labour law?',
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    });
    // Accepted on Sunday 2026-11-08 at 10:00 in Riyadh (07:00Z, UTC+3): 5400 working minutes.
    await acceptRequest(t.deps, gc, id, { handlerId: own.handlerOne.id });

    // Sunday to Thursday: 420 minutes are left on the 8th, then 9 full days of 540 make 5280
    // by Sunday 22 Nov (the 15th to 19th is one full week), and 120 more end at 10:00 that day.
    expect((await getRequestDetail(t.deps, gc, id)).clock?.deadlineAt).toBe(
      '2026-11-22T07:00:00.000Z',
    );

    await updateCalendar(
      t.deps,
      adminOf(own),
      input({ workDays: ['sunday', 'monday', 'tuesday', 'wednesday'] }),
    );

    // Sunday to Wednesday: 420 on the 8th, 3 days (9th to 11th), 4 days (15th to 18th), 2 days
    // (22nd, 23rd) make 5280 on Monday 23 Nov, and the last 120 end at 10:00 on Tuesday 24 Nov.
    expect((await getRequestDetail(t.deps, gc, id)).clock?.deadlineAt).toBe(
      '2026-11-24T07:00:00.000Z',
    );
  });

  // Guard: the findWorkingCalendarForUpdate call in update-calendar.ts (a lock the other calendar
  // commands also take in their own files; this test removes only this command's call).
  it('writes two chained events for two updates at once, each starting from the last', async () => {
    const own = await makeTenant(t.deps);
    const admin = adminOf(own);
    // Hold the row so both updates are certainly in flight before either may go on.
    const held = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('working_calendars')
        .select('tenant_id')
        .where('tenant_id', '=', own.tenantId)
        .forUpdate()
        .execute(),
    );
    const one = updateCalendar(
      t.deps,
      admin,
      input({ workingHours: { start: '08:00', end: '16:00' } }),
    );
    const two = updateCalendar(
      t.deps,
      admin,
      input({ workingHours: { start: '08:00', end: '15:00' } }),
    );
    try {
      await waitForLockWaiters(t.deps.db, 2);
    } finally {
      // Release even when the check fails, so a broken lock never leaves a transaction open.
      held.release();
    }
    await Promise.all([one, two, held.done]);

    const events = (await calendarEvents(own)).map(
      (e) => e.data as { fromEndTime: string; toEndTime: string },
    );
    expect(events).toHaveLength(2);
    const first = events.find((d) => d.fromEndTime === '17:00');
    const second = events.find((d) => d !== first);
    expect(first).toBeDefined();
    expect(second?.fromEndTime).toBe(first?.toEndTime);
    expect((await getCalendar(t.deps, admin)).workingHours.end).toBe(second?.toEndTime);
  });
});

describe('the shortest working day (FR-1.16)', () => {
  const hours = (end: string) => input({ workingHours: { start: '08:00', end } });

  it('refuses 59 minutes beside a Ramadan of 6 hours, writing nothing', async () => {
    const own = await makeTenant(t.deps);
    await builtInDay(t.deps, own, 'ramadan');

    const refusal = await refusalOf(updateCalendar(t.deps, adminOf(own), hours('08:59')));

    expect(refusal).toMatchObject({ kind: 'invalid', code: 'validation_failed' });
    expect(refusal.errors).toEqual([{ field: 'workingHours', code: 'invalid_value' }]);
    expect(await calendarEvents(own)).toEqual([]);
    expect(await getCalendar(t.deps, adminOf(own))).toEqual(DEFAULT);
  });

  it('accepts 60 minutes beside a season of 60', async () => {
    const own = await makeTenant(t.deps);
    await insertDay(t.deps.db, own.tenantId, {
      startDate: '2027-07-01',
      hours: { start: '10:00', end: '11:00' },
    });

    await updateCalendar(t.deps, adminOf(own), hours('09:00'));

    expect((await getCalendar(t.deps, adminOf(own))).workingHours).toEqual({
      start: '08:00',
      end: '09:00',
    });
  });
});
