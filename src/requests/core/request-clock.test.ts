import { describe, expect, it } from 'vitest';
import { defaultCalendar } from '../../organization/core/default-calendar.ts';
import { requestClock } from './request-clock.ts';

// Sunday 2026-11-08 10:00 Riyadh, an urgent request with a 2-hour notice.
const submittedAt = new Date('2026-11-08T07:00:00Z');
const calendar = defaultCalendar(submittedAt);
const facts = { state: 'waiting_triage' as const, submittedAt, noticeMinutes: 120 };

describe('requestClock', () => {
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

    expect(clock.status).toBe('overdue');
    expect(clock.remainingWorkingMinutes).toBe(-1);
  });

  it('moves with the calendar it is given, not the one at submission', () => {
    const holiday = { kind: 'holiday' as const, startDate: '2026-11-08', endDate: '2026-11-08' };
    const clock = requestClock(
      facts,
      { ...calendar, days: [...calendar.days, holiday] },
      submittedAt,
    );

    // Monday opens at 08:00 Riyadh (05:00Z), so two working hours end at 10:00 Riyadh.
    expect(clock.deadlineAt).toEqual(new Date('2026-11-09T07:00:00Z'));
  });

  it('refuses a state whose clock is not defined yet', () => {
    expect(() => requestClock({ ...facts, state: 'open' }, calendar, submittedAt)).toThrow(
      'No clock is defined yet for a request in state open',
    );
  });
});
