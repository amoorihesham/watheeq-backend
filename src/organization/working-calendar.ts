import { type CalendarDay, isBuiltInDay, lengthInDays } from '../core/calendar/calendar-day.ts';
import { toWeekdays, type WorkingCalendar } from '../core/calendar/working-calendar.ts';
import type { Db } from '../platform/db/db.ts';
import { findCalendarDays, findWorkingCalendar } from './queries.ts';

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
    // The table holds one-time rows: seasonal hours are stored as `ramadan`, and a built-in mark
    // as the label.
    days: days.map((day): CalendarDay => {
      const entry = {
        builtIn: isBuiltInDay(day.label) ? day.label : null,
        startDate: day.start_date,
        lengthDays: lengthInDays(day.start_date, day.end_date),
        repeats: 'once' as const,
        changedYears: [],
      };
      if (day.kind === 'holiday') return { ...entry, kind: 'holiday' };
      // The table's check guarantees Ramadan rows carry both hours.
      if (day.hours_start === null || day.hours_end === null) {
        throw new Error(`Ramadan range ${day.start_date} has no hours`);
      }
      return {
        ...entry,
        kind: 'seasonal_hours',
        hours: { start: day.hours_start, end: day.hours_end },
      };
    }),
  };
}
