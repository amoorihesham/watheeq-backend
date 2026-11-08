import { describe, expect, it } from 'vitest';
import type { WorkingCalendar } from '../calendar/working-calendar.ts';
import { addWorkingMinutes, workingDaysToMinutes } from './deadline.ts';
import { type Calendar, nfr7Cases } from './nfr7-cases.ts';

/** The FR-1.2 calendar with the answer key's holidays and Ramadan ranges (its rules 1 and 2). */
function fromAnswerKey(calendar: Calendar): WorkingCalendar {
  return {
    timeZone: 'Asia/Riyadh',
    workDays: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'],
    workingHours: { start: '08:00', end: '17:00' },
    days: [
      ...calendar.holidays.map((date) => ({
        kind: 'holiday' as const,
        startDate: date,
        endDate: date,
      })),
      ...calendar.ramadan.map((r) => ({
        kind: 'ramadan' as const,
        startDate: r.from,
        endDate: r.to,
        hours: { start: '10:00', end: '16:00' },
      })),
    ],
  };
}

const fr12 = fromAnswerKey({ holidays: [], ramadan: [] });

describe('addWorkingMinutes against the NFR-7 answer key', () => {
  const casesWithoutPauses = nfr7Cases.filter((c) => c.pauses.length === 0);

  it('covers at least 20 cases', () => {
    expect(casesWithoutPauses.length).toBeGreaterThanOrEqual(20);
  });

  it.each(casesWithoutPauses)('$id: $covers', (c) => {
    const deadline = addWorkingMinutes(
      new Date(c.start),
      c.durationMinutes,
      fromAnswerKey(c.calendar),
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

  it('a calendar whose every day is a holiday', () => {
    const allHoliday: WorkingCalendar = {
      ...fr12,
      days: [{ kind: 'holiday', startDate: '2026-01-01', endDate: '2030-12-31' }],
    };
    expect(() => addWorkingMinutes(start, 60, allHoliday)).toThrow(/no working day/);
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
