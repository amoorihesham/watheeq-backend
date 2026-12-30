import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { testActor } from '../../test/support/actors.ts';
import { builtInDay, insertChangedYear, pickBuiltIns } from '../../test/support/calendar-days.ts';
import { useTestDeps } from '../../test/support/deps.ts';
import { makeTenant } from '../../test/support/tenant.ts';
import { addWorkingMinutes } from '../core/clock-engine/deadline.ts';
import { listCalendarDays } from './settings.ts';
import { getWorkingCalendar } from './working-calendar.ts';

const t = useTestDeps();

type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const listIn = async (tenant: Tenant, builtIn: string, year: number) => {
  const admin = testActor(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']);
  return (await listCalendarDays(t.deps, admin, { year })).items
    .filter((day) => day.builtIn === builtIn)
    .flatMap((day) => day.occurrences);
};

/** A period as the year list shows it. */
const period = (
  repeatYear: number,
  startDate: string,
  endDate: string,
  lengthDays: number,
  changed = false,
) => ({ repeatYear, startDate, endDate, lengthDays, changed });

describe('getWorkingCalendar', () => {
  it('reads back the five yearly entries a tenant picked', async () => {
    const tenant = await makeTenant(t.deps);
    await pickBuiltIns(t.deps, tenant);
    const yearly = { repeats: 'yearly', changedYears: [] };
    const holiday = (builtIn: string, startDate: string, lengthDays: number) => ({
      kind: 'holiday',
      builtIn,
      startDate,
      lengthDays,
      ...yearly,
    });

    const calendar = await getWorkingCalendar(t.deps.db, tenant.tenantId);

    expect(calendar).toEqual({
      timeZone: 'Asia/Riyadh',
      workDays: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'],
      workingHours: { start: '08:00', end: '17:00' },
      days: [
        {
          kind: 'seasonal_hours',
          builtIn: 'ramadan',
          startDate: '2027-02-08',
          lengthDays: 30,
          ...yearly,
          hours: { start: '10:00', end: '16:00' },
        },
        holiday('founding_day', '2027-02-22', 1),
        holiday('eid_al_fitr', '2027-03-09', 4),
        holiday('eid_al_adha', '2027-05-16', 4),
        holiday('national_day', '2027-09-23', 1),
      ],
    });
  });

  it('lists Eid al-Fitr in 2027 and, without anyone adding a year, in 2028', async () => {
    const tenant = await makeTenant(t.deps);
    await builtInDay(t.deps, tenant, 'eid_al_fitr');
    expect(await listIn(tenant, 'eid_al_fitr', 2027)).toEqual([
      period(1448, '2027-03-09', '2027-03-12', 4),
    ]);
    expect(await listIn(tenant, 'eid_al_fitr', 2028)).toEqual([
      period(1449, '2028-02-26', '2028-02-29', 4),
    ]);
  });

  it('reads only its own tenant', async () => {
    const tenant = await makeTenant(t.deps);
    const other = await makeTenant(t.deps);
    await builtInDay(t.deps, other, 'eid_al_fitr');

    const calendar = await getWorkingCalendar(t.deps.db, tenant.tenantId);

    expect(calendar.days).toEqual([]);
  });
});

describe('a changed year', () => {
  /** A tenant with Eid al-Fitr picked: yearly from 2027-03-09 for 4 days. */
  async function tenantWithEid() {
    const tenant = await makeTenant(t.deps);
    const eid = await builtInDay(t.deps, tenant, 'eid_al_fitr');
    return { tenant, eid };
  }
  const moved = { repeatYear: 1448, startDate: '2027-03-10', lengthDays: 4 };

  const changesOf = async (tenant: Tenant) =>
    (await getWorkingCalendar(t.deps.db, tenant.tenantId)).days.map((day) => day.changedYears);

  /** Ten working days of 540 minutes, in Riyadh. */
  const tenDaysFrom = async (tenant: Tenant, start: string) =>
    addWorkingMinutes(
      new Date(start),
      5400,
      await getWorkingCalendar(t.deps.db, tenant.tenantId),
    ).toISOString();

  it('is read with its entry, in the order of the years', async () => {
    const { tenant, eid } = await tenantWithEid();
    const later = { repeatYear: 1455, startDate: '2033-12-24', lengthDays: 4 };
    await insertChangedYear(t.deps.db, tenant.tenantId, eid, later);
    await insertChangedYear(t.deps.db, tenant.tenantId, eid, moved);

    // Read with index scans off: the key's index would return the years in order by itself.
    const calendar = await t.deps.db.transaction().execute(async (tx) => {
      await sql`SET LOCAL enable_indexscan = off`.execute(tx);
      await sql`SET LOCAL enable_bitmapscan = off`.execute(tx);
      return getWorkingCalendar(tx, tenant.tenantId);
    });
    expect(calendar.days.map((day) => day.changedYears)).toEqual([[moved, later]]);
  });

  it('is read only with the entry it changes', async () => {
    const { tenant, eid } = await tenantWithEid();
    const adha = await builtInDay(t.deps, tenant, 'eid_al_adha');
    const movedAdha = { repeatYear: 1448, startDate: '2027-05-17', lengthDays: 3 };
    await insertChangedYear(t.deps.db, tenant.tenantId, eid, moved);
    await insertChangedYear(t.deps.db, tenant.tenantId, adha, movedAdha);

    expect(await changesOf(tenant)).toEqual([[moved], [movedAdha]]);
  });

  it('of another tenant is not in this calendar', async () => {
    const { tenant } = await tenantWithEid();
    const other = await tenantWithEid();
    await insertChangedYear(t.deps.db, other.tenant.tenantId, other.eid, moved);

    expect(await changesOf(tenant)).toEqual([[]]);
  });

  it('moves a deadline that crosses it, and the year after it stays', async () => {
    const { tenant, eid } = await tenantWithEid();
    // Sunday 2027-03-07 08:00. Eid on Tue 9 to Fri 12: Sun 7, Mon 8 (2), Sun 14 to Thu 18 (7),
    // Sun 21 to Tue 23 (10).
    expect(await tenDaysFrom(tenant, '2027-03-07T05:00:00.000Z')).toBe('2027-03-23T14:00:00.000Z');

    await insertChangedYear(t.deps.db, tenant.tenantId, eid, moved);

    // Eid on Wed 10 to Sat 13: Sun 7 to Tue 9 (3), Sun 14 to Thu 18 (8), Sun 21, Mon 22 (10).
    expect(await tenDaysFrom(tenant, '2027-03-07T05:00:00.000Z')).toBe('2027-03-22T14:00:00.000Z');
    // Thursday 2028-02-24 08:00. Eid 1449 stays on Sat 26 to Tue 29: Thu 24 (1), Wed 1, Thu 2
    // March (3), Sun 5 to Thu 9 (8), Sun 12, Mon 13 (10).
    expect(await tenDaysFrom(tenant, '2028-02-24T05:00:00.000Z')).toBe('2028-03-13T14:00:00.000Z');
  });

  // The dates of 2030 to 2034 here come from Node's Umm al-Qura table and were not checked against
  // a published calendar.
  it('is listed as changed in the years it touches, with dates from Node only', async () => {
    const tenant = await makeTenant(t.deps);
    const ramadan = await builtInDay(t.deps, tenant, 'ramadan');
    await insertChangedYear(t.deps.db, tenant.tenantId, ramadan, {
      repeatYear: 1452,
      startDate: '2030-12-27',
      lengthDays: 29,
    });
    const changed = period(1452, '2030-12-27', '2031-01-24', 29, true);

    expect(await listIn(tenant, 'ramadan', 2030)).toEqual([
      period(1451, '2030-01-05', '2030-02-03', 30),
      changed,
    ]);
    expect(await listIn(tenant, 'ramadan', 2031)).toEqual([
      changed,
      period(1453, '2031-12-16', '2032-01-14', 30),
    ]);
  });

  it('is one of the two Eids of 2033, with dates from Node only', async () => {
    const { tenant, eid } = await tenantWithEid();
    await insertChangedYear(t.deps.db, tenant.tenantId, eid, {
      repeatYear: 1455,
      startDate: '2033-12-24',
      lengthDays: 4,
    });

    expect(await listIn(tenant, 'eid_al_fitr', 2033)).toEqual([
      period(1454, '2033-01-03', '2033-01-06', 4),
      period(1455, '2033-12-24', '2033-12-27', 4, true),
    ]);
  });

  it('moved over New Year is listed in both years, with dates from Node only', async () => {
    const { tenant, eid } = await tenantWithEid();
    await insertChangedYear(t.deps.db, tenant.tenantId, eid, {
      repeatYear: 1454,
      startDate: '2032-12-31',
      lengthDays: 4,
    });
    const changed = period(1454, '2032-12-31', '2033-01-03', 4, true);

    expect(await listIn(tenant, 'eid_al_fitr', 2032)).toEqual([
      period(1453, '2032-01-14', '2032-01-17', 4),
      changed,
    ]);
    expect(await listIn(tenant, 'eid_al_fitr', 2033)).toEqual([
      changed,
      period(1455, '2033-12-23', '2033-12-26', 4),
    ]);
  });
});
