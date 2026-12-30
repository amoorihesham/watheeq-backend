import { describe, expect, it } from 'vitest';
import { fr12, fromAnswerKey } from '../../../test/support/answer-key.ts';
import { clockAt } from '../../core/clock-engine/clock.ts';
import {
  type DueEscalation,
  dueEscalations,
  type EscalationLevel,
  hasReached,
} from './escalation-rule.ts';
import type { ClockFacts } from './request-clock.ts';

const HANDLER = 'handler-1';
const GC = 'gc-1';
const MANAGER = 'manager-1';
const MINUTE = 60_000;
const at = (iso: string) => new Date(`${iso}+03:00`);

// Accepted Sunday 2026-11-08 10:00 Riyadh with 1080 working minutes (an urgent contract_review).
// Counted time: Sun 10:00-17:00 = 420, Mon 08:00-17:00 = 540 (960), Tue 08:00-10:00 = 120 (1080).
//   70% = 756 counted minutes = Monday 13:36
//   deadline (100%)           = Tuesday 10:00
//   deadline + one working day (540 more counted minutes) = Wednesday 10:00
const acceptedAt = at('2026-11-08T10:00');
const calendar = fr12;
const ramadanCalendar = fromAnswerKey({
  holidays: [],
  ramadan: [{ from: '2027-02-08', to: '2027-03-08' }],
});
const open: ClockFacts = {
  state: 'open',
  submittedAt: at('2026-11-08T09:00'),
  noticeMinutes: 120,
  acceptedAt,
  slaMinutes: 1080,
  pauses: [],
};
// Submitted Sunday 10:00 with a 120 minute notice: 70% = 84 minutes = 11:24, deadline 12:00.
const waiting: ClockFacts = {
  state: 'waiting_triage',
  submittedAt: at('2026-11-08T10:00'),
  noticeMinutes: 120,
  acceptedAt: null,
  slaMinutes: null,
  pauses: [],
};

function run(
  facts: ClockFacts,
  now: Date,
  options: {
    fired?: EscalationLevel[];
    handlerId?: string | null;
    managerId?: string | null;
    cal?: typeof calendar;
  } = {},
) {
  return dueEscalations({
    facts,
    handlerId: options.handlerId === undefined ? HANDLER : options.handlerId,
    firedLevels: options.fired ?? [],
    calendar: options.cal ?? calendar,
    gcId: GC,
    sectionManagerId: options.managerId ?? null,
    now,
  });
}
const levels = (due: readonly DueEscalation[]) => due.map((d) => d.level);

const atRisk: DueEscalation = {
  level: 'sla_at_risk',
  notify: { recipientId: HANDLER, channels: ['in_app'] },
};
const breached: DueEscalation = {
  level: 'sla_breached',
  notify: { recipientId: GC, channels: ['in_app', 'email'] },
};
const escalated: DueEscalation = {
  level: 'sla_breached_escalated',
  notify: { recipientId: GC, channels: ['in_app', 'email'] },
};

describe('dueEscalations on the SLA clock, each threshold one minute before, at, and after', () => {
  const table: [string, string, DueEscalation[]][] = [
    ['70% minus a minute', '2026-11-09T13:35', []],
    ['70%', '2026-11-09T13:36', [atRisk]],
    ['70% plus a minute', '2026-11-09T13:37', [atRisk]],
    ['deadline minus a minute', '2026-11-10T09:59', [atRisk]],
    // The deadline is the last on-time instant, as clock.status reads it.
    ['the deadline itself', '2026-11-10T10:00', [atRisk]],
    ['deadline plus a minute', '2026-11-10T10:01', [atRisk, breached]],
    ['one working day later minus a minute', '2026-11-11T09:59', [atRisk, breached]],
    ['one working day later', '2026-11-11T10:00', [atRisk, breached, escalated]],
    ['one working day later plus a minute', '2026-11-11T10:01', [atRisk, breached, escalated]],
  ];

  it.each(table)('%s', (_name, now, expected) => {
    expect(run(open, at(now)).due).toEqual(expected);
  });

  it('lists a level only once it has not been fired, keeping threshold order', () => {
    const result = run(open, at('2026-11-11T10:00'), { fired: ['sla_breached'] });

    expect(result.due).toEqual([atRisk, escalated]);
  });

  it('returns nothing when every level is already fired, and no next instant', () => {
    const result = run(open, at('2026-11-12T10:00'), {
      fired: ['sla_at_risk', 'sla_breached', 'sla_breached_escalated'],
    });

    expect(result).toEqual({ due: [], nextDueAt: null });
  });

  it('ignores the notice levels once the request is open', () => {
    const result = run(open, at('2026-11-11T10:00'), { fired: ['notice_at_risk'] });

    expect(levels(result.due)).toEqual(['sla_at_risk', 'sla_breached', 'sla_breached_escalated']);
  });
});

