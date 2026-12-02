import {
  rangeMinutes,
  type WorkingCalendar,
  workingWindows,
} from '../calendar/working-calendar.ts';

export const MINUTE_MS = 60_000;

/** A stop of the clock. `to` is null while the pause is still open. */
export type Pause = { from: Date; to: Date | null };
export type ClosedPause = { from: Date; to: Date };

/** A stretch of counted time in epoch milliseconds, `[start, end)`: working and not paused. */
export type CountedSegment = { start: number; end: number };

/**
 * Working days as working minutes, at the normal day length (FR-1.7).
 * Ramadan's shorter hours then stretch a deadline over more days instead of shortening it.
 */
export function workingDaysToMinutes(days: number, calendar: WorkingCalendar): number {
  return days * rangeMinutes(calendar.workingHours);
}

/**
 * The deadline of a clock that starts at `start`, needs `minutes` working minutes, and was
 * stopped by `pauses`.
 * A start outside working hours counts from the next working minute (NFR-7 rule 5).
 * A deadline that uses a day's last working minute is that day's closing time, never the next
 * working day's opening (NFR-7 rule 6).
 * Paused working time does not count; a pause outside working hours changes nothing (rule 7).
 */
export function addWorkingMinutes(
  start: Date,
  minutes: number,
  calendar: WorkingCalendar,
  pauses: readonly ClosedPause[] = [],
): Date {
  const reached = reachedAt(start, minutes, calendar, pauses);
  // Only an open pause stops the walk, and closed pauses have none.
  if (reached === null) throw new Error('unreachable');
  return new Date(reached);
}

/**
 * The instant the clock has counted `minutes` working minutes, or null when an open pause
 * stops it first.
 */
export function reachedAt(
  start: Date,
  minutes: number,
  calendar: WorkingCalendar,
  pauses: readonly Pause[],
): number | null {
  if (!Number.isInteger(minutes) || minutes <= 0) {
    throw new Error(`A clock needs a positive whole number of minutes, got ${minutes}`);
  }
  return reachedAfterCounted(start, minutes * MINUTE_MS, calendar, pauses);
}

/**
 * The instant the clock has counted `countedMs` milliseconds, or null when an open pause stops
 * it first. `reachedAt` in milliseconds, for a point such as 70% of a duration that need not
 * fall on a whole minute.
 */
export function reachedAfterCounted(
  start: Date,
  countedMs: number,
  calendar: WorkingCalendar,
  pauses: readonly Pause[],
): number | null {
  let remaining = countedMs;
  for (const segment of countedSegments(start, calendar, pauses)) {
    const length = segment.end - segment.start;
    if (remaining <= length) return segment.start + remaining;
    remaining -= length;
  }
  return null;
}

/**
 * The counted time from `start` onwards, in order: working windows with paused time cut out.
 * It ends only at an open pause; without one it runs forever, so the caller stops it.
 */
export function* countedSegments(
  start: Date,
  calendar: WorkingCalendar,
  pauses: readonly Pause[],
): Generator<CountedSegment, void> {
  const stops = [...pauses]
    .map((p) => ({ from: p.from.getTime(), to: p.to === null ? null : p.to.getTime() }))
    .sort((a, b) => a.from - b.from);
  const from = start.getTime();
  let next = 0; // the first stop that may still end after the cursor
  for (const window of workingWindows(calendar, from)) {
    let cursor = Math.max(window.start, from);
    while (cursor < window.end) {
      while (next < stops.length && (stops[next]?.to ?? Number.POSITIVE_INFINITY) <= cursor) next++;
      const stop = stops[next];
      if (stop && stop.from <= cursor) {
        if (stop.to === null) return;
        cursor = stop.to;
        continue;
      }
      const end = stop ? Math.min(window.end, stop.from) : window.end;
      yield { start: cursor, end };
      cursor = end;
    }
  }
}
