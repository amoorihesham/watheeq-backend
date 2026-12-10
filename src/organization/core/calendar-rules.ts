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

/**
 * An IANA name such as `Asia/Riyadh`. `Intl` also takes a bare offset like `+03:00`, which is
 * not a name and has no daylight-saving rules, so it is refused here.
 */
function isTimeZone(name: string): boolean {
  if (name === '' || /^[+-]/.test(name)) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** What `POST /calendar/days` and `PUT /calendar/days/{id}` carry; the shapes are the schema's job. */
export type CalendarDayInput = {
  kind: 'holiday' | 'ramadan';
  startDate: string;
  endDate: string;
  hours: HoursRange | null;
};

/** A Ramadan range already stored, as far as the overlap rule needs it. */
export type StoredRamadan = { startDate: string; endDate: string };

/**
 * What a holiday or Ramadan range may be (FR-1.3): hours required for Ramadan and null for a
 * holiday, an end date not before the start date, and no overlap with another Ramadan range
 * (a holiday may overlap anything, because a holiday wins over Ramadan hours). `others` are the
 * tenant's other Ramadan ranges, never the day being changed. Returns every field error, in field
 * order, or an empty list. Pure. Past dates are allowed (Q5), so no clock is read.
 * `YYYY-MM-DD` strings of the contract's date format compare in order as text.
 */
export function checkCalendarDay(
  input: CalendarDayInput,
  others: readonly StoredRamadan[],
): FieldError[] {
  const errors: FieldError[] = [];
  const hoursOk =
    input.kind === 'holiday'
      ? input.hours === null
      : input.hours !== null && input.hours.end > input.hours.start;
  if (!hoursOk) errors.push({ field: 'hours', code: 'invalid_value' });
  const rangeOk = input.endDate >= input.startDate;
  if (!rangeOk) errors.push({ field: 'endDate', code: 'invalid_value' });
  if (
    input.kind === 'ramadan' &&
    rangeOk &&
    others.some((o) => o.startDate <= input.endDate && input.startDate <= o.endDate)
  ) {
    errors.push({ field: 'startDate', code: 'overlaps' });
  }
  return errors;
}
