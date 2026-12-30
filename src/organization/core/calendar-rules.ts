import {
  type BuiltInDay,
  type CalendarDay,
  type CalendarPeriod,
  type ChangedYear,
  expectedPeriod,
  lastDayOf,
  lengthInDays,
  periodInYear,
  periodsBetween,
  type Recurrence,
  repeatsByHijri,
} from '../../core/calendar/calendar-day.ts';
import { isTimeZone } from '../../core/calendar/time-zone.ts';
import {
  type HoursRange,
  hasWorkLeft,
  type Weekday,
} from '../../core/calendar/working-calendar.ts';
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
/** A changed year moved further than this by an edit of its entry would go with another period. */
const HALF_YEAR_DAYS = 183;

/** The entry as it is stored: both names trimmed. */
export function trimNames<T extends CalendarDayInput>(input: T): T {
  return { ...input, nameAr: input.nameAr.trim(), nameEn: input.nameEn.trim() };
}

/**
 * What a holiday or seasonal hours may be (FR-1.3, FR-1.12): a built-in entry keeps its kind, both
 * names are there, the first date is from 1970 to 2200, a yearly entry ends before its next year,
 * hours go with seasonal hours only, each changed year stays between the years around it and with
 * the period it was made for, and two seasons never share a day, the built-in Ramadan excepted.
 * `builtIn` is the stored entry's mark, null when adding; `others` are the tenant's other entries;
 * `stored` is the entry as it is before an edit, with its changed years, and is left out when
 * adding, since an added entry has no changed years. Expects trimmed names. Returns every field
 * error, in field order, or an empty list.
 * Pure. Past dates are allowed (Q5), so no clock is read.
 */
export function checkCalendarDay(
  input: CalendarDayInput,
  builtIn: BuiltInDay | null,
  others: readonly CalendarDay[],
  stored?: Recurrence,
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
  } else if (lengthOk) {
    const asked = { ...input, builtIn, changedYears: stored?.changedYears ?? [] };
    const day = { ...asked, changedYears: splitChangedYears(asked).kept };
    const misplaced =
      stored !== undefined &&
      day.changedYears.some(({ repeatYear }) => {
        const period = periodInYear(day, repeatYear);
        return (
          movedTooFar(stored, day, repeatYear) || (period !== null && !staysInOrder(day, period))
        );
      });
    const sharesASeason =
      isOtherSeason({ kind: input.kind, builtIn }) &&
      others.some((other) => isOtherSeason(other) && shareADay(day, other));
    if (misplaced || sharesASeason) errors.push({ field: 'startDate', code: 'overlaps' });
  }
  if (!lengthOk) errors.push({ field: 'lengthDays', code: 'invalid_value' });

  const hoursOk =
    input.kind === 'holiday'
      ? input.hours === null
      : input.hours !== null && input.hours.end > input.hours.start;
  if (!hoursOk) errors.push({ field: 'hours', code: 'invalid_value' });
  return errors;
}

/**
 * Whether one year of a yearly entry starts after the year before it has ended and ends before
 * the year after it starts, so two years neither share a day nor change places. A neighbour is
 * taken as it is, changed or not. The first year is judged against the year it would have had.
 */
export function staysInOrder(day: Recurrence, period: CalendarPeriod): boolean {
  const { repeatYear } = period;
  if (repeatYear === null) return true;
  const before = periodInYear(day, repeatYear - 1) ?? expectedPeriod(day, repeatYear - 1);
  const after = periodInYear(day, repeatYear + 1);
  return before.endDate < period.startDate && (after === null || period.endDate < after.startDate);
}

/**
 * Whether one year of a yearly entry may not have this period, changed or put back: it would not
 * stay in order, or it is of seasonal hours and shares a day with other seasonal hours, the
 * built-in Ramadan excepted on both sides. `others` are the tenant's other entries.
 */
export function yearCollides(
  day: CalendarDay,
  period: CalendarPeriod,
  others: readonly CalendarDay[],
): boolean {
  if (!staysInOrder(day, period)) return true;
  if (!isOtherSeason(day)) return false;
  const [from, to] = [yearOf(period.startDate), yearOf(period.endDate)];
  return others.some(
    (other) => isOtherSeason(other) && anyShared([period], periodsBetween(other, from, to)),
  );
}

