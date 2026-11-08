import type { WorkingCalendar } from '../calendar/working-calendar.ts';
import { countedSegments, MINUTE_MS, type Pause, reachedAt } from './deadline.ts';

/** The share of counted time after which a clock is at risk (FR-6.1). */
export const AT_RISK_FRACTION = 0.7;

export type ClockStatus = 'on_track' | 'at_risk' | 'overdue';

export type ClockInput = {
  start: Date;
  durationMinutes: number;
  calendar: WorkingCalendar;
  /** Every pause of this clock, closed or open, in any order and not overlapping. */
  pauses: readonly Pause[];
  now: Date;
};

export type ClockReading = {
  /** Null while a pause is open, because the deadline moves with the pause. */
  deadlineAt: Date | null;
  /** Working minutes left, rounded up so it reaches 0 only at the deadline; negative once late. */
  remainingWorkingMinutes: number;
  /** Counted time so far over the duration: 0.7 is at risk, 1.0 is the deadline. */
  elapsedFraction: number;
  status: ClockStatus;
};

/**
 * A clock as it reads at `now`, derived from its start, duration, pauses, and the current
 * calendar (FR-1.6). Only working, unpaused time counts (FR-6.4).
 *
 * `overdue` means `now` is after the instant the duration ran out, so it agrees with the shown
 * deadline even overnight, when no working time passes and the fraction stays at 1.0.
 * At the deadline itself the clock is not yet overdue: a deadline is the last on-time instant.
 */
export function clockAt(input: ClockInput): ClockReading {
  const { start, durationMinutes, calendar, pauses, now } = input;
  const durationMs = durationMinutes * MINUTE_MS;
  const reached = reachedAt(start, durationMinutes, calendar, pauses);
  const elapsedMs = countedBetween(start, now.getTime(), calendar, pauses);
  const open = pauses.some((p) => p.to === null);
  const elapsedFraction = elapsedMs / durationMs;

  let status: ClockStatus = 'on_track';
  if (reached !== null && now.getTime() > reached) status = 'overdue';
  else if (elapsedFraction >= AT_RISK_FRACTION) status = 'at_risk';

  return {
    deadlineAt: open || reached === null ? null : new Date(reached),
    // `|| 0` turns Math.ceil's -0 into 0.
    remainingWorkingMinutes: Math.ceil((durationMs - elapsedMs) / MINUTE_MS) || 0,
    elapsedFraction,
    status,
  };
}

/** Counted milliseconds from `start` to `until`. */
function countedBetween(
  start: Date,
  until: number,
  calendar: WorkingCalendar,
  pauses: readonly Pause[],
): number {
  let counted = 0;
  for (const segment of countedSegments(start, calendar, pauses)) {
    if (segment.start >= until) break;
    counted += Math.min(segment.end, until) - segment.start;
  }
  return counted;
}
