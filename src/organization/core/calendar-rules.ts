import type { Weekday } from '../../core/calendar/working-calendar.ts';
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
