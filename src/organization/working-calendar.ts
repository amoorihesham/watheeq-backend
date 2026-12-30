import type { CalendarDay } from '../core/calendar/calendar-day.ts';
import { toWeekdays, type WorkingCalendar } from '../core/calendar/working-calendar.ts';
import type { Db } from '../platform/db/db.ts';
import { type CalendarDayRow, findCalendarDays, findWorkingCalendar } from './queries.ts';

/**
 * The tenant's working calendar as it is now (FR-1.2, FR-1.3). Clocks read it on every request
 * instead of storing deadlines, so a holiday added today moves every running deadline (FR-1.6).
 * Every tenant is provisioned with a calendar, so a missing one is a defect, not a refusal.
 */
export async function getWorkingCalendar(db: Db, tenantId: string): Promise<WorkingCalendar> {
  const [calendar, days] = await Promise.all([
    findWorkingCalendar(db, tenantId),
    findCalendarDays(db, tenantId),
  ]);
  if (!calendar) throw new Error(`Tenant ${tenantId} has no working calendar`);

  return {
    timeZone: calendar.time_zone,
    workDays: toWeekdays(calendar.work_days),
    workingHours: { start: calendar.working_start, end: calendar.working_end },
    days: days.map(toCalendarDay),
  };
}

/** A stored entry as the calendar's pure rules read it. */
export function toCalendarDay(row: CalendarDayRow): CalendarDay {
  const entry = {
    builtIn: row.built_in,
    startDate: row.start_date,
    lengthDays: row.length_days,
    repeats: row.repeats,
    changedYears: row.changed_years,
  };
  if (row.kind === 'holiday') return { ...entry, kind: 'holiday' };
  // The table's check guarantees seasonal rows carry both hours.
  if (row.hours_start === null || row.hours_end === null) {
    throw new Error(`Seasonal hours from ${row.start_date} have no hours`);
  }
  return {
    ...entry,
    kind: 'seasonal_hours',
    hours: { start: row.hours_start, end: row.hours_end },
  };
}
