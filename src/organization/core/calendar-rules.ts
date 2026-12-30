import {
  type BuiltInDay,
  type CalendarDay,
  periodsTouching,
  type Recurrence,
  repeatsByHijri,
} from '../../core/calendar/calendar-day.ts';
import { isTimeZone } from '../../core/calendar/time-zone.ts';
import type { HoursRange, Weekday } from '../../core/calendar/working-calendar.ts';
import type { FieldError } from '../../core/refusal.ts';
import type { CalendarSettings } from './settings-events.ts';

/**
 * What `PUT /calendar` may set (FR-1.2): a time zone `Intl` knows by name, one or more different
 * work days, and hours that end after they start. Returns every field error, in field order, or
 * an empty list. Pure: `Intl` reads no I/O and no clock. Each error is `invalid_value` on the field.
 * The `HH:MM` and weekday shapes are the contract schema's job and are judged before this runs.
 */
export function checkCalendar(input: CalendarSettings): FieldError[] {
  const errors: FieldError[] = [];
  if (!isTimeZone(input.timeZone)) errors.push({ field: 'timezone', code: 'invalid_value' });
  if (!hasDistinctWorkDays(input.workDays)) {
    errors.push({ field: 'workDays', code: 'invalid_value' });
  }
  // `HH:MM` strings of one day compare in order as text.
  if (input.workingHours.end <= input.workingHours.start) {
    errors.push({ field: 'workingHours', code: 'invalid_value' });
  }
  return errors;
}

function hasDistinctWorkDays(days: readonly Weekday[]): boolean {
  return days.length > 0 && new Set(days).size === days.length;
}

/** What `POST /calendar/days` and `PUT /calendar/days/{id}` carry; the shapes are the schema's job. */
export type CalendarDayInput = {
  kind: 'holiday' | 'seasonal_hours';
  nameAr: string;
  nameEn: string;
  startDate: string;
  lengthDays: number;
  repeats: 'once' | 'yearly';
  hours: HoursRange | null;
};

const FIRST_DATE = '1970-01-01';
const LAST_DATE = '2200-12-31';
/** A yearly period ends before the next one starts; a Hijri year can be 11 days shorter. */
const YEARLY_MAX_DAYS = 365;
const HIJRI_YEARLY_MAX_DAYS = 353;
/** Any nine years hold a leap and a common year, and a clash can depend on 29 February. */
const YEARS_COMPARED = 9;

/** The entry as it is stored: both names trimmed. */
export function trimNames<T extends CalendarDayInput>(input: T): T {
  return { ...input, nameAr: input.nameAr.trim(), nameEn: input.nameEn.trim() };
}

/**
 * What a holiday or seasonal hours may be (FR-1.3, FR-1.12): a built-in entry keeps its kind, both
 * names are there, the first date is from 1970 to 2200, a yearly entry ends before its next year,
 * hours go with seasonal hours only, and two seasons never share a day, the built-in Ramadan
 * excepted. `builtIn` is the stored entry's mark, null when adding; `others` are the tenant's other
 * entries. Expects trimmed names. Returns every field error, in field order, or an empty list.
 * Pure. Past dates are allowed (Q5), so no clock is read.
 */
export function checkCalendarDay(
  input: CalendarDayInput,
  builtIn: BuiltInDay | null,
  others: readonly CalendarDay[],
): FieldError[] {
  const errors: FieldError[] = [];
  const ownKind = builtIn === 'ramadan' ? 'seasonal_hours' : 'holiday';
  if (builtIn !== null && input.kind !== ownKind) {
    errors.push({ field: 'kind', code: 'invalid_value' });
  }
  if (input.nameAr === '') errors.push({ field: 'nameAr', code: 'required' });
  if (input.nameEn === '') errors.push({ field: 'nameEn', code: 'required' });

  const yearlyMax = repeatsByHijri({ builtIn }) ? HIJRI_YEARLY_MAX_DAYS : YEARLY_MAX_DAYS;
  const lengthOk = input.repeats === 'once' || input.lengthDays <= yearlyMax;
  // `YYYY-MM-DD` strings of the contract's date format compare in order as text.
  if (input.startDate < FIRST_DATE || input.startDate > LAST_DATE) {
    errors.push({ field: 'startDate', code: 'invalid_value' });
  } else if (
    lengthOk &&
    input.kind === 'seasonal_hours' &&
    builtIn !== 'ramadan' &&
    others.some(
      (other) =>
        other.kind === 'seasonal_hours' &&
        other.builtIn !== 'ramadan' &&
        shareADay({ ...input, builtIn, changedYears: [] }, other),
    )
  ) {
    errors.push({ field: 'startDate', code: 'overlaps' });
  }
  if (!lengthOk) errors.push({ field: 'lengthDays', code: 'invalid_value' });

  const hoursOk =
    input.kind === 'holiday'
      ? input.hours === null
      : input.hours !== null && input.hours.end > input.hours.start;
  if (!hoursOk) errors.push({ field: 'hours', code: 'invalid_value' });
  return errors;
}

/** Whether two entries have a day in common in any of the years compared. */
function shareADay(one: Recurrence, other: Recurrence): boolean {
  // Before the later of the two first years, only one of them may have started.
  const from = Math.max(yearOf(one.startDate), yearOf(other.startDate));
  return Array.from({ length: YEARS_COMPARED }, (_, i) => from + i).some((year) => {
    const theirs = periodsTouching(other, year);
    return periodsTouching(one, year).some((mine) =>
      theirs.some((p) => mine.startDate <= p.endDate && p.startDate <= mine.endDate),
    );
  });
}

function yearOf(date: string): number {
  return Number(date.slice(0, 4));
}
