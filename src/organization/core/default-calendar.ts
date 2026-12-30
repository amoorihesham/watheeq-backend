import {
  type BuiltInDay,
  type CalendarDay,
  lengthInDays,
} from '../../core/calendar/calendar-day.ts';
import { gregorianDateOf, hijriDateOf } from '../../core/calendar/hijri-date.ts';
import type { WorkingCalendar } from '../../core/calendar/working-calendar.ts';

/**
 * The working calendar every tenant starts with (FR-1.2), editable later by the IT-Admin.
 * Pure: the Hijri dates come from the Umm al-Qura calendar, which reads no I/O and no clock;
 * the caller passes the instant that decides which Hijri years are covered.
 */

/** Every default entry is built in; its mark is the code the frontend translates. */
type DefaultDay = CalendarDay & { builtIn: BuiltInDay };

export type DefaultCalendar = Omit<WorkingCalendar, 'days'> & {
  days: readonly DefaultDay[];
};

const TIME_ZONE = 'Asia/Riyadh';
const RAMADAN_HOURS = { start: '10:00', end: '16:00' };

/** Gregorian holidays on the same date every year, as `MM-DD`. */
const FIXED_HOLIDAYS = [
  { builtIn: 'founding_day', monthDay: '02-22' },
  { builtIn: 'national_day', monthDay: '09-23' },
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

  const hijriRanges = [thisYear, thisYear + 1].flatMap((year): DefaultDay[] => [
    {
      kind: 'seasonal_hours',
      builtIn: 'ramadan',
      ...rangeOf(year, 9, 1, 30),
      hours: RAMADAN_HOURS,
    },
    { kind: 'holiday', builtIn: 'eid_al_fitr', ...rangeOf(year, 10, 1, 4) },
    { kind: 'holiday', builtIn: 'eid_al_adha', ...rangeOf(year, 12, 10, 13) },
  ]);

  const fixed: DefaultDay[] = [];
  for (let year = Number(first.slice(0, 4)); year <= Number(last.slice(0, 4)); year++) {
    for (const { builtIn, monthDay } of FIXED_HOLIDAYS) {
      const date = `${year}-${monthDay}`;
      if (first <= date && date <= last) {
        fixed.push({ kind: 'holiday', builtIn, ...oneTime(date, date) });
      }
    }
  }

  return {
    timeZone: TIME_ZONE,
    workDays: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'],
    workingHours: { start: '08:00', end: '17:00' },
    days: [...hijriRanges, ...fixed].sort(
      (a, b) => a.startDate.localeCompare(b.startDate) || a.builtIn.localeCompare(b.builtIn),
    ),
  };
}

/** Hijri days `fromDay` to `toDay` of a month, one time; months end at 29 or 30. */
function rangeOf(year: number, month: number, fromDay: number, toDay: number) {
  return oneTime(
    gregorianDateOf({ year, month, day: fromDay }),
    gregorianDateOf({ year, month, day: toDay }),
  );
}

function oneTime(startDate: string, endDate: string) {
  return {
    startDate,
    lengthDays: lengthInDays(startDate, endDate),
    repeats: 'once' as const,
    changedYears: [],
  };
}
