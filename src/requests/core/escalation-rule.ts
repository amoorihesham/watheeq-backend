import type { WorkingCalendar } from '../../core/calendar/working-calendar.ts';
import { AT_RISK_FRACTION } from '../../core/clock-engine/clock.ts';
import {
  MINUTE_MS,
  type Pause,
  reachedAfterCounted,
  workingDaysToMinutes,
} from '../../core/clock-engine/deadline.ts';
import type { ClockFacts } from './request-clock.ts';

/** The levels of FR-6, in the order each clock reaches them; the same names as the database enum. */
export type EscalationLevel =
  | 'notice_at_risk'
  | 'notice_breached'
  | 'sla_at_risk'
  | 'sla_breached'
  | 'sla_breached_escalated';

export type EscalationChannel = 'in_app' | 'email';

/** One level that is due. `notify` is null when FR-6.7 skips the alert; the level is still recorded. */
export type DueEscalation = {
  level: EscalationLevel;
  notify: { recipientId: string; channels: readonly EscalationChannel[] } | null;
};

export type EscalationInput = {
  facts: ClockFacts;
  /** The request's current handler; null while it waits for triage. */
  handlerId: string | null;
  /** Every level already recorded for this request. */
  firedLevels: readonly EscalationLevel[];
  /** The tenant's current calendar, read live (FR-1.6). */
  calendar: WorkingCalendar;
  /** The user holding the tenant's `gc` grant. */
  gcId: string;
  /**
   * The current manager of the section stamped on the request; null when it has no stamp (a
   * section-less handler, an investigation, a deleted section) or its section has no manager.
   */
  sectionManagerId: string | null;
  now: Date;
};

export type EscalationDecision = {
  /** Unfired levels whose threshold has passed, in threshold order. */
  due: DueEscalation[];
  /**
   * The first instant at which a level still unfired after `due` would be due, or null when
   * none is left or the clock is paused (a paused clock reaches nothing new).
   */
  nextDueAt: Date | null;
};

const IN_APP: readonly EscalationChannel[] = ['in_app'];
const IN_APP_AND_EMAIL: readonly EscalationChannel[] = ['in_app', 'email'];

type Threshold = {
  level: EscalationLevel;
  /** Counted milliseconds from the clock's start. */
  countedMs: number;
  /** The level is due strictly after its instant (a deadline is the last on-time instant). */
  strictlyAfter: boolean;
  recipient: 'handler' | 'gc' | 'manager';
  channels: readonly EscalationChannel[];
};

/**
 * Which escalation levels a request owes at `now` (FR-6.1 to FR-6.9), and when the next one is due.
 *
 * Every level is a point on the clock's counted-time axis, not a wall-clock date: 70% of the
 * duration, 100%, and 100% plus one working day. Its instant is where that axis reaches the
 * point, given the start, the pauses, and the calendar as they are now. So a pause pushes every
 * later instant out, a Ramadan day moves it, and a paused clock has none beyond the pause.
 * A point the clock already passed before a pause stays passed.
 *
 * Boundaries match `clockAt`: at risk from the 70% instant, breached strictly after the deadline.
 * The level at one working day after the deadline is due from its instant.
 */
export function dueEscalations(input: EscalationInput): EscalationDecision {
  const { facts, handlerId, firedLevels, calendar, gcId, sectionManagerId, now } = input;
  const plan = thresholdsOf(facts, calendar);
  if (plan === null) return { due: [], nextDueAt: null };

  const due: DueEscalation[] = [];
  let nextMs: number | null = null;
  for (const threshold of plan.thresholds) {
    if (firedLevels.includes(threshold.level)) continue;
    const dueMs = dueInstantMs(facts, plan.start, threshold, calendar);
    // An open pause stops the clock before this point: nothing to fire, no instant.
    if (dueMs === null) continue;
    if (dueMs <= now.getTime()) {
      due.push({
        level: threshold.level,
        notify: notifyOf(threshold, handlerId, { gcId, sectionManagerId }),
      });
    } else if (nextMs === null || dueMs < nextMs) {
      nextMs = dueMs;
    }
  }
  return { due, nextDueAt: nextMs === null ? null : new Date(nextMs) };
}

