import { describe, expect, it } from 'vitest';
import { fr12, fromAnswerKey, pausesOf } from '../../../test/support/answer-key.ts';
import { type ClockInput, clockAt } from './clock.ts';
import { nfr7Cases } from './nfr7-cases.ts';

const riyadh = (time: string) => new Date(`${time}+03:00`);

/** Q1 of the answer key: an urgent notice of 2 hours from Sun 2026-11-08 10:00. */
const q1 = { start: riyadh('2026-11-08T10:00'), durationMinutes: 120, calendar: fr12, pauses: [] };
const at = (input: Omit<ClockInput, 'now'>, time: string) =>
  clockAt({ ...input, now: riyadh(time) });

describe('clockAt at the deadline of every NFR-7 case', () => {
  it.each(nfr7Cases)('$id: elapsed equals the duration, and it is not yet late', (c) => {
    const reading = clockAt({
      start: new Date(c.start),
      durationMinutes: c.durationMinutes,
      calendar: fromAnswerKey(c.calendar),
      pauses: pausesOf(c),
      now: new Date(c.expectedDeadline),
    });
    expect(reading).toEqual({
      deadlineAt: new Date(c.expectedDeadline),
      remainingWorkingMinutes: 0,
      elapsedFraction: 1,
      status: 'at_risk',
    });
  });
});

describe('clockAt status', () => {
  it('is on_track before 70% and at_risk from exactly 70%', () => {
    expect(at(q1, '2026-11-08T11:23')).toMatchObject({
      remainingWorkingMinutes: 37,
      status: 'on_track',
    });
    expect(at(q1, '2026-11-08T11:24')).toMatchObject({
      remainingWorkingMinutes: 36,
      elapsedFraction: 0.7,
      status: 'at_risk',
    });
  });

  it('is overdue one working minute after the deadline, with negative minutes', () => {
    expect(at(q1, '2026-11-08T12:01')).toEqual({
      deadlineAt: riyadh('2026-11-08T12:00'),
      remainingWorkingMinutes: -1,
      elapsedFraction: 121 / 120,
      status: 'overdue',
    });
  });

  it('is overdue overnight after a deadline at closing, though no working time passed', () => {
    // Q3: Sun 15:00 + 2h runs out at 17:00 closing.
    const q3 = { ...q1, start: riyadh('2026-11-08T15:00') };
    expect(at(q3, '2026-11-08T20:00')).toMatchObject({
      remainingWorkingMinutes: 0,
      elapsedFraction: 1,
      status: 'overdue',
    });
  });

  it('counts nothing before a start outside working hours', () => {
    // Q7: Sun 06:30, counting starts at 08:00.
    const q7 = { ...q1, start: riyadh('2026-11-15T06:30') };
    expect(at(q7, '2026-11-15T07:59')).toEqual({
      deadlineAt: riyadh('2026-11-15T10:00'),
      remainingWorkingMinutes: 120,
      elapsedFraction: 0,
      status: 'on_track',
    });
  });

  it('rounds a part minute up, so it shows 0 only at the deadline', () => {
    expect(at(q1, '2026-11-08T10:00:30').remainingWorkingMinutes).toBe(120);
    expect(at(q1, '2026-11-08T11:59:30').remainingWorkingMinutes).toBe(1);
  });
});

describe('clockAt with pauses', () => {
  it('has no deadline while a pause is open, and stops counting at the pause', () => {
    const paused = { ...q1, pauses: [{ from: riyadh('2026-11-08T11:00'), to: null }] };
    expect(at(paused, '2026-11-10T15:00')).toEqual({
      deadlineAt: null,
      remainingWorkingMinutes: 60,
      elapsedFraction: 0.5,
      status: 'on_track',
    });
  });

  it('stays on_track while paused at 69%, and turns at_risk once running crosses 70% (FR-6.4)', () => {
    const hundred = { ...q1, durationMinutes: 100 };
    const open = { ...hundred, pauses: [{ from: riyadh('2026-11-08T11:09'), to: null }] };
    expect(at(open, '2026-11-12T16:00')).toMatchObject({
      elapsedFraction: 0.69,
      status: 'on_track',
    });

    const resumed = {
      ...hundred,
      pauses: [{ from: riyadh('2026-11-08T11:09'), to: riyadh('2026-11-09T09:00') }],
    };
    expect(at(resumed, '2026-11-09T09:00')).toMatchObject({ status: 'on_track' });
    expect(at(resumed, '2026-11-09T09:01')).toMatchObject({
      deadlineAt: riyadh('2026-11-09T09:31'),
      elapsedFraction: 0.7,
      status: 'at_risk',
    });
  });

  it('stays overdue when paused after the deadline passed', () => {
    const late = { ...q1, pauses: [{ from: riyadh('2026-11-08T13:00'), to: null }] };
    expect(at(late, '2026-11-09T10:00')).toEqual({
      deadlineAt: null,
      remainingWorkingMinutes: -60,
      elapsedFraction: 1.5,
      status: 'overdue',
    });
  });

  it('reads pauses in any order', () => {
    const q21 = nfr7Cases.find((c) => c.id === 'Q21');
    if (!q21) throw new Error('Q21 is missing from the answer key');
    const input = {
      start: new Date(q21.start),
      durationMinutes: q21.durationMinutes,
      calendar: fromAnswerKey(q21.calendar),
      pauses: pausesOf(q21).reverse(),
    };
    expect(at(input, '2026-11-09T12:00').deadlineAt).toEqual(new Date(q21.expectedDeadline));
  });
});
