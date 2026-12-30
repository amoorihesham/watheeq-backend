/**
 * A calendar entry, a holiday or seasonal hours given as a first date, a length, and whether it
 * repeats, and the periods it gives in a year. Pure.
 */
import { gregorianDateOf, hijriDateOf } from './hijri-date.ts';
import type { HoursRange } from './working-calendar.ts';

export const BUILT_IN_DAYS = [
  'ramadan',
  'eid_al_fitr',
  'eid_al_adha',
  'founding_day',
  'national_day',
] as const;
export type BuiltInDay = (typeof BUILT_IN_DAYS)[number];

/** One year of a yearly entry that the tenant moved or gave another length. */
export type ChangedYear = { repeatYear: number; startDate: string; lengthDays: number };

export type CalendarDay = {
  builtIn: BuiltInDay | null;
  startDate: string;
  lengthDays: number;
  repeats: 'once' | 'yearly';
  changedYears: readonly ChangedYear[];
} & ({ kind: 'holiday' } | { kind: 'seasonal_hours'; hours: HoursRange });

export type CalendarPeriod = {
  /** Null for a one-time entry. */
  repeatYear: number | null;
  startDate: string;
  /** Inclusive. */
  endDate: string;
  changed: boolean;
};

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * The last date the calendar holds: no entry starts after it, a one-time entry ends by it, and no
 * clock counts an entry after it.
 */
export const LAST_DATE = '2200-12-31';
/** The built-in entries that repeat by the Hijri calendar; all others repeat by the Gregorian. */
const HIJRI_DAYS: readonly BuiltInDay[] = ['ramadan', 'eid_al_fitr', 'eid_al_adha'];

export function repeatsByHijri(day: { builtIn: BuiltInDay | null }): boolean {
  return HIJRI_DAYS.some((builtIn) => builtIn === day.builtIn);
}

export function lastDayOf(startDate: string, lengthDays: number): string {
  return new Date(Date.parse(startDate) + (lengthDays - 1) * DAY_MS).toISOString().slice(0, 10);
}

/** Both dates counted: from a day to itself is 1. */
export function lengthInDays(startDate: string, endDate: string): number {
  return (Date.parse(endDate) - Date.parse(startDate)) / DAY_MS + 1;
}

/** What decides an entry's periods; its kind and hours do not. */
export type Recurrence = Pick<
  CalendarDay,
  'builtIn' | 'startDate' | 'lengthDays' | 'repeats' | 'changedYears'
>;

/** The entry's periods that touch a Gregorian year, whole, in date order. */
export function periodsTouching(day: Recurrence, year: number): CalendarPeriod[] {
  return periodsBetween(day, year, year);
}

/**
 * The entry's periods that touch any Gregorian year of a range, each once, whole, in date order.
 * For a caller that compares many years, so it builds them once and not once for each year.
 */
export function periodsBetween(
  day: Recurrence,
  fromYear: number,
  toYear: number,
): CalendarPeriod[] {
  const periods =
    day.repeats === 'once'
      ? [periodOf(null, day, false)]
      : yearlyPeriodsNear(day, fromYear, toYear);
  return periods
    .filter((p) => yearOf(p.startDate) <= toYear && fromYear <= yearOf(p.endDate))
    .sort((a, b) => a.startDate.localeCompare(b.startDate));
}

/**
 * What the rule alone gives for one year of a yearly entry, whether or not the year was changed
 * or the entry had started. A one-time entry has no years, so it may not be asked about.
 */
export function expectedPeriod(day: Recurrence, repeatYear: number): CalendarPeriod {
  const startDate = ruleOf(day).startIn(repeatYear);
  return periodOf(repeatYear, { startDate, lengthDays: day.lengthDays }, false);
}

/**
 * One year of a yearly entry: its changed period when there is one, else the expected one.
 * Null for a one-time entry and for a year before the first.
 */
export function periodInYear(day: Recurrence, repeatYear: number): CalendarPeriod | null {
  if (day.repeats === 'once' || repeatYear < ruleOf(day).firstYear) return null;
  const change = day.changedYears.find((c) => c.repeatYear === repeatYear);
  return change ? periodOf(repeatYear, change, true) : expectedPeriod(day, repeatYear);
}

function ruleOf(day: Recurrence): YearlyRule {
  return repeatsByHijri(day) ? hijriRule(day.startDate) : gregorianRule(day.startDate);
}

/** Every period of a yearly entry that could touch the years: the rule's near them, and every change. */
function yearlyPeriodsNear(day: Recurrence, fromYear: number, toYear: number): CalendarPeriod[] {
  const { yearsNear } = ruleOf(day);
  const years = Array.from({ length: toYear - fromYear + 1 }, (_, i) => fromYear + i);
  // A changed year counts wherever it lands, however far from the rule's date.
  const repeatYears = new Set([
    ...years.flatMap(yearsNear),
    ...day.changedYears.map((change) => change.repeatYear),
  ]);
  return [...repeatYears].flatMap((repeatYear) => periodInYear(day, repeatYear) ?? []);
}

/**
 * How a yearly entry repeats. A yearly period is shorter than its own year, so `yearsNear` needs
 * to reach back only one repeat year.
 */
type YearlyRule = {
  firstYear: number;
  yearsNear: (year: number) => number[];
  startIn: (repeatYear: number) => string;
};

function gregorianRule(firstDate: string): YearlyRule {
  const monthDay = firstDate.slice(5);
  return {
    firstYear: yearOf(firstDate),
    yearsNear: (year) => [year - 1, year],
    startIn: (year) =>
      monthDay === '02-29' && !isLeapYear(year) ? `${year}-02-28` : `${year}-${monthDay}`,
  };
}

function hijriRule(firstDate: string): YearlyRule {
  const first = hijriDateOf(firstDate);
  return {
    firstYear: first.year,
    yearsNear: (year) => {
      const from = hijriDateOf(`${year}-01-01`).year - 1;
      const to = hijriDateOf(`${year}-12-31`).year;
      return Array.from({ length: to - from + 1 }, (_, i) => from + i);
    },
    startIn: (year) => gregorianDateOf({ year, month: first.month, day: first.day }),
  };
}

function periodOf(
  repeatYear: number | null,
  { startDate, lengthDays }: { startDate: string; lengthDays: number },
  changed: boolean,
): CalendarPeriod {
  return { repeatYear, startDate, endDate: lastDayOf(startDate, lengthDays), changed };
}

function yearOf(date: string): number {
  return Number(date.slice(0, 4));
}

function isLeapYear(year: number): boolean {
  return new Date(Date.UTC(year, 1, 29)).getUTCMonth() === 1;
}
