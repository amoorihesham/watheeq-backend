import { describe, expect, it } from 'vitest';
import { testActor } from '../../test/support/actors.ts';
import { builtInDay, pickBuiltIns } from '../../test/support/calendar-days.ts';
import { useTestDeps } from '../../test/support/deps.ts';
import { makeTenant } from '../../test/support/tenant.ts';
import { listCalendarDays } from './settings.ts';
import { getWorkingCalendar } from './working-calendar.ts';

const t = useTestDeps();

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
    const admin = testActor(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']);
    const eidIn = async (year: number) =>
      (await listCalendarDays(t.deps, admin, { year })).items
        .filter((day) => day.builtIn === 'eid_al_fitr')
        .flatMap((day) => day.occurrences);

    expect(await eidIn(2027)).toEqual([
      { startDate: '2027-03-09', endDate: '2027-03-12', lengthDays: 4 },
    ]);
    expect(await eidIn(2028)).toEqual([
      { startDate: '2028-02-26', endDate: '2028-02-29', lengthDays: 4 },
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
