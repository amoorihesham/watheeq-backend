import {
  rangeMinutes,
  type WorkingCalendar,
  workingWindows,
} from '../calendar/working-calendar.ts';

const MINUTE_MS = 60_000;

/**
 * Working days as working minutes, at the normal day length (FR-1.7).
 * Ramadan's shorter hours then stretch a deadline over more days instead of shortening it.
 */
export function workingDaysToMinutes(days: number, calendar: WorkingCalendar): number {
  return days * rangeMinutes(calendar.workingHours);
}

/**
 * The deadline of a clock that starts at `start` and needs `minutes` working minutes.
 * A start outside working hours counts from the next working minute (NFR-7 rule 5).
 * A deadline that uses a day's last working minute is that day's closing time, never the next
 * working day's opening (NFR-7 rule 6).
 */
export function addWorkingMinutes(start: Date, minutes: number, calendar: WorkingCalendar): Date {
  if (!Number.isInteger(minutes) || minutes <= 0) {
    throw new Error(`A clock needs a positive whole number of minutes, got ${minutes}`);
  }
  const from = start.getTime();
  let remaining = minutes * MINUTE_MS;
  for (const window of workingWindows(calendar, from)) {
    const counted = Math.max(window.start, from);
    if (counted >= window.end) continue;
    if (remaining <= window.end - counted) return new Date(counted + remaining);
    remaining -= window.end - counted;
  }
  // workingWindows never ends: it yields a window or throws.
  throw new Error('unreachable');
}
