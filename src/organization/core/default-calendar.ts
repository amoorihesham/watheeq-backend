import type { BuiltInDay, CalendarDay } from '../../core/calendar/calendar-day.ts';
import { gregorianDateOf, hijriDateOf } from '../../core/calendar/hijri-date.ts';
import type { HoursRange, WorkingCalendar } from '../../core/calendar/working-calendar.ts';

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

/** A day of a year: a Hijri month and day, or a Gregorian `MM-DD`. */
type DayOfYear = { hijri: { month: number; day: number } } | { gregorian: string };

type BuiltInEntry = {
  builtIn: BuiltInDay;
  nameAr: string;
  nameEn: string;
  lengthDays: number;
  day: DayOfYear;
} & ({ kind: 'holiday' } | { kind: 'seasonal_hours'; hours: HoursRange });

/**
 * The five built-in entries. Ramadan has 30 days: in a year of 29 the last is the first day of
 * Eid al-Fitr, which wins. Eid al-Fitr is 1 to 4 Shawwal and Eid al-Adha 10 to 13 Dhu al-Hijjah,
 * as in the T5 answer key.
 */
const BUILT_IN_ENTRIES: readonly BuiltInEntry[] = [
  {
    builtIn: 'ramadan',
    kind: 'seasonal_hours',
    nameAr: 'رمضان',
    nameEn: 'Ramadan',
    lengthDays: 30,
    hours: { start: '10:00', end: '16:00' },
    day: { hijri: { month: 9, day: 1 } },
  },
  {
    builtIn: 'eid_al_fitr',
    kind: 'holiday',
    nameAr: 'عيد الفطر',
    nameEn: 'Eid al-Fitr',
    lengthDays: 4,
    day: { hijri: { month: 10, day: 1 } },
  },
  {
    builtIn: 'eid_al_adha',
    kind: 'holiday',
    nameAr: 'عيد الأضحى',
    nameEn: 'Eid al-Adha',
    lengthDays: 4,
    day: { hijri: { month: 12, day: 10 } },
  },
  {
    builtIn: 'founding_day',
    kind: 'holiday',
    nameAr: 'يوم التأسيس',
    nameEn: 'Founding Day',
    lengthDays: 1,
    day: { gregorian: '02-22' },
  },
  {
    builtIn: 'national_day',
    kind: 'holiday',
    nameAr: 'اليوم الوطني',
    nameEn: 'National Day',
    lengthDays: 1,
    day: { gregorian: '09-23' },
  },
];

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
