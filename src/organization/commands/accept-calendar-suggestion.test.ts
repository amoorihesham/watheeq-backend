import { describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import { type builtInDay, pickBuiltIns } from '../../../test/support/calendar-days.ts';
import { useTestDeps } from '../../../test/support/deps.ts';
import { heldOpen, waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import { makeTenant } from '../../../test/support/tenant.ts';
import { Refusal } from '../../core/refusal.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { listCalendarSuggestions } from '../settings.ts';
import { acceptCalendarSuggestion } from './accept-calendar-suggestion.ts';
import { addCalendarDay } from './add-calendar-day.ts';
import { removeCalendarDay } from './remove-calendar-day.ts';
import { updateCalendar } from './update-calendar.ts';

/** Every date is typed by hand. The pinned instant is Sunday 2026-11-08. */
const t = useTestDeps();
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const adminOf = (tenant: Tenant) =>
  testActor(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']);
const depsAt = (at: string) => ({ ...t.deps, now: fixedNow(new Date(at)) });

/** A tenant of its own with no built-in entry, as every new one is, so all five are suggestions. */
const emptyTenant = () => makeTenant(t.deps);

const suggested = async (tenant: Tenant, deps = t.deps) =>
  (await listCalendarSuggestions(deps, adminOf(tenant))).items.map((item) => [
    item.builtIn,
    item.startDate,
  ]);

const pick = (tenant: Tenant, builtIn: Parameters<typeof builtInDay>[2], deps = t.deps) =>
  acceptCalendarSuggestion(deps, adminOf(tenant), { builtIn });

const storedRows = (tenant: Tenant) =>
  t.deps.db
    .selectFrom('calendar_days')
    .select([
      'id',
      'built_in',
      'kind',
      'name_ar',
      'name_en',
      'start_date',
      'length_days',
      'repeats',
      'hours_start',
      'hours_end',
    ])
    .where('tenant_id', '=', tenant.tenantId)
    .orderBy('id')
    .execute();

const addedEvents = (tenant: Tenant) =>
  t.deps.db
    .selectFrom('audit_events')
    .select(['actor_id', 'target_type', 'target_id', 'data'])
    .where('tenant_id', '=', tenant.tenantId)
    .where('action', '=', 'calendar_day.added')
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

describe('listCalendarSuggestions', () => {
  it('lists all five by next expected date when the calendar has none', async () => {
    const own = await emptyTenant();

    expect(await suggested(own)).toEqual([
      ['ramadan', '2027-02-08'],
      ['founding_day', '2027-02-22'],
      ['eid_al_fitr', '2027-03-09'],
      ['eid_al_adha', '2027-05-16'],
      ['national_day', '2027-09-23'],
    ]);
  });

  it('is empty with all five, and holds only the one removed', async () => {
    const own = await makeTenant(t.deps);
    await pickBuiltIns(t.deps, own);
    expect(await suggested(own)).toEqual([]);

    const row = (await storedRows(own)).find((day) => day.built_in === 'eid_al_adha');
    const dayId = row?.id ?? '';
    await removeCalendarDay(t.deps, adminOf(own), { dayId });

    expect(await suggested(own)).toEqual([['eid_al_adha', '2027-05-16']]);
  });
});

describe('acceptCalendarSuggestion', () => {
  it('stores the entry with its mark and names, writes one event without them, and drops it from the list', async () => {
    const own = await emptyTenant();

    const id = await pick(own, 'eid_al_adha');

    expect(await storedRows(own)).toEqual([
      {
        id,
        built_in: 'eid_al_adha',
        kind: 'holiday',
        name_ar: 'عيد الأضحى',
        name_en: 'Eid al-Adha',
        start_date: '2027-05-16',
        length_days: 4,
        repeats: 'yearly',
        hours_start: null,
        hours_end: null,
      },
    ]);
    const events = await addedEvents(own);
    expect(events).toEqual([
      {
        actor_id: own.tenantAdmin.id,
        target_type: 'calendar_day',
        target_id: id,
        data: {
          kind: 'holiday',
          builtIn: 'eid_al_adha',
          repeats: 'yearly',
          startDate: '2027-05-16',
          lengthDays: 4,
          startTime: null,
          endTime: null,
        },
      },
    ]);
    const data = JSON.stringify(events[0]?.data);
    expect(data).not.toContain('عيد الأضحى');
    expect(data).not.toContain('Eid al-Adha');
    expect((await suggested(own)).map(([builtIn]) => builtIn)).toEqual([
      'ramadan',
      'founding_day',
      'eid_al_fitr',
      'national_day',
    ]);
  });

  it('stores the hours of Ramadan, and the event has them', async () => {
    const own = await emptyTenant();

    await pick(own, 'ramadan');

    expect(await storedRows(own)).toMatchObject([
      { kind: 'seasonal_hours', hours_start: '10:00', hours_end: '16:00', length_days: 30 },
    ]);
    expect(await addedEvents(own)).toMatchObject([
      { data: { builtIn: 'ramadan', startTime: '10:00', endTime: '16:00' } },
    ]);
  });

  it('offers a removed entry again, and picking it again gives a new ID', async () => {
    const own = await emptyTenant();
    const first = await pick(own, 'eid_al_adha');
    await removeCalendarDay(t.deps, adminOf(own), { dayId: first });
    expect((await suggested(own)).map(([builtIn]) => builtIn)).toContain('eid_al_adha');

    const second = await pick(own, 'eid_al_adha');

    expect(second).not.toBe(first);
    expect(await storedRows(own)).toMatchObject([{ id: second, built_in: 'eid_al_adha' }]);
  });

  it('stores a Ramadan already running from its first day', async () => {
    const own = await emptyTenant();

    await pick(own, 'ramadan', depsAt('2027-02-20T07:00:00Z'));

    expect(await storedRows(own)).toMatchObject([{ start_date: '2027-02-08' }]);
  });

  // 22:00 UTC on 12 March is 13 March in Riyadh, past the Eid of 1448, and still the 12th in London.
  it.each([
    ['Asia/Riyadh', '2028-02-26'],
    ['Europe/London', '2027-03-09'],
  ])('takes today in the tenant zone: in %s Eid al-Fitr starts %s', async (timeZone, start) => {
    const own = await emptyTenant();
    await t.deps.db
      .updateTable('working_calendars')
      .set({ time_zone: timeZone })
      .where('tenant_id', '=', own.tenantId)
      .execute();
    const deps = depsAt('2027-03-12T22:00:00Z');

    expect(await suggested(own, deps)).toContainEqual(['eid_al_fitr', start]);
    await pick(own, 'eid_al_fitr', deps);

    expect(await storedRows(own)).toMatchObject([{ start_date: start }]);
  });

  it('is not hidden by a company entry with the same name and date', async () => {
    const own = await emptyTenant();
    await addCalendarDay(t.deps, adminOf(own), {
      kind: 'holiday',
      nameAr: 'عيد الأضحى',
      nameEn: 'Eid al-Adha',
      startDate: '2027-05-16',
      lengthDays: 4,
      repeats: 'yearly',
      hours: null,
    });

    expect(await suggested(own)).toContainEqual(['eid_al_adha', '2027-05-16']);
    const id = await pick(own, 'eid_al_adha');

    expect((await storedRows(own)).map((row) => row.built_in).sort()).toEqual([
      'eid_al_adha',
      null,
    ]);
    expect(await storedRows(own)).toContainEqual(expect.objectContaining({ id }));
  });

  // Guard: the check of the mark in accept-calendar-suggestion.ts.
  it('answers not_found to a second pick, with still one row and one event', async () => {
    const own = await emptyTenant();
    await pick(own, 'eid_al_fitr');

    const refusal = await refusalOf(pick(own, 'eid_al_fitr'));

    expect(refusal).toMatchObject({ kind: 'not_found', code: 'not_found' });
    expect(await storedRows(own)).toHaveLength(1);
    expect(await addedEvents(own)).toHaveLength(1);
  });

  // Guards: canManageOrg in listCalendarSuggestions and in accept-calendar-suggestion.ts.
  it.each(['gc', 'handler'] as const)(
    'refuses the %s with 403, held and free entry alike, writing nothing',
    async (role) => {
      const own = await emptyTenant();
      await pick(own, 'eid_al_fitr');
      const person = role === 'gc' ? own.gc : own.handlerOne;
      const actor = testActor(own.tenantId, person.id, [role]);
      const before = await storedRows(own);

      for (const work of [
        () => listCalendarSuggestions(t.deps, actor),
        () => acceptCalendarSuggestion(t.deps, actor, { builtIn: 'eid_al_fitr' }),
        () => acceptCalendarSuggestion(t.deps, actor, { builtIn: 'national_day' }),
      ]) {
        const refusal = await refusalOf(work());
        expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
      }

      expect(await storedRows(own)).toEqual(before);
      expect(await addedEvents(own)).toHaveLength(1);
    },
  );

  it.each(['it_admin', 'tenant_admin'] as const)('allows the %s to list and pick', async (role) => {
    const own = await emptyTenant();
    const person = role === 'it_admin' ? own.itAdmin : own.tenantAdmin;
    const actor = testActor(own.tenantId, person.id, [role]);

    expect((await listCalendarSuggestions(t.deps, actor)).items).toHaveLength(5);
    await acceptCalendarSuggestion(t.deps, actor, { builtIn: 'national_day' });

    expect(await storedRows(own)).toMatchObject([{ built_in: 'national_day' }]);
  });

  // Guard: the findWorkingCalendarForUpdate call in accept-calendar-suggestion.ts (a lock the other
  // calendar commands also take in their own files; this test removes only this command's call).
  it('ends with one row, one pick, and one not_found when two picks of one entry run at once', async () => {
    const own = await emptyTenant();
    const held = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('working_calendars')
        .select('tenant_id')
        .where('tenant_id', '=', own.tenantId)
        .forUpdate()
        .execute(),
    );
    const settled = Promise.allSettled([pick(own, 'eid_al_fitr'), pick(own, 'eid_al_fitr')]);
    try {
      // Without the lock nobody waits on the held row, and the wait fails.
      await waitForLockWaiters(t.deps.db, 2);
    } finally {
      held.release();
    }
    await held.done;
    const results = await settled;

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      kind: 'not_found',
      code: 'not_found',
    });
    expect(await storedRows(own)).toHaveLength(1);
    expect(await addedEvents(own)).toHaveLength(1);
  });
});