describe('dueEscalations on the notice clock while waiting for triage', () => {
  const noticeAtRisk: DueEscalation = {
    level: 'notice_at_risk',
    notify: { recipientId: GC, channels: ['in_app'] },
  };
  const noticeBreached: DueEscalation = {
    level: 'notice_breached',
    notify: { recipientId: GC, channels: ['in_app', 'email'] },
  };
  const table: [string, string, DueEscalation[]][] = [
    ['70% minus a minute', '2026-11-08T11:23', []],
    ['70%', '2026-11-08T11:24', [noticeAtRisk]],
    ['70% plus a minute', '2026-11-08T11:25', [noticeAtRisk]],
    ['deadline minus a minute', '2026-11-08T11:59', [noticeAtRisk]],
    ['the deadline itself', '2026-11-08T12:00', [noticeAtRisk]],
    ['deadline plus a minute', '2026-11-08T12:01', [noticeAtRisk, noticeBreached]],
    ['a week later: no third level', '2026-11-15T12:01', [noticeAtRisk, noticeBreached]],
  ];

  it.each(table)('%s', (_name, now, expected) => {
    // The handler is null in triage; the GC is the only recipient.
    expect(run(waiting, at(now), { handlerId: null }).due).toEqual(expected);
  });
});

describe('dueEscalations with pauses (FR-6.4, Q1)', () => {
  it('fires nothing while paused at 69%, then fires 70% once the clock has run on', () => {
    // 69% = 745 counted minutes = Monday 13:25.
    const paused = (endedAt: Date | null): ClockFacts => ({
      ...open,
      pauses: [
        {
          kind: 'requester',
          startedAt: at('2026-11-09T13:25'),
          endedAt,
          nextHearingDate: null,
          questionMessageId: 'question-1',
        },
      ],
    });

    const whilePaused = run(paused(null), at('2026-11-10T09:00'));
    expect(whilePaused).toEqual({ due: [], nextDueAt: null });

    // Resumed Tuesday 09:00: 11 more counted minutes reach 756, so 70% is Tuesday 09:11.
    const resumed = paused(at('2026-11-10T09:00'));
    expect(run(resumed, at('2026-11-10T09:10'))).toEqual({
      due: [],
      nextDueAt: at('2026-11-10T09:11'),
    });
    expect(run(resumed, at('2026-11-10T09:11')).due).toEqual([atRisk]);
  });

  it('keeps an overdue request overdue across a pause, and holds the later level until it resumes', () => {
    // Deadline Tuesday 10:00; paused Tuesday 11:00, an hour late (60 of the 540 counted).
    const paused = (endedAt: Date | null): ClockFacts => ({
      ...open,
      pauses: [
        {
          kind: 'court',
          startedAt: at('2026-11-10T11:00'),
          endedAt,
          nextHearingDate: '2026-11-20',
          questionMessageId: null,
        },
      ],
    });
    const fired: EscalationLevel[] = ['sla_at_risk'];

    // Paused and late: the breach alert is due, the next level has no instant while paused.
    const whilePaused = run(paused(null), at('2026-11-10T12:00'), { fired });
    expect(whilePaused).toEqual({ due: [breached], nextDueAt: null });

    // A day later, still paused: nothing new, since a pause moves along no axis.
    expect(
      run(paused(null), at('2026-11-12T12:00'), { fired: [...fired, 'sla_breached'] }),
    ).toEqual({ due: [], nextDueAt: null });

    // Resumed Wednesday 08:00 with 480 counted minutes left of the extra day: Wednesday 16:00.
    const resumed = paused(at('2026-11-11T08:00'));
    const both: EscalationLevel[] = ['sla_at_risk', 'sla_breached'];
    expect(run(resumed, at('2026-11-11T12:00'), { fired: both })).toEqual({
      due: [],
      nextDueAt: at('2026-11-11T16:00'),
    });
    expect(run(resumed, at('2026-11-11T15:59'), { fired: both }).due).toEqual([]);
    expect(run(resumed, at('2026-11-11T16:00'), { fired: both }).due).toEqual([escalated]);
  });
});

