import type { CalendarDay } from '../../src/core/calendar/calendar-day.ts';
import type { WorkingCalendar } from '../../src/core/calendar/working-calendar.ts';
import type { ClosedPause } from '../../src/core/clock-engine/deadline.ts';
import type { Calendar, DeadlineCase } from '../../src/core/clock-engine/nfr7-cases.ts';

/** The FR-1.2 calendar with the answer key's holidays, Ramadan ranges, and entries (its rules). */
export function fromAnswerKey(calendar: Calendar): WorkingCalendar {
  const once = (startDate: string, endDate: string) => ({
    startDate,
    lengthDays: (Date.parse(endDate) - Date.parse(startDate)) / 86_400_000 + 1,
    repeats: 'once' as const,
    changedYears: [],
  });
  return {
    timeZone: 'Asia/Riyadh',
    workDays: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'],
    workingHours: { start: '08:00', end: '17:00' },
    days: [
      ...calendar.holidays.map(
        (date): CalendarDay => ({ kind: 'holiday', builtIn: null, ...once(date, date) }),
      ),
      ...calendar.ramadan.map(
        (r): CalendarDay => ({
          kind: 'seasonal_hours',
          builtIn: 'ramadan',
          ...once(r.from, r.to),
          hours: { start: '10:00', end: '16:00' },
        }),
      ),
      ...(calendar.entries ?? []),
    ],
  };
}

/** A case's pauses as engine input. */
export function pausesOf(c: DeadlineCase): ClosedPause[] {
  return c.pauses.map((p) => ({ from: new Date(p.from), to: new Date(p.to) }));
}

/** The plain FR-1.2 calendar, with no holidays and no Ramadan. */
export const fr12 = fromAnswerKey({ holidays: [], ramadan: [] });
