/**
 * The holidays and Ramadan hours the server knows (FR-1.13), and when each is next expected.
 * Pure: the Hijri dates come from the Umm al-Qura calendar, which reads no I/O and no clock;
 * the caller passes the date of today.
 */
import { type BuiltInDay, lastDayOf } from '../../core/calendar/calendar-day.ts';
import { gregorianDateOf, hijriDateOf } from '../../core/calendar/hijri-date.ts';
import type { HoursRange } from '../../core/calendar/working-calendar.ts';
import type { CalendarDayInput } from './calendar-rules.ts';

/** A day of a year: a Hijri month and day, or a Gregorian `MM-DD`. */
export type DayOfYear = { hijri: { month: number; day: number } } | { gregorian: string };

export type BuiltInEntry = {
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
const DEFINITIONS: { [K in BuiltInDay]: BuiltInEntry & { builtIn: K } } = {
  ramadan: {
    builtIn: 'ramadan',
    kind: 'seasonal_hours',
    nameAr: 'رمضان',
    nameEn: 'Ramadan',
    lengthDays: 30,
    hours: { start: '10:00', end: '16:00' },
    day: { hijri: { month: 9, day: 1 } },
  },
  eid_al_fitr: {
    builtIn: 'eid_al_fitr',
    kind: 'holiday',
    nameAr: 'عيد الفطر',
    nameEn: 'Eid al-Fitr',
    lengthDays: 4,
    day: { hijri: { month: 10, day: 1 } },
  },
  eid_al_adha: {
    builtIn: 'eid_al_adha',
    kind: 'holiday',
    nameAr: 'عيد الأضحى',
    nameEn: 'Eid al-Adha',
    lengthDays: 4,
    day: { hijri: { month: 12, day: 10 } },
  },
  founding_day: {
    builtIn: 'founding_day',
    kind: 'holiday',
    nameAr: 'يوم التأسيس',
    nameEn: 'Founding Day',
    lengthDays: 1,
    day: { gregorian: '02-22' },
  },
  national_day: {
    builtIn: 'national_day',
    kind: 'holiday',
    nameAr: 'اليوم الوطني',
    nameEn: 'National Day',
    lengthDays: 1,
    day: { gregorian: '09-23' },
  },
};

export const BUILT_IN_ENTRIES: readonly BuiltInEntry[] = Object.values(DEFINITIONS);

export function builtInEntry(builtIn: BuiltInDay): BuiltInEntry {
  return DEFINITIONS[builtIn];
}

/** A built-in entry as it is suggested and, once picked, stored: yearly, from its next date. */
export function suggestedEntry(
  builtIn: BuiltInDay,
  today: string,
): CalendarDayInput & { builtIn: BuiltInDay } {
  const entry = builtInEntry(builtIn);
  const { kind, nameAr, nameEn, lengthDays } = entry;
  return {
    builtIn,
    kind,
    nameAr,
    nameEn,
    startDate: nextStartDate(entry, today),
    lengthDays,
    repeats: 'yearly',
    hours: entry.kind === 'seasonal_hours' ? entry.hours : null,
  };
}

/**
 * The first day of the first period whose last day is `today` or later, in this year or the next,
 * by the entry's own calendar. Two years are enough: no built-in period runs over the end of its
 * own year.
 */
function nextStartDate({ day, lengthDays }: BuiltInEntry, today: string): string {
  const startIn = (year: number) =>
    'hijri' in day ? gregorianDateOf({ year, ...day.hijri }) : `${year}-${day.gregorian}`;
  const thisYear = 'hijri' in day ? hijriDateOf(today).year : Number(today.slice(0, 4));
  const start = startIn(thisYear);
  return lastDayOf(start, lengthDays) >= today ? start : startIn(thisYear + 1);
}