/**
 * Whether the request's clock has reached `level` at `now`, whatever was already fired or who
 * would be told. False when the clock has no such level (a notice level on an open request,
 * a rejected or closed request) or a pause stops it before the point.
 * `dueEscalations` decides by the same instant, so the two never disagree on a boundary.
 */
export function hasReached(
  level: EscalationLevel,
  facts: ClockFacts,
  calendar: WorkingCalendar,
  now: Date,
): boolean {
  const plan = thresholdsOf(facts, calendar);
  const threshold = plan?.thresholds.find((t) => t.level === level);
  if (plan === null || threshold === undefined) return false;
  const dueMs = dueInstantMs(facts, plan.start, threshold, calendar);
  return dueMs !== null && dueMs <= now.getTime();
}

/** The first instant a level is due, or null while an open pause stops the clock before its point. */
function dueInstantMs(
  facts: ClockFacts,
  start: Date,
  threshold: Threshold,
  calendar: WorkingCalendar,
): number | null {
  const pauses: Pause[] =
    facts.state === 'open' ? facts.pauses.map((p) => ({ from: p.startedAt, to: p.endedAt })) : [];
  const reached = reachedAfterCounted(start, threshold.countedMs, calendar, pauses);
  if (reached === null) return null;
  return threshold.strictlyAfter ? reached + 1 : reached;
}

/** The counted-time points of the request's clock, or null when it has none (rejected, closed). */
function thresholdsOf(
  facts: ClockFacts,
  calendar: WorkingCalendar,
): { start: Date; thresholds: Threshold[] } | null {
  switch (facts.state) {
    case 'waiting_triage': {
      const duration = facts.noticeMinutes * MINUTE_MS;
      return {
        start: facts.submittedAt,
        thresholds: [
          point('notice_at_risk', atRiskMs(duration), false, 'gc', IN_APP),
          point('notice_breached', duration, true, 'gc', IN_APP_AND_EMAIL),
        ],
      };
    }
    case 'open': {
      if (facts.acceptedAt === null || facts.slaMinutes === null) {
        throw new Error('An open request needs acceptedAt and slaMinutes');
      }
      const duration = facts.slaMinutes * MINUTE_MS;
      const oneDay = workingDaysToMinutes(1, calendar) * MINUTE_MS;
      return {
        start: facts.acceptedAt,
        thresholds: [
          point('sla_at_risk', atRiskMs(duration), false, 'handler', IN_APP),
          point('sla_breached', duration, true, 'manager', IN_APP_AND_EMAIL),
          point('sla_breached_escalated', duration + oneDay, false, 'gc', IN_APP_AND_EMAIL),
        ],
      };
    }
    case 'rejected':
    case 'closed':
      return null;
  }
}

function point(
  level: EscalationLevel,
  countedMs: number,
  strictlyAfter: boolean,
  recipient: 'handler' | 'gc' | 'manager',
  channels: readonly EscalationChannel[],
): Threshold {
  return { level, countedMs, strictlyAfter, recipient, channels };
}

/** Durations are whole minutes in milliseconds, so the product is a whole number up to float noise. */
function atRiskMs(durationMs: number): number {
  return Math.round(durationMs * AT_RISK_FRACTION);
}

function notifyOf(
  threshold: Threshold,
  handlerId: string | null,
  { gcId, sectionManagerId }: { gcId: string; sectionManagerId: string | null },
): DueEscalation['notify'] {
  if (threshold.recipient === 'handler') {
    if (handlerId === null) throw new Error('An open request needs a handler');
    return { recipientId: handlerId, channels: threshold.channels };
  }
  // FR-6.2, FR-6.8: the stamped section's manager, unless there is none or they handle the
  // request themselves, then the GC. An investigation has no stamp, so it always reaches the GC.
  let recipientId = gcId;
  if (
    threshold.recipient === 'manager' &&
    sectionManagerId !== null &&
    sectionManagerId !== handlerId
  ) {
    recipientId = sectionManagerId;
  }
  // FR-6.7: nobody is alerted to their own late work, and nobody sits above the GC yet.
  return recipientId === handlerId ? null : { recipientId, channels: threshold.channels };
}