// Guard: the leavesNoWork call in accept-calendar-suggestion.ts.
describe('acceptCalendarSuggestion, when the entry would leave no work', () => {
  it('refuses Founding Day with 409 and keeps it a suggestion, while National Day is picked', async () => {
    const own = await emptyTenant();
    await updateCalendar(t.deps, adminOf(own), {
      timezone: 'Asia/Riyadh',
      workDays: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'],
      workingHours: { start: '08:00', end: '17:00' },
    });
    // 364 days from 2027-02-23 leave 22 February 2027 free, which is Founding Day.
    await addCalendarDay(t.deps, adminOf(own), {
      kind: 'holiday',
      nameAr: 'إجازة طويلة',
      nameEn: 'Long holiday',
      startDate: '2027-02-23',
      lengthDays: 364,
      repeats: 'yearly',
      hours: null,
    });
    const before = { rows: await storedRows(own), events: await addedEvents(own) };

    const refusal = await refusalOf(pick(own, 'founding_day'));

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
    expect({ rows: await storedRows(own), events: await addedEvents(own) }).toEqual(before);
    expect((await suggested(own)).map(([builtIn]) => builtIn)).toContain('founding_day');
    const gc = testActor(own.tenantId, own.gc.id, ['gc']);
    expect(
      await refusalOf(acceptCalendarSuggestion(t.deps, gc, { builtIn: 'founding_day' })),
    ).toMatchObject({ kind: 'forbidden', code: 'forbidden' });

    // 23 September is inside the holiday, so it takes nothing more away.
    await pick(own, 'national_day');
    expect(await storedRows(own)).toHaveLength(2);
  });
});
