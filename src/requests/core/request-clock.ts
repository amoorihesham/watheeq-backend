import type { WorkingCalendar } from '../../core/calendar/working-calendar.ts';
import { type ClockReading, clockAt } from '../../core/clock-engine/clock.ts';
import type { RequestState } from './request-state.ts';

/** The stored facts a request's clock is derived from. */
export type ClockFacts = {
  state: RequestState;
  submittedAt: Date;
  /** The notice duration copied at submit (FR-1.5). */
  noticeMinutes: number;
};

export type RequestClock = ClockReading & { kind: 'notice' | 'sla'; pause: null };

/**
 * The clock a legal user sees on a request, derived at `now` from its stored facts and the
 * tenant's current calendar, so a calendar change moves it at once (FR-1.6).
 *
 * Waiting for triage, it is the notice clock: from submission, in working time, with no pause
 * (FR-4.7). Accepting and rejecting arrive in phase 2 with the SLA clock and its pauses, and
 * no request can leave triage before then; a request that has left is a defect here until that
 * phase decides what its clock shows, rather than a silently wrong clock.
 */
export function requestClock(
  request: ClockFacts,
  calendar: WorkingCalendar,
  now: Date,
): RequestClock {
  if (request.state !== 'waiting_triage') {
    throw new Error(`No clock is defined yet for a request in state ${request.state}`);
  }
  const reading = clockAt({
    start: request.submittedAt,
    durationMinutes: request.noticeMinutes,
    calendar,
    pauses: [],
    now,
  });
  return { kind: 'notice', ...reading, pause: null };
}
