import type { WorkingCalendar } from '../../core/calendar/working-calendar.ts';
import { type ClockReading, clockAt } from '../../core/clock-engine/clock.ts';
import type { RequestState } from './request-state.ts';

/** The stored facts a request's clock is derived from. */
export type ClockFacts = {
  state: RequestState;
  submittedAt: Date;
  /** The notice duration copied at submit (FR-1.5). */
  noticeMinutes: number;
  /** Set when the GC accepts; null before. */
  acceptedAt: Date | null;
  /** The SLA duration copied at accept (FR-1.5); null before. */
  slaMinutes: number | null;
};

export type RequestClock = ClockReading & { kind: 'notice' | 'sla'; pause: null };

/**
 * The clock a legal user sees on a request, derived at `now` from its stored facts and the
 * tenant's current calendar, so a calendar change moves it at once (FR-1.6).
 *
 * - Waiting for triage: the notice clock, from submission, with no pause (FR-4.7).
 * - Open: the SLA clock, from acceptance, for the duration snapshotted then (FR-4.6, FR-1.5).
 *   Its pauses arrive with the phase that adds them.
 * - Rejected: no clock, since nothing is owed any more.
 * - Closed: not defined until the phase that closes requests decides what it shows, so it
 *   throws rather than show a silently wrong clock.
 */
export function requestClock(
  request: ClockFacts,
  calendar: WorkingCalendar,
  now: Date,
): RequestClock | null {
  switch (request.state) {
    case 'waiting_triage': {
      const reading = clockAt({
        start: request.submittedAt,
        durationMinutes: request.noticeMinutes,
        calendar,
        pauses: [],
        now,
      });
      return { kind: 'notice', ...reading, pause: null };
    }
    case 'open': {
      // The database holds both for every open request (T10a); missing ones are a defect.
      if (request.acceptedAt === null || request.slaMinutes === null) {
        throw new Error('An open request needs acceptedAt and slaMinutes');
      }
      const reading = clockAt({
        start: request.acceptedAt,
        durationMinutes: request.slaMinutes,
        calendar,
        pauses: [],
        now,
      });
      return { kind: 'sla', ...reading, pause: null };
    }
    case 'rejected':
      return null;
    case 'closed':
      throw new Error(`No clock is defined yet for a request in state ${request.state}`);
  }
}