describe('dueEscalations across a Ramadan day (FR-1.7)', () => {
  // Accepted Sunday 2027-02-07 10:00; Ramadan 1448 starts Monday 02-08 with hours 10:00 to 16:00.
  // Sun 10:00-17:00 = 420, Mon 10:00-16:00 = 360 (780), Tue 10:00-15:00 = 300 (1080).
  //   70% = 756 = Monday 15:36 (on an ordinary Monday it would be 13:36)
  //   deadline = Tuesday 15:00
  //   one working day (540, the normal day length) later: Tue 15:00-16:00 = 60, Wed 360 (420),
  //   Thu 10:00-12:00 = 120 (540) = Thursday 12:00
  const accepted = at('2027-02-07T10:00');
  const facts: ClockFacts = { ...open, submittedAt: accepted, acceptedAt: accepted };

  it.each([
    ['ordinary-day 70% instant is too early', '2027-02-08T13:36', []],
    ['70% minus a minute', '2027-02-08T15:35', []],
    ['70%', '2027-02-08T15:36', [atRisk]],
    ['deadline plus a minute', '2027-02-09T15:01', [atRisk, breached]],
    ['one working day later minus a minute', '2027-02-11T11:59', [atRisk, breached]],
    ['one working day later', '2027-02-11T12:00', [atRisk, breached, escalated]],
  ] as [string, string, DueEscalation[]][])('%s', (_name, now, expected) => {
    expect(run(facts, at(now), { cal: ramadanCalendar }).due).toEqual(expected);
  });
});

describe('dueEscalations when the GC is the handler (FR-6.7)', () => {
  it('still sends the 70% alert to the GC as handler', () => {
    const result = run(open, at('2026-11-09T13:36'), { handlerId: GC });

    expect(result.due).toEqual([
      { level: 'sla_at_risk', notify: { recipientId: GC, channels: ['in_app'] } },
    ]);
  });

  it('skips both breach levels but lists them, so they are recorded as fired', () => {
    const result = run(open, at('2026-11-11T10:00'), { handlerId: GC, fired: ['sla_at_risk'] });

    expect(result.due).toEqual([
      { level: 'sla_breached', notify: null },
      { level: 'sla_breached_escalated', notify: null },
    ]);
    expect(result.nextDueAt).toBeNull();
  });
});

