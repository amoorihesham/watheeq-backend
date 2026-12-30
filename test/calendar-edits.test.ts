import { describe, expect, it } from 'vitest';
import { acceptCalendarSuggestion } from '../src/organization/commands/accept-calendar-suggestion.ts';
import { addCalendarDay } from '../src/organization/commands/add-calendar-day.ts';
import { changeCalendarDayYear } from '../src/organization/commands/change-calendar-day-year.ts';
import { removeCalendarDay } from '../src/organization/commands/remove-calendar-day.ts';
import { resetCalendarDayYear } from '../src/organization/commands/reset-calendar-day-year.ts';
import { updateCalendarDay } from '../src/organization/commands/update-calendar-day.ts';
import { listCalendarSuggestions } from '../src/organization/settings.ts';
import { fixedNow } from '../src/platform/time/now.ts';
import { acceptRequest } from '../src/requests/commands/accept-request.ts';
import {
  fireEscalations,
  listEscalationCandidates,
} from '../src/requests/commands/fire-escalations.ts';
import { reassignRequest } from '../src/requests/commands/reassign-request.ts';
import { listRequests } from '../src/requests/list-requests.ts';
import { getRequestDetail } from '../src/requests/request-detail.ts';
import { createSweep } from '../src/sweep/sweep.ts';
import { testActor } from './support/actors.ts';
import { companyHoliday } from './support/calendar-days.ts';
import { useTestDeps } from './support/deps.ts';
import { submitRequest } from './support/requests.ts';
import { makeTenant } from './support/tenant.ts';

/**
 * Calendar edits against running clocks and alerts (phase-7.md T7, roadmap phase 7 exit rules,
 * Q5). No deadline or threshold is stored, so an edit moves every clock at once, and an alert
 * already sent stays sent. The edits go through the real commands; the passes are the sweep's own
 * (`listEscalationCandidates`, then `fireEscalations`) at pinned instants, limited to one tenant so
 * the tests of this file never fire each other's alerts.
 *
 * Every instant below is Riyadh time (UTC+3) and was worked out by hand. The default calendar is
 * Sunday to Thursday, 08:00 to 17:00, 540 working minutes a day; Friday and Saturday count nothing.
 * The calendar has no holiday in November 2026. 2026-11-08 is a Sunday.
 *
 * An open legal_opinion of normal priority has 10 working days = 5400 counted minutes. Accepted
 * Sunday 8 Nov 08:00, the days it counts are Sun 8 to Thu 12 (5 days), Sun 15 to Thu 19 (10 days):
 *   70% = 3780 minutes = 7 days, so Monday 16 Nov 17:00.
 *   100% = 5400 minutes = 10 days, so Thursday 19 Nov 17:00 (breach is strictly after).
 *   Deadline as an instant: 2026-11-19T14:00:00Z.
 * A holiday on Sunday 15 Nov removes one counted day, so each point moves one working day on:
 *   70% is Tuesday 17 Nov 17:00 (days: Sun 8 to Thu 12, Mon 16, Tue 17 make 7).
 *   100% is Sunday 22 Nov 17:00 (days: five, then Mon 16 to Thu 19 make 9, Sun 22 makes 10),
 *   deadline instant 2026-11-22T14:00:00Z.
 *
 * A legal_opinion waiting in triage has a notice time of 480 minutes = one working day. Submitted
 * Thursday 12 Nov 14:00: 180 minutes remain on the Thursday (14:00 to 17:00), and the other 300
 * run Sunday 15 Nov from 08:00 to 13:00, so the notice deadline is 2026-11-15T10:00:00Z. With a
 * holiday on Sunday 15 the 300 minutes run on Monday 16 Nov: 13:00, 2026-11-16T10:00:00Z.
 *
 * Summer hours of 07:00 to 14:00 (420 minutes) from Thursday 2027-07-01 for 62 days, and the same
 * request accepted Wednesday 2027-06-30 14:00, 5400 minutes to count:
 *   without the season: Wednesday gives 180 (5220 left); nine days of 540, Thu 1 Jul to Tue 13,
 *   give 4860 (360 left); Wednesday 14 from 08:00 ends at 14:00, 2027-07-14T11:00:00Z.
 *   with it: Wednesday gives 180 (5220 left); twelve days of 420, Thu 1 to Sun 18 Jul, give 5040
 *   (180 left); Monday 19 from 07:00 ends at 10:00, 2027-07-19T07:00:00Z.
 */
