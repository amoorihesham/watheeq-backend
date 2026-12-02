import type { WorkingCalendar } from '../../core/calendar/working-calendar.ts';
import { type ClockReading, type ClockStatus, clockAt } from '../../core/clock-engine/clock.ts';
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
  /** Every pause of the request, open or ended, in any order. */
  pauses: readonly StoredPause[];
};

/** One stored pause of a request, as the clock reads it. `endedAt` is null while it is open. */
export type StoredPause = {
  kind: 'requester' | 'court';
  startedAt: Date;
  endedAt: Date | null;
  /** `YYYY-MM-DD`; set only for a court pause. */
  nextHearingDate: string | null;
  /** The question that opened a requester pause; null for a court pause. */
  questionMessageId: string | null;
};

/** The open pause as a legal user sees it on the clock (the contract's `Clock.pause`). */
export type OpenPause = {
  kind: 'requester' | 'court';
  since: Date;
  nextHearingDate: string | null;
};

export type RequestClock = ClockReading & { kind: 'notice' | 'sla'; pause: OpenPause | null };

/**
 * The clock a legal user sees on a request, derived at `now` from its stored facts and the
 * tenant's current calendar, so a calendar change moves it at once (FR-1.6).
 *
 * - Waiting for triage: the notice clock, from submission, with no pause (FR-4.7).
 * - Open: the SLA clock, from acceptance, for the duration snapshotted then (FR-4.6, FR-1.5).
 *   Paused working time does not count (FR-5.4), and while a pause is open there is no deadline.
 * - Rejected or closed: no clock, since nothing is owed any more. Whether a closed request
 *   finished late is read from its closing time and the stored facts when oversight needs it.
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
        // The notice clock never pauses (FR-4.7).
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
        // The pause is read at `now`, like the rest of the clock: an ended pause stops counting at
        // its `endedAt`, and an open one (`to: null`) stops it from `startedAt` until it ends.
        pauses: request.pauses.map((p) => ({ from: p.startedAt, to: p.endedAt })),
        now,
      });
      return { kind: 'sla', ...reading, pause: openPauseOf(request.pauses) };
    }
    case 'rejected':
    case 'closed':
      return null;
  }
}

/**
 * The status a request's clock shows at `now`, or null when it has no clock. The one classifier:
 * the `at_risk` and `overdue` queues filter on it and the oversight figures count with it, so a
 * figure and its list cannot disagree. It reads `requestClock`, the same function that builds
 * `clock.status` in every response, with the same `now`, so the list and the screen agree too.
 */
export function clockStatusOf(
  request: ClockFacts,
  calendar: WorkingCalendar,
  now: Date,
): ClockStatus | null {
  return requestClock(request, calendar, now)?.status ?? null;
}

/** The open pause, if any; the database allows at most one per request, so the first is the one. */
function openPauseOf(pauses: readonly StoredPause[]): OpenPause | null {
  const open = pauses.find((p) => p.endedAt === null);
  return open
    ? { kind: open.kind, since: open.startedAt, nextHearingDate: open.nextHearingDate }
    : null;
}