/** What one changed year may be (FR-1.11): a first day from 1970 to 2200 that does not collide. */
export function checkChangedYear(
  day: CalendarDay,
  period: CalendarPeriod,
  others: readonly CalendarDay[],
): FieldError[] {
  if (period.startDate < FIRST_DATE || period.startDate > LAST_DATE) {
    return [{ field: 'startDate', code: 'invalid_value' }];
  }
  return yearCollides(day, period, others) ? [{ field: 'startDate', code: 'overlaps' }] : [];
}

/** A write of one entry that `leavesNoWork` refuses; also when the date or the kind was edited. */
export const NO_WORK_LEFT: FieldError = { field: 'lengthDays', code: 'invalid_value' };

/**
 * Whether `next`, the entry as it would be stored with the changed years it keeps, is a holiday
 * that leaves too long a time without work beside the tenant's other entries (FR-1.15). Seasonal
 * hours take no day away, so they are never refused for it.
 */
export function leavesNoWork(
  workDays: readonly Weekday[],
  next: Recurrence & Pick<CalendarDay, 'kind'>,
  others: readonly CalendarDay[],
): boolean {
  return (
    next.kind === 'holiday' &&
    !hasWorkLeft({ workDays, days: [{ ...next, kind: 'holiday' }, ...others] })
  );
}

/** Seasonal hours that may share no day with each other; Ramadan moves through the year. */
function isOtherSeason(day: Pick<CalendarDay, 'kind' | 'builtIn'>): boolean {
  return day.kind === 'seasonal_hours' && day.builtIn !== 'ramadan';
}

/** Whether the rule's date for a year lies more than half a year from where it lay before. */
function movedTooFar(before: Recurrence, after: Recurrence, repeatYear: number): boolean {
  const from = expectedPeriod(before, repeatYear).startDate;
  const to = expectedPeriod(after, repeatYear).startDate;
  return Math.abs(lengthInDays(from, to) - 1) > HALF_YEAR_DAYS;
}

/**
 * Whether a yearly entry has this year: not before its first one, and expected to start by
 * 2200-12-31. A one-time entry has no years.
 */
export function yearExists(day: Recurrence, repeatYear: number): boolean {
  return (
    periodInYear(day, repeatYear) !== null && expectedPeriod(day, repeatYear).startDate <= LAST_DATE
  );
}

/**
 * The changed years an entry keeps under new values, and the years it loses because they no longer
 * exist (`yearExists`).
 */
export function splitChangedYears(day: Recurrence): { kept: ChangedYear[]; dropped: number[] } {
  const exists = (change: ChangedYear) => yearExists(day, change.repeatYear);
  return {
    kept: day.changedYears.filter(exists),
    dropped: day.changedYears
      .filter((change) => !exists(change))
      .map((change) => change.repeatYear)
      .sort((a, b) => a - b),
  };
}

/** Whether two entries have a day in common in any of the years compared. */
function shareADay(one: Recurrence, other: Recurrence): boolean {
  // Before the later of the two first years, only one of them may have started, unless a year was
  // changed. After the last change, both follow their rules again for all the years compared.
  const later = Math.max(yearOf(one.startDate), yearOf(other.startDate));
  const changes = [...one.changedYears, ...other.changedYears];
  const from = Math.min(later, ...changes.map((change) => yearOf(change.startDate)));
  const afterChanges = changes.map(
    ({ repeatYear, startDate, lengthDays }) =>
      Math.max(repeatYear, yearOf(lastDayOf(startDate, lengthDays))) + 1,
  );
  const to = Math.max(later, ...afterChanges) + YEARS_COMPARED - 1;
  return anyShared(periodsBetween(one, from, to), periodsBetween(other, from, to));
}

/** Whether a period of one list has a day of a period of the other; both lists are in date order. */
function anyShared(one: readonly CalendarPeriod[], other: readonly CalendarPeriod[]): boolean {
  let i = 0;
  let j = 0;
  for (let mine = one[i], theirs = other[j]; mine && theirs; mine = one[i], theirs = other[j]) {
    // The one that ends before the other starts can meet none that starts later either.
    if (mine.endDate < theirs.startDate) i += 1;
    else if (theirs.endDate < mine.startDate) j += 1;
    else return true;
  }
  return false;
}

function yearOf(date: string): number {
  return Number(date.slice(0, 4));
}