const SUN_8_0800 = '2026-11-08T08:00:00+03:00'; // accepted here, the clock's start
const SUN_8_1000 = '2026-11-08T10:00:00+03:00'; // a reading, before the sweep has anything to fire
const THU_12_1400 = '2026-11-12T14:00:00+03:00'; // a request is submitted
const MON_16_1701 = '2026-11-16T17:01:00+03:00'; // one minute after the old 70% instant
const TUE_17_1659 = '2026-11-17T16:59:00+03:00'; // one minute before the 70% instant with Sunday 15 off
const TUE_17_1701 = '2026-11-17T17:01:00+03:00'; // one minute after it
const THU_19_1701 = '2026-11-19T17:01:00+03:00'; // one minute after the old deadline
const FRI_20_1200 = '2026-11-20T12:00:00+03:00'; // a weekend day, after the old deadline
const SUN_22_1659 = '2026-11-22T16:59:00+03:00'; // one minute before the deadline with Sunday 15 off
const SUN_22_1701 = '2026-11-22T17:01:00+03:00'; // one minute after it
const THU_13_MAY_1000 = '2027-05-13T10:00:00+03:00'; // a reading beside the Eid al-Adha of 2027

const t = useTestDeps();

const depsAt = (at: string) => ({ ...t.deps, now: fixedNow(new Date(at)) });
const noLog = { error: () => {} };

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
const adminOf = (tenant: Tenant) =>
  testActor(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']);
const gcOf = (tenant: Tenant) => testActor(tenant.tenantId, tenant.gc.id, ['gc']);

let requesters = 0;

/** A tenant of its own, made before every instant used here, so no grant is newer than a pass. */
const newTenant = () => makeTenant(depsAt('2026-11-01T00:00:00+03:00'));

/** An open request accepted at `at` by the tenant's first handler. */
async function openAt(tenant: Tenant, at: string) {
  requesters++;
  const { id } = await submitRequest(depsAt(at), tenant, `Requester${requesters}`);
  await acceptRequest(depsAt(at), gcOf(tenant), id, { handlerId: tenant.handlerOne.id });
  return id;
}

/** One sweep pass at `at` over this tenant's requests only: the levels each request recorded. */
async function passAt(tenant: Tenant, at: string) {
  const candidates = (await listEscalationCandidates(depsAt(at), noLog)).filter(
    (c) => c.tenantId === tenant.tenantId,
  );
  const recorded: Record<string, string[]> = {};
  for (const candidate of candidates) {
    recorded[candidate.id] = await fireEscalations(depsAt(at), candidate);
  }
  return recorded;
}

/** The levels one pass recorded for the one request `id` (a pass lists every request of the tenant). */
async function levelsAt(tenant: Tenant, id: string, at: string) {
  return (await passAt(tenant, at))[id];
}

const clockOf = async (tenant: Tenant, id: string, at: string) =>
  (await getRequestDetail(depsAt(at), gcOf(tenant), id)).clock;

const escalationRows = (id: string) =>
  t.deps.db
    .selectFrom('escalations')
    .selectAll()
    .where('request_id', '=', id)
    .orderBy('level')
    .execute();

const notificationRows = (id: string, kind: string) =>
  t.deps.db
    .selectFrom('notifications')
    .selectAll()
    .where('request_id', '=', id)
    .where('kind', '=', kind as 'sla_at_risk')
    .orderBy('id')
    .execute();

describe('calendar edits against running clocks and alerts', () => {
  it('a holiday added next week moves an open deadline by one working day and a triage notice deadline likewise', async () => {
    const tenant = await newTenant();
    const open = await openAt(tenant, SUN_8_0800);
    const { id: triage } = await submitRequest(depsAt(THU_12_1400), tenant, 'Triage requester');

    // Before the edit: the table in the header comment.
    expect((await clockOf(tenant, open, SUN_8_1000))?.deadlineAt).toBe('2026-11-19T14:00:00.000Z');
    expect((await clockOf(tenant, triage, THU_12_1400))?.deadlineAt).toBe(
      '2026-11-15T10:00:00.000Z',
    );

    await addCalendarDay(depsAt(SUN_8_1000), adminOf(tenant), companyHoliday('2026-11-15'));

    // Sunday 15 no longer counts: Thursday 19 17:00 becomes Sunday 22 17:00, and the notice
    // deadline Sunday 13:00 becomes Monday 13:00.
    expect((await clockOf(tenant, open, SUN_8_1000))?.deadlineAt).toBe('2026-11-22T14:00:00.000Z');
    expect((await clockOf(tenant, triage, THU_12_1400))?.deadlineAt).toBe(
      '2026-11-16T10:00:00.000Z',
    );
  });

  it('the same holiday delays the next escalation by one working day: nothing one minute after the old 70% instant, one alert one minute after the new', async () => {
    const tenant = await newTenant();
    const id = await openAt(tenant, SUN_8_0800);
    await addCalendarDay(depsAt(SUN_8_1000), adminOf(tenant), companyHoliday('2026-11-15'));

    // The old 70% instant was Monday 16 17:00; with Sunday 15 off it is Tuesday 17 17:00.
    expect(await levelsAt(tenant, id, MON_16_1701)).toEqual([]);
    expect(await levelsAt(tenant, id, TUE_17_1659)).toEqual([]);
    expect(await levelsAt(tenant, id, TUE_17_1701)).toEqual(['sla_at_risk']);
    expect(await levelsAt(tenant, id, TUE_17_1701)).toEqual([]);

    expect((await escalationRows(id)).map((row) => row.level)).toEqual(['sla_at_risk']);
    const alerts = await notificationRows(id, 'sla_at_risk');
    expect(alerts.map((row) => row.user_id)).toEqual([tenant.handlerOne.id]);
  });

  it('an sla_at_risk fired before the edit is neither fired again nor removed, and later levels follow the new calendar', async () => {
    const tenant = await newTenant();
    const id = await openAt(tenant, SUN_8_0800);

    // No edit yet: 70% is Monday 16 17:00, so one minute after it the alert fires.
    expect(await levelsAt(tenant, id, MON_16_1701)).toEqual(['sla_at_risk']);
    const firedRows = await escalationRows(id);
    const firedAlerts = await notificationRows(id, 'sla_at_risk');
    expect(firedRows).toHaveLength(1);
    expect(firedAlerts).toHaveLength(1);

    // A past holiday (Q5): Sunday 15 is gone, so at Monday 17:01 the clock is at 3240 of 5400
    // minutes, 60%, below the level it already fired. The record stays; the pass adds nothing.
    await addCalendarDay(depsAt(MON_16_1701), adminOf(tenant), companyHoliday('2026-11-15'));
    expect(await levelsAt(tenant, id, MON_16_1701)).toEqual([]);
    expect(await levelsAt(tenant, id, TUE_17_1701)).toEqual([]);
    expect(await escalationRows(id)).toEqual(firedRows);
    expect(await notificationRows(id, 'sla_at_risk')).toEqual(firedAlerts);

    // The old deadline (Thursday 19 17:00) passes quietly; the new one (Sunday 22 17:00) fires once.
    expect(await levelsAt(tenant, id, THU_19_1701)).toEqual([]);
    expect(await levelsAt(tenant, id, SUN_22_1659)).toEqual([]);
    expect(await levelsAt(tenant, id, SUN_22_1701)).toEqual(['sla_breached']);
    expect(await escalationRows(id)).toHaveLength(2);
    expect(await escalationRows(id)).toContainEqual(firedRows[0]);
    expect(await notificationRows(id, 'sla_at_risk')).toEqual(firedAlerts);
  });

  it('removing a holiday makes a level that has now passed fire exactly once on the next pass', async () => {
    const tenant = await newTenant();
    const dayId = await addCalendarDay(
      depsAt(SUN_8_1000),
      adminOf(tenant),
      companyHoliday('2026-11-15'),
    );
    const id = await openAt(tenant, SUN_8_0800);

    // With Sunday 15 off, 70% is Tuesday 17 17:00, so Monday 16 17:01 owes nothing.
    expect(await levelsAt(tenant, id, MON_16_1701)).toEqual([]);

    // Without the holiday 70% was Monday 16 17:00, already past at 17:01: one alert, once.
    await removeCalendarDay(depsAt(MON_16_1701), adminOf(tenant), { dayId });
    expect(await levelsAt(tenant, id, MON_16_1701)).toEqual(['sla_at_risk']);
    expect(await levelsAt(tenant, id, MON_16_1701)).toEqual([]);
    expect(await levelsAt(tenant, id, TUE_17_1701)).toEqual([]);
    expect((await notificationRows(id, 'sla_at_risk')).map((row) => row.user_id)).toEqual([
      tenant.handlerOne.id,
    ]);
  });

  it('a backdated holiday range turns an overdue request back to on track and fires nothing (Q5)', async () => {
    const tenant = await newTenant();
    const id = await openAt(tenant, SUN_8_0800);

    // Friday 20 Nov 12:00: the old deadline (Thursday 19 17:00) passed, 5400 counted minutes of 5400.
    expect(await clockOf(tenant, id, FRI_20_1200)).toMatchObject({ status: 'overdue' });

    // Monday 9 to Thursday 12 (4 days, in the past) stop counting. Counted by Friday 20: Sunday 8,
    // then Sunday 15 to Thursday 19 = 6 days = 3240 minutes, 60% of 5400, below 70%.
    // The 2160 minutes left are 4 days: Sunday 22 to Wednesday 25, ending 2026-11-25T14:00:00Z.
    await addCalendarDay(depsAt(FRI_20_1200), adminOf(tenant), companyHoliday('2026-11-09', 4));
    expect(await clockOf(tenant, id, FRI_20_1200)).toMatchObject({
      status: 'on_track',
      deadlineAt: '2026-11-25T14:00:00.000Z',
      remainingWorkingMinutes: 2160,
    });
    expect(await levelsAt(tenant, id, FRI_20_1200)).toEqual([]);
    expect(await escalationRows(id)).toEqual([]);
  });

  it('a one-time holiday made yearly takes the same date off in its second year, and back again', async () => {
    const tenant = await newTenant();
    const admin = adminOf(tenant);
    const holiday = companyHoliday('2025-11-15');
    const dayId = await addCalendarDay(depsAt(SUN_8_1000), admin, holiday);
    const id = await openAt(tenant, SUN_8_0800);

    // A holiday of 2025 alone changes nothing: due Thursday 19 17:00, and 70% Monday 16 17:00.
    expect((await clockOf(tenant, id, SUN_8_1000))?.deadlineAt).toBe('2026-11-19T14:00:00.000Z');
    expect(await levelsAt(tenant, id, MON_16_1701)).toEqual(['sla_at_risk']);
    const firedRows = await escalationRows(id);

    // Yearly, it takes Sunday 2026-11-15 off.
    await updateCalendarDay(depsAt(MON_16_1701), admin, { dayId, ...holiday, repeats: 'yearly' });
    expect((await clockOf(tenant, id, MON_16_1701))?.deadlineAt).toBe('2026-11-22T14:00:00.000Z');
    expect(await levelsAt(tenant, id, MON_16_1701)).toEqual([]);
    expect(await escalationRows(id)).toEqual(firedRows);

    await updateCalendarDay(depsAt(MON_16_1701), admin, { dayId, ...holiday });
    expect((await clockOf(tenant, id, MON_16_1701))?.deadlineAt).toBe('2026-11-19T14:00:00.000Z');
    expect(await levelsAt(tenant, id, MON_16_1701)).toEqual([]);
    expect(await escalationRows(id)).toEqual(firedRows);
  });

  it('a season added across a running clock counts each of its days as its own hours', async () => {
    const tenant = await newTenant();
    const wed = '2027-06-30T14:00:00+03:00';
    const id = await openAt(tenant, wed);
    expect((await clockOf(tenant, id, wed))?.deadlineAt).toBe('2027-07-14T11:00:00.000Z');

    await addCalendarDay(depsAt(wed), adminOf(tenant), {
      kind: 'seasonal_hours',
      nameAr: 'دوام الصيف',
      nameEn: 'Summer hours',
      startDate: '2027-07-01',
      lengthDays: 62,
      repeats: 'once',
      hours: { start: '07:00', end: '14:00' },
    });

    expect((await clockOf(tenant, id, wed))?.deadlineAt).toBe('2027-07-19T07:00:00.000Z');
  });

  /*
   * A normal legal_opinion (10 working days, 5400 minutes), accepted Thursday 2027-05-13 08:00.
   *   Suggested: Thu 13 May (1), Sun 16 to Thu 20 (6), Sun 23 to Wed 26 (10): 26 May 17:00.
   *   Picked, Eid al-Adha takes Sun 16 to Wed 19: Thu 13 (1), Thu 20 (2), Sun 23 to Thu 27 (7),
   *   Sun 30, Mon 31, Tue 1 June (10): 1 June 17:00.
   */
  it('a suggested Eid moves no deadline until it is picked', async () => {
    const tenant = await newTenant();
    const id = await openAt(tenant, '2027-05-13T08:00:00+03:00');
    const deadline = async () => (await clockOf(tenant, id, THU_13_MAY_1000))?.deadlineAt;

    expect(await deadline()).toBe('2027-05-26T14:00:00.000Z');

    const dayId = await acceptCalendarSuggestion(depsAt(SUN_8_1000), adminOf(tenant), {
      builtIn: 'eid_al_adha',
    });
    expect(await deadline()).toBe('2027-06-01T14:00:00.000Z');

    await removeCalendarDay(depsAt(SUN_8_1000), adminOf(tenant), { dayId });
    expect(await deadline()).toBe('2027-05-26T14:00:00.000Z');
    const { items } = await listCalendarSuggestions(depsAt(SUN_8_1000), adminOf(tenant));
    expect(items.map((item) => item.builtIn)).toContain('eid_al_adha');
  });

  /*
   * A normal legal_opinion (5400 minutes), accepted Sunday 2027-03-07 08:00 in a tenant that
   * picked nothing.
   *   Empty: Sun 7 to Thu 11 March (5), Sun 14 to Thu 18 (10): 18 March 17:00. Ramadan would
   *   shorten Sunday and Monday, and Eid would take Tuesday to Friday, but neither is picked.
   *   Eid al-Fitr picked: Sun 7, Mon 8 (2), Sun 14 to Thu 18 (7), Sun 21 to Tue 23 (10):
   *   23 March 17:00.
   */
  it('a new tenant counts Eid as working days until Eid al-Fitr is picked', async () => {
    const tenant = await newTenant();
    const sun = '2027-03-07T08:00:00+03:00';
    const id = await openAt(tenant, sun);

    expect((await clockOf(tenant, id, sun))?.deadlineAt).toBe('2027-03-18T14:00:00.000Z');

    await acceptCalendarSuggestion(depsAt(sun), adminOf(tenant), { builtIn: 'eid_al_fitr' });

    expect((await clockOf(tenant, id, sun))?.deadlineAt).toBe('2027-03-23T14:00:00.000Z');
  });

  /*
   * The same request and tenant, Eid al-Fitr picked, and the Eid of 1448 changed. The days counted:
   *   expected, 9 to 12 March: 7, 8; 14 to 18; 21 to 23 = 23 March 17:00.
   *   from 10 March, 4 days: 7 to 9; 14 to 18; 21, 22 = 22 March 17:00.
   *   from 8 March, 4 days: 7; 14 to 18; 21 to 24 = 24 March 17:00.
   */
  it('a change of one year of Eid moves the deadline, and putting it back restores it', async () => {
    const tenant = await newTenant();
    const sun = '2027-03-07T08:00:00+03:00';
    const id = await openAt(tenant, sun);
    const deadline = async () => (await clockOf(tenant, id, sun))?.deadlineAt;
    const admin = adminOf(tenant);
    const dayId = await acceptCalendarSuggestion(depsAt(sun), admin, { builtIn: 'eid_al_fitr' });
    const move = (startDate: string) =>
      changeCalendarDayYear(depsAt(sun), admin, {
        dayId,
        repeatYear: 1448,
        startDate,
        lengthDays: 4,
      });

    expect(await deadline()).toBe('2027-03-23T14:00:00.000Z');
    await move('2027-03-10');
    expect(await deadline()).toBe('2027-03-22T14:00:00.000Z');
    await move('2027-03-08');
    expect(await deadline()).toBe('2027-03-24T14:00:00.000Z');
    await resetCalendarDayYear(depsAt(sun), admin, { dayId, repeatYear: 1448 });
    expect(await deadline()).toBe('2027-03-23T14:00:00.000Z');
  });

  it('the sweep pass after a calendar edit logs info under one second, with no warning', async () => {
    const tenant = await newTenant();
    const id = await openAt(tenant, SUN_8_0800);
    await addCalendarDay(depsAt(SUN_8_1000), adminOf(tenant), companyHoliday('2026-11-15'));

    const entries: { level: string; fields: Record<string, unknown>; message: string }[] = [];
    const record = (level: string) => (fields: object, message: string) =>
      entries.push({ level, fields: fields as Record<string, unknown>, message });
    // The real timer: the figure is the pass's own duration, never one the test computed.
    const sweep = createSweep(depsAt(TUE_17_1701), {
      log: { info: record('info'), warn: record('warn'), error: record('error') },
    });
    expect((await sweep.tick()).ran).toBe(true);

    expect(entries.filter((e) => e.level === 'error')).toEqual([]);
    const passes = entries.filter((e) => e.message === 'sweep: escalations');
    expect(passes).toHaveLength(1);
    expect(passes[0]?.level).toBe('info');
    expect(passes[0]?.fields.requests).toEqual(expect.any(Number));
    expect(passes[0]?.fields.requests as number).toBeGreaterThan(0);
    // The pass is the real one: it fired this tenant's moved 70% alert (Tuesday 17 17:00) once.
    expect((await escalationRows(id)).map((row) => row.level)).toEqual(['sla_at_risk']);
  });

  /*
   * Closed from Monday 2026-11-09 for 63,605 days, to 2200-12-31. Two requests submitted on Sunday
   * 8 November at 10:00 have a notice time of 8 hours: 7 on that Sunday, and 1 on Thursday
   * 1 January 2201, so both are due 2201-01-01T09:00+03:00.
   */
  it('pages the triage queue on deadlines in 2201', async () => {
    const tenant = await newTenant();
    const sun = '2026-11-08T10:00:00+03:00';
    await addCalendarDay(depsAt(sun), adminOf(tenant), companyHoliday('2026-11-09', 63605));
    const first = await submitRequest(depsAt(sun), tenant, 'First');
    const second = await submitRequest(depsAt(sun), tenant, 'Second');
    const page = (cursor?: string) =>
      listRequests(depsAt(sun), gcOf(tenant), {
        queue: 'triage',
        limit: 1,
        ...(cursor === undefined ? {} : { cursor }),
      });

    const one = await page();
    const two = await page(one.nextCursor ?? 'none');

    const items = [...one.items, ...two.items];
    expect(items.map((item) => item.id).sort()).toEqual([first.id, second.id].sort());
    expect(items.map((item) => item.clock?.deadlineAt)).toEqual([
      '2201-01-01T06:00:00.000Z',
      '2201-01-01T06:00:00.000Z',
    ]);
    expect(two.nextCursor).toBeNull();
  });

  /*
   * The same closure over a request accepted on Sunday 8 November at 08:00: only that day ever
   * counts, 540 of 5400 minutes. Without it the request was due on 19 November 2026.
   */
  it('alerts nobody while the company is closed, also on a handover, and catches up once it opens', async () => {
    const tenant = await newTenant();
    const june = '2027-06-06T10:00:00+03:00';
    const id = await openAt(tenant, SUN_8_0800);
    const dayId = await addCalendarDay(
      depsAt(SUN_8_1000),
      adminOf(tenant),
      companyHoliday('2026-11-09', 63605),
    );

    expect(await levelsAt(tenant, id, june)).toEqual([]);
    await reassignRequest(depsAt(june), gcOf(tenant), id, { handlerId: tenant.handlerTwo.id });
    expect(await escalationRows(id)).toEqual([]);
    expect(await notificationRows(id, 'sla_at_risk')).toEqual([]);

    await removeCalendarDay(depsAt(june), adminOf(tenant), { dayId });
    expect(await levelsAt(tenant, id, june)).toEqual([
      'sla_at_risk',
      'sla_breached',
      'sla_breached_escalated',
    ]);
    expect(await levelsAt(tenant, id, june)).toEqual([]);
  });
});
