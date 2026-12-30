import { gregorianDateOf, hijriDateOf } from '../../core/calendar/hijri-date.ts';
import type { CalendarDay, WorkingCalendar } from '../../core/calendar/working-calendar.ts';

/**
 * The working calendar every tenant starts with (FR-1.2), editable later by the IT-Admin.
 * Pure: the Hijri dates come from the Umm al-Qura calendar, which reads no I/O and no clock;
 * the caller passes the instant that decides which Hijri years are covered.
 */

/** A calendar day with the code the frontend translates (contract `CalendarDayInput.label`). */
export type LabelledCalendarDay = CalendarDay & { label: string };

export type DefaultCalendar = Omit<WorkingCalendar, 'days'> & {
  days: readonly LabelledCalendarDay[];
};

const TIME_ZONE = 'Asia/Riyadh';
const RAMADAN_HOURS = { start: '10:00', end: '16:00' };

/** Gregorian holidays on the same date every year, as `MM-DD`. */
const FIXED_HOLIDAYS = [
  { label: 'founding_day', monthDay: '02-22' },
  { label: 'national_day', monthDay: '09-23' },
] as const;

/**
 * The FR-1.2 calendar, with Ramadan and both Eids for the Hijri year that holds `today` in Riyadh
 * and the next one, and the fixed holidays that fall between the first and last day of those years.
 * Eid al-Fitr is 1 to 4 Shawwal and Eid al-Adha 10 to 13 Dhu al-Hijjah, as in the T5 answer key.
 */
export function defaultCalendar(today: Date): DefaultCalendar {
  const thisYear = hijriDateOf(today.toLocaleDateString('en-CA', { timeZone: TIME_ZONE })).year;
  const first = gregorianDateOf({ year: thisYear, month: 1, day: 1 });
  // The 30th of a month with 29 days is its 29th, so this is the year's last day either way.
  const last = gregorianDateOf({ year: thisYear + 1, month: 12, day: 30 });

  const hijriRanges = [thisYear, thisYear + 1].flatMap((year): LabelledCalendarDay[] => [
    { kind: 'ramadan', label: 'ramadan', ...rangeOf(year, 9, 1, 30), hours: RAMADAN_HOURS },
    { kind: 'holiday', label: 'eid_al_fitr', ...rangeOf(year, 10, 1, 4) },
    { kind: 'holiday', label: 'eid_al_adha', ...rangeOf(year, 12, 10, 13) },
  ]);

  const fixed: LabelledCalendarDay[] = [];
  for (let year = Number(first.slice(0, 4)); year <= Number(last.slice(0, 4)); year++) {
    for (const { label, monthDay } of FIXED_HOLIDAYS) {
      const date = `${year}-${monthDay}`;
      if (first <= date && date <= last) {
        fixed.push({ kind: 'holiday', label, startDate: date, endDate: date });
      }
    }
  }

  return {
    timeZone: TIME_ZONE,
    workDays: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'],
    workingHours: { start: '08:00', end: '17:00' },
    days: [...hijriRanges, ...fixed].sort(
      (a, b) => a.startDate.localeCompare(b.startDate) || a.label.localeCompare(b.label),
    ),
  };
}

/** First and last Gregorian date of Hijri days `fromDay` to `toDay` of a month; months end at 29 or 30. */
function rangeOf(year: number, month: number, fromDay: number, toDay: number) {
  return {
    startDate: gregorianDateOf({ year, month, day: fromDay }),
    endDate: gregorianDateOf({ year, month, day: toDay }),
  };
}
