import { describe, expect, it } from 'vitest';
import { fr12, fromAnswerKey } from '../../../test/support/answer-key.ts';
import { requestClock } from './request-clock.ts';

// Sunday 2026-11-08 10:00 Riyadh, an urgent request with a 2-hour notice.
const submittedAt = new Date('2026-11-08T07:00:00Z');
const calendar = fr12;
const facts = {
  state: 'waiting_triage' as const,
  submittedAt,
  noticeMinutes: 120,
  acceptedAt: null,
  slaMinutes: null,
  pauses: [],
};

// An urgent contract_review has an SLA of 2 working days: 2 x 540 = 1080 working minutes.
const URGENT_CONTRACT_REVIEW = 1080;

describe('requestClock while waiting for triage', () => {
  it('runs the notice clock from submission', () => {
    expect(requestClock(facts, calendar, new Date('2026-11-08T08:30:00Z'))).toEqual({
      kind: 'notice',
      deadlineAt: new Date('2026-11-08T09:00:00Z'),
      remainingWorkingMinutes: 30,
      elapsedFraction: 0.75,
      status: 'at_risk',
      pause: null,
    });
  });

  it('is overdue a minute after the deadline', () => {
    const clock = requestClock(facts, calendar, new Date('2026-11-08T09:01:00Z'));

    expect(clock?.status).toBe('overdue');
    expect(clock?.remainingWorkingMinutes).toBe(-1);
  });

  it('moves with the calendar it is given, not the one at submission', () => {
    const holiday = {
      kind: 'holiday' as const,
      builtIn: null,
      startDate: '2026-11-08',
      lengthDays: 1,
      repeats: 'once' as const,
      changedYears: [],
    };
    const clock = requestClock(
      facts,
      { ...calendar, days: [...calendar.days, holiday] },
      submittedAt,
    );

    // Monday opens at 08:00 Riyadh (05:00Z), so two working hours end at 10:00 Riyadh.
    expect(clock?.deadlineAt).toEqual(new Date('2026-11-09T07:00:00Z'));
  });
});

describe('requestClock once accepted', () => {
  it('runs the SLA clock from acceptance, an urgent contract_review accepted Sunday 10:00', () => {
    // Submitted Sunday 09:00, accepted at 10:00, so the notice clock's start plays no part.
    const open = {
      ...facts,
      state: 'open' as const,
      submittedAt: new Date('2026-11-08T06:00:00Z'),
      acceptedAt: submittedAt,
      slaMinutes: URGENT_CONTRACT_REVIEW,
    };

    // Sun 10:00-17:00 = 420, Mon 08:00-17:00 = 540 (960), Tue 08:00-10:00 = 120 (1080).
    expect(requestClock(open, calendar, submittedAt)).toEqual({
      kind: 'sla',
      deadlineAt: new Date('2026-11-10T10:00+03:00'),
      remainingWorkingMinutes: 1080,
      elapsedFraction: 0,
      status: 'on_track',
      pause: null,
    });
  });

  it('stretches over Ramadan hours when accepted the day before Ramadan (FR-1.7)', () => {
    // Ramadan 1448 starts Monday 2027-02-08; the day before is a Sunday.
    const acceptedAt = new Date('2027-02-07T10:00+03:00');
    const open = {
      ...facts,
      state: 'open' as const,
      submittedAt: acceptedAt,
      acceptedAt,
      slaMinutes: URGENT_CONTRACT_REVIEW,
    };
    const ramadanCalendar = fromAnswerKey({
      holidays: [],
      ramadan: [{ from: '2027-02-08', to: '2027-03-08' }],
    });

    // Sun 10:00-17:00 = 420, Mon (Ramadan) 10:00-16:00 = 360 (780), Tue 10:00-15:00 = 300 (1080).
    // Outside Ramadan the same SLA would end Tuesday 10:00.
    expect(requestClock(open, ramadanCalendar, new Date('2027-02-08T16:00+03:00'))).toEqual({
      kind: 'sla',
      deadlineAt: new Date('2027-02-09T15:00+03:00'),
      remainingWorkingMinutes: 300,
      elapsedFraction: 780 / 1080,
      status: 'at_risk',
      pause: null,
    });
  });

  it('refuses an open request without its acceptance facts', () => {
    expect(() => requestClock({ ...facts, state: 'open' }, calendar, submittedAt)).toThrow(
      'An open request needs acceptedAt and slaMinutes',
    );
  });
});

describe('requestClock with pauses', () => {
  // Accepted Sunday 10:00 Riyadh with an SLA of 1080 working minutes: due Tuesday 10:00 unpaused.
  const open = {
    ...facts,
    state: 'open' as const,
    acceptedAt: submittedAt,
    slaMinutes: URGENT_CONTRACT_REVIEW,
  };
  const startedAt = new Date('2026-11-08T12:00+03:00');
  const court = { kind: 'court' as const, nextHearingDate: '2026-12-01', questionMessageId: null };

  it('moves the deadline by the working time of an ended pause and shows no pause', () => {
    // Paused Sunday 12:00 to Monday 08:00: 300 working minutes (Sunday 12:00-17:00) do not count.
    const endedAt = new Date('2026-11-09T08:00+03:00');
    const clock = requestClock(
      { ...open, pauses: [{ ...court, startedAt, endedAt }] },
      calendar,
      new Date('2026-11-09T12:00+03:00'),
    );

    expect(clock?.deadlineAt).toEqual(new Date('2026-11-10T15:00+03:00'));
    expect(clock?.pause).toBeNull();
  });

  it('has no deadline while a pause is open, and reports the pause', () => {
    const clock = requestClock(
      { ...open, pauses: [{ ...court, startedAt, endedAt: null }] },
      calendar,
      new Date('2026-11-09T12:00+03:00'),
    );

    expect(clock?.deadlineAt).toBeNull();
    expect(clock?.pause).toEqual({
      kind: 'court',
      since: startedAt,
      nextHearingDate: '2026-12-01',
    });
  });

  it('reports the question of a requester pause as a pause with no hearing date', () => {
    const clock = requestClock(
      {
        ...open,
        pauses: [
          {
            kind: 'requester',
            startedAt,
            endedAt: null,
            nextHearingDate: null,
            questionMessageId: 'q',
          },
        ],
      },
      calendar,
      startedAt,
    );

    expect(clock?.pause).toEqual({ kind: 'requester', since: startedAt, nextHearingDate: null });
  });
});

describe('requestClock after triage', () => {
  it('shows no clock on a rejected request', () => {
    expect(requestClock({ ...facts, state: 'rejected' }, calendar, submittedAt)).toBeNull();
  });

  it.each(['completed', 'withdrawn'])('shows no clock on a request closed as %s', () => {
    const closed = { ...facts, state: 'closed' as const, acceptedAt: submittedAt, slaMinutes: 60 };

    expect(requestClock(closed, calendar, submittedAt)).toBeNull();
  });
});