describe('who is alerted at each level, by handler, stamp, and manager (FR-6.2, FR-6.7, FR-6.8)', () => {
  // `manager` is the current manager of the stamped section: null for no stamp (a section-less
  // handler, an investigation, a deleted section) or for a section with no manager.
  // `expected` is the recipient of each level in order: at risk, breached, escalated; null is
  // "recorded but nobody alerted".
  const table: {
    name: string;
    handler: string;
    manager: string | null;
    expected: [string | null, string | null, string | null];
  }[] = [
    {
      name: 'a stamped section with a manager: the manager at breach, the GC after',
      handler: HANDLER,
      manager: MANAGER,
      expected: [HANDLER, MANAGER, GC],
    },
    {
      name: 'no stamp (section-less handler, deleted section): the GC',
      handler: HANDLER,
      manager: null,
      expected: [HANDLER, GC, GC],
    },
    {
      name: 'an investigation, which is never stamped: the GC even though its handler sits in a section',
      handler: 'handler-in-section',
      manager: null,
      expected: ['handler-in-section', GC, GC],
    },
    {
      name: 'a managerless section: the GC',
      handler: HANDLER,
      manager: null,
      expected: [HANDLER, GC, GC],
    },
    {
      name: 'the manager handles their own work: the GC',
      handler: MANAGER,
      manager: MANAGER,
      expected: [MANAGER, GC, GC],
    },
    {
      name: 'a handler who moved away: the stamp still names the old section, so its manager',
      handler: 'moved-handler',
      manager: MANAGER,
      expected: ['moved-handler', MANAGER, GC],
    },
    {
      name: 'the GC handles it, unstamped: nobody at breach or after',
      handler: GC,
      manager: null,
      expected: [GC, null, null],
    },
    {
      name: 'not reachable (the GC is never stamped, T7/T8), the rule alone: the GC handles it under a stamp, the manager is alerted at breach, nobody after',
      handler: GC,
      manager: MANAGER,
      expected: [GC, MANAGER, null],
    },
  ];

  it.each(table)('$name', ({ handler, manager, expected }) => {
    const result = run(open, at('2026-11-11T10:00'), { handlerId: handler, managerId: manager });

    expect(result.due.map((d) => [d.level, d.notify?.recipientId ?? null])).toEqual([
      ['sla_at_risk', expected[0]],
      ['sla_breached', expected[1]],
      ['sla_breached_escalated', expected[2]],
    ]);
  });

  it('emails the manager at breach as it does the GC', () => {
    const result = run(open, at('2026-11-10T10:01'), {
      managerId: MANAGER,
      fired: ['sla_at_risk'],
    });

    expect(result.due).toEqual([
      { level: 'sla_breached', notify: { recipientId: MANAGER, channels: ['in_app', 'email'] } },
    ]);
  });

  it('never sends the notice levels to a manager', () => {
    const result = run(waiting, at('2026-11-08T12:01'), { handlerId: null, managerId: MANAGER });

    expect(result.due.map((d) => d.notify?.recipientId)).toEqual([GC, GC]);
  });

  it('the GC handling it then reassigned before the last level alerts the GC (phase 6 note a)', () => {
    const fired: EscalationLevel[] = ['sla_at_risk', 'sla_breached'];

    const whileGcHandled = run(open, at('2026-11-10T10:30'), { handlerId: GC, fired });
    const afterReassign = run(open, at('2026-11-11T10:00'), { handlerId: HANDLER, fired });

    expect(whileGcHandled.due).toEqual([]);
    expect(afterReassign.due).toEqual([escalated]);
  });
});

describe('dueEscalations outside a clock', () => {
  it.each(['rejected', 'closed'] as const)('returns nothing for a %s request', (state) => {
    expect(run({ ...open, state }, at('2026-12-01T10:00'))).toEqual({ due: [], nextDueAt: null });
  });

  it('refuses an open request that has no handler to alert at 70%', () => {
    expect(() => run(open, at('2026-11-09T13:36'), { handlerId: null })).toThrow(
      'An open request needs a handler',
    );
  });
});

describe('nextDueAt is the instant the next level fires', () => {
  const closedPause = {
    kind: 'requester' as const,
    startedAt: at('2026-11-09T13:25'),
    endedAt: at('2026-11-10T09:00'),
    nextHearingDate: null,
    questionMessageId: 'question-1',
  };
  const scenarios: [string, ClockFacts, typeof calendar, string | null][] = [
    ['an SLA clock', open, calendar, HANDLER],
    ['an SLA clock with a closed pause', { ...open, pauses: [closedPause] }, calendar, HANDLER],
    [
      'an SLA clock over Ramadan',
      { ...open, submittedAt: at('2027-02-07T10:00'), acceptedAt: at('2027-02-07T10:00') },
      ramadanCalendar,
      HANDLER,
    ],
    ['a notice clock', waiting, calendar, null],
  ];

  it.each(scenarios)(
    '%s: nothing before it, something at it, until none is left',
    (_n, facts, cal, handlerId) => {
      let now = facts.submittedAt;
      const fired: EscalationLevel[] = [];
      let steps = 0;
      for (;;) {
        const { due, nextDueAt } = run(facts, now, { fired, handlerId, cal });
        fired.push(...levels(due));
        if (nextDueAt === null) break;
        expect(nextDueAt.getTime()).toBeGreaterThan(now.getTime());
        const justBefore = new Date(nextDueAt.getTime() - 1);
        expect(run(facts, justBefore, { fired, handlerId, cal }).due).toEqual([]);
        const atInstant = run(facts, nextDueAt, { fired, handlerId, cal }).due;
        expect(atInstant.length).toBeGreaterThan(0);
        now = nextDueAt;
        steps++;
      }
      // Every level of the clock was reached by following nextDueAt alone.
      expect(steps).toBeGreaterThanOrEqual(2);
      expect(fired.length).toBe(facts.state === 'open' ? 3 : 2);
    },
  );
});

