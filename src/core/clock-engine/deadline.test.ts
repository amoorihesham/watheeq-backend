import { describe, expect, it } from 'vitest';
import { fr12, fromAnswerKey, pausesOf } from '../../../test/support/answer-key.ts';
import type { WorkingCalendar } from '../calendar/working-calendar.ts';
import { addWorkingMinutes, workingDaysToMinutes } from './deadline.ts';
import { nfr7Cases } from './nfr7-cases.ts';

describe('addWorkingMinutes against the NFR-7 answer key', () => {
  it('covers at least 20 cases, some with pauses', () => {
    expect(nfr7Cases.length).toBeGreaterThanOrEqual(20);
    expect(nfr7Cases.some((c) => c.pauses.length > 0)).toBe(true);
  });

  it.each(nfr7Cases)('$id: $covers', (c) => {
    const deadline = addWorkingMinutes(
      new Date(c.start),
      c.durationMinutes,
      fromAnswerKey(c.calendar),
      pausesOf(c),
    );
    expect(deadline.toISOString()).toBe(new Date(c.expectedDeadline).toISOString());
  });
});

describe('workingDaysToMinutes', () => {
  it('counts a working day at the normal day length, 540 minutes for 08:00 to 17:00', () => {
    expect(workingDaysToMinutes(1, fr12)).toBe(540);
    expect(workingDaysToMinutes(5, fr12)).toBe(2700);
  });

  it('ignores Ramadan hours, so Ramadan never shortens working time (FR-1.7)', () => {
    const inRamadan = fromAnswerKey({
      holidays: [],
      ramadan: [{ from: '2026-01-01', to: '2026-12-31' }],
    });
    expect(workingDaysToMinutes(2, inRamadan)).toBe(1080);
  });
});

describe('addWorkingMinutes refuses what cannot be a clock', () => {
  const start = new Date('2026-11-08T10:00+03:00');

  it.each([0, -60, 1.5, Number.NaN])('a duration of %s minutes', (minutes) => {
    expect(() => addWorkingMinutes(start, minutes, fr12)).toThrow(/positive whole number/);
  });

  it('a calendar with no work days', () => {
    expect(() => addWorkingMinutes(start, 60, { ...fr12, workDays: [] })).toThrow(/no work days/);
  });

  it('counts on after the 1,826 days of a holiday that covers five years', () => {
    const allHoliday: WorkingCalendar = {
      ...fr12,
      days: [
        {
          kind: 'holiday',
          builtIn: null,
          startDate: '2026-01-01',
          lengthDays: 1826,
          repeats: 'once',
          changedYears: [],
        },
      ],
    };
    // To 2030-12-31; Wednesday 1 January 2031 works.
    expect(addWorkingMinutes(start, 60, allHoliday).toISOString()).toBe('2031-01-01T06:00:00.000Z');
  });
});

describe("addWorkingMinutes on New Year's night", () => {
  it("takes the year from the zone's date: a holiday on 1 January counts at 01:00 local", () => {
    const newYearsDay: WorkingCalendar = {
      ...fr12,
      days: [
        {
          kind: 'holiday',
          builtIn: null,
          startDate: '2029-01-01',
          lengthDays: 1,
          repeats: 'once',
          changedYears: [],
        },
      ],
    };
    // 22:00Z on 31 December is 01:00 on Monday 1 January in Riyadh, the holiday, so the hour is
    // Tuesday 08:00 to 09:00.
    const deadline = addWorkingMinutes(new Date('2028-12-31T22:00Z'), 60, newYearsDay);
    expect(deadline.toISOString()).toBe(new Date('2029-01-02T09:00+03:00').toISOString());
  });
});

describe('addWorkingMinutes in a zone with daylight saving', () => {
  // Europe/London moves from +00:00 to +01:00 on Sun 2026-03-29 at 01:00 UTC.
  const london: WorkingCalendar = {
    timeZone: 'Europe/London',
    workDays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
    workingHours: { start: '09:00', end: '17:00' },
    days: [],
  };

  it('opens at 09:00 local time on both sides of the change', () => {
    // Fri 16:00 GMT + 2h: 1h on Friday, then Mon 09:00-10:00 BST.
    const deadline = addWorkingMinutes(new Date('2026-03-27T16:00Z'), 120, london);
    expect(deadline.toISOString()).toBe('2026-03-30T09:00:00.000Z');
  });
});
