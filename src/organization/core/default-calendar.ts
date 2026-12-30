import type { BuiltInDay, CalendarDay } from '../../core/calendar/calendar-day.ts';
import { gregorianDateOf, hijriDateOf } from '../../core/calendar/hijri-date.ts';
import type { WorkingCalendar } from '../../core/calendar/working-calendar.ts';
import { BUILT_IN_ENTRIES, type DayOfYear } from './built-in-days.ts';

/**
 * The working calendar every tenant starts with (FR-1.2), editable later by the IT-Admin.
 * Pure: the Hijri dates come from the Umm al-Qura calendar, which reads no I/O and no clock;
 * the caller passes the instant that decides the first year of each entry.
 */

/** Every default entry is built in, and arrives with both names. */
type DefaultDay = CalendarDay & { builtIn: BuiltInDay; nameAr: string; nameEn: string };

export type DefaultCalendar = Omit<WorkingCalendar, 'days'> & {
  days: readonly DefaultDay[];
};

const TIME_ZONE = 'Asia/Riyadh';

/**
 * The FR-1.2 calendar with the five built-in entries, yearly. Ramadan and both Eids start in the
 * Hijri year that holds `today` in Riyadh; Founding Day and National Day start at their first date
 * on or after that year's 1 Muharram.
 */
export function defaultCalendar(today: Date): DefaultCalendar {
  const thisYear = hijriDateOf(today.toLocaleDateString('en-CA', { timeZone: TIME_ZONE })).year;
  const newYear = gregorianDateOf({ year: thisYear, month: 1, day: 1 });
  const firstDate = (day: DayOfYear) => {
    if ('hijri' in day) return gregorianDateOf({ year: thisYear, ...day.hijri });
    const year = Number(newYear.slice(0, 4));
    const date = `${year}-${day.gregorian}`;
    return date >= newYear ? date : `${year + 1}-${day.gregorian}`;
  };

  const days = BUILT_IN_ENTRIES.map(
    ({ day, ...entry }): DefaultDay => ({
      ...entry,
      startDate: firstDate(day),
      repeats: 'yearly',
      changedYears: [],
    }),
  );

  return {
    timeZone: TIME_ZONE,
    workDays: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'],
    workingHours: { start: '08:00', end: '17:00' },
    days: days.sort(
      (a, b) => a.startDate.localeCompare(b.startDate) || a.builtIn.localeCompare(b.builtIn),
    ),
  };
}