describe('the rule and clock.status never disagree', () => {
  it('fires 70% exactly when clockAt reads at risk, and breach exactly when it reads overdue', () => {
    const pauses = [
      { from: at('2026-11-09T13:25'), to: at('2026-11-10T09:00') as Date | null },
      { from: at('2026-11-11T11:00'), to: null },
    ];
    const facts: ClockFacts = {
      ...open,
      pauses: pauses.map((p) => ({
        kind: 'court',
        startedAt: p.from,
        endedAt: p.to,
        nextHearingDate: null,
        questionMessageId: null,
      })),
    };
    for (
      let t = acceptedAt.getTime();
      t < acceptedAt.getTime() + 5 * 24 * 60 * MINUTE;
      t += 7 * MINUTE
    ) {
      const now = new Date(t);
      const reading = clockAt({
        start: acceptedAt,
        durationMinutes: 1080,
        calendar,
        pauses,
        now,
      });
      const due = levels(run(facts, now).due);
      expect(due.includes('sla_at_risk'), `at risk at ${now.toISOString()}`).toBe(
        reading.status !== 'on_track',
      );
      expect(due.includes('sla_breached'), `breached at ${now.toISOString()}`).toBe(
        reading.status === 'overdue',
      );
    }
  });
});

describe('hasReached, each level one minute before, at, and after its instant', () => {
  // [level, now, reached, facts]: at risk and escalated from the instant, breach strictly after it.
  const table: [EscalationLevel, string, boolean, ClockFacts][] = [
    ['sla_at_risk', '2026-11-09T13:35', false, open],
    ['sla_at_risk', '2026-11-09T13:36', true, open],
    ['sla_at_risk', '2026-11-09T13:37', true, open],
    ['sla_breached', '2026-11-10T09:59', false, open],
    ['sla_breached', '2026-11-10T10:00', false, open],
    ['sla_breached', '2026-11-10T10:01', true, open],
    ['sla_breached_escalated', '2026-11-11T09:59', false, open],
    ['sla_breached_escalated', '2026-11-11T10:00', true, open],
    ['sla_breached_escalated', '2026-11-11T10:01', true, open],
    ['notice_at_risk', '2026-11-08T11:23', false, waiting],
    ['notice_at_risk', '2026-11-08T11:24', true, waiting],
    ['notice_at_risk', '2026-11-08T11:25', true, waiting],
    ['notice_breached', '2026-11-08T11:59', false, waiting],
    ['notice_breached', '2026-11-08T12:00', false, waiting],
    ['notice_breached', '2026-11-08T12:01', true, waiting],
  ];

  it.each(table)('%s at %s is %s', (level, now, expected, facts) => {
    expect(hasReached(level, facts, calendar, at(now))).toBe(expected);
  });

  it('is false for a level the clock does not have', () => {
    expect(hasReached('notice_at_risk', open, calendar, at('2026-11-12T10:00'))).toBe(false);
    expect(hasReached('sla_at_risk', waiting, calendar, at('2026-11-12T10:00'))).toBe(false);
  });

  it('is false on a request with no clock', () => {
    const closed = { ...open, state: 'closed' } as ClockFacts;

    expect(hasReached('sla_at_risk', closed, calendar, at('2026-11-12T10:00'))).toBe(false);
  });

  it('is false while an open pause stops the clock before the point', () => {
    const paused: ClockFacts = {
      ...open,
      pauses: [
        {
          kind: 'requester',
          startedAt: at('2026-11-09T12:00'),
          endedAt: null,
          nextHearingDate: null,
          questionMessageId: 'question-1',
        },
      ],
    };

    expect(hasReached('sla_at_risk', paused, calendar, at('2026-11-12T10:00'))).toBe(false);
  });

  it('agrees with dueEscalations at every boundary instant', () => {
    for (const [level, now, , facts] of table) {
      const due = levels(run(facts, at(now)).due).includes(level);
      expect(hasReached(level, facts, calendar, at(now))).toBe(due);
    }
  });
});
