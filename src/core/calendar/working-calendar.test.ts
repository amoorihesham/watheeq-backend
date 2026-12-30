import { describe, expect, it } from 'vitest';
import { addWorkingMinutes } from '../clock-engine/deadline.ts';
import type { BuiltInDay, CalendarDay, ChangedYear } from './calendar-day.ts';
import { toWeekdays, type Weekday } from './working-calendar.ts';

describe('toWeekdays', () => {
  it('keeps the stored names in order', () => {
    expect(toWeekdays(['sunday', 'thursday'])).toEqual(['sunday', 'thursday']);
  });

  it('throws on a name that is not a weekday', () => {
    expect(() => toWeekdays(['sunday', 'Sunday'])).toThrow('Not a weekday: Sunday');
  });
});

const WEEK: Weekday[] = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'];

function holiday(
  repeats: 'once' | 'yearly',
  startDate: string,
  lengthDays: number,
  builtIn: BuiltInDay | null = null,
  changedYears: ChangedYear[] = [],
): CalendarDay {
  return { kind: 'holiday', builtIn, startDate, lengthDays, repeats, changedYears };
}
const once = (startDate: string, lengthDays: number) => holiday('once', startDate, lengthDays);
const yearly = (startDate: string, lengthDays: number) => holiday('yearly', startDate, lengthDays);

/*
 * Every answer was counted by hand. 1 January 2027 is a Friday and 1 January 2028 a Saturday,
 * and the work week is Sunday to Thursday.
 */
describe('a clock across a year without work', () => {
  // The two edges against the walk itself: 5,400 minutes from Sunday 2026-11-08 10:00 in Riyadh.
  // 2,580 are counted before 15 November, so the other 2,820 end on Sunday 2027-11-21 at 10:00.
  const clockAcross = (days: CalendarDay[]) =>
    addWorkingMinutes(new Date('2026-11-08T07:00:00Z'), 5400, {
      timeZone: 'Asia/Riyadh',
      workDays: WEEK,
      workingHours: { start: '08:00', end: '17:00' },
      days,
    });

  it('keeps a deadline on the calendar it passes, 364 days once', () => {
    const days = [once('2026-11-15', 364)];

    expect(clockAcross(days).toISOString()).toBe('2027-11-21T07:00:00.000Z');
  });

  it('has a deadline after 367 days without work, 365 days once', () => {
    const days = [once('2026-11-15', 365)];

    // Sunday 2027-11-14 is the last day of the holiday; 47 hours from Monday the 15th.
    expect(clockAcross(days).toISOString()).toBe('2027-11-22T07:00:00.000Z');
  });
});

/*
 * The walk comes to an end whatever is stored (FR-1.15). Each deadline was counted by hand, from
 * 10:00 in Riyadh: a working day is 9 hours and 1 January 2201 is a Thursday.
 */
describe('a clock across a closure of any length', () => {
  const due = (start: string, hours: number, days: CalendarDay[]) =>
    addWorkingMinutes(new Date(`${start}T10:00+03:00`), hours * 60, {
      timeZone: 'Asia/Riyadh',
      workDays: WEEK,
      workingHours: { start: '08:00', end: '17:00' },
      days,
    }).toISOString();

  // Wed 7h, Thu 9h; Wednesday 2200-12-31 9h; Thursday 2h.
  it('ends a closure one day short of the last date', () => {
    expect(due('2026-12-30', 27, [once('2027-01-01', 63551)])).toBe('2201-01-01T07:00:00.000Z');
  });

  // To 2028-12-31: Wed 7h, Thu 9h; Monday 1 January 2029 9h; Tuesday 2h.
  it('skips two closures that overlap', () => {
    const days = [once('2027-01-01', 400), once('2027-06-01', 580)];

    expect(due('2026-12-30', 27, days)).toBe('2029-01-02T07:00:00.000Z');
  });

  // Wednesday 2200-12-31 is inside the holiday, which stops there; Thursday 08:00 to 10:00.
  it('counts no entry after 2200, also the rest of a period that began in it', () => {
    expect(due('2200-12-31', 2, [yearly('2026-12-30', 4)])).toBe('2201-01-01T07:00:00.000Z');
  });

  // 47 hours are left on 14 November 2026; the first free day is 1 January 2201.
  it('ends when every day of every year is closed', () => {
    const days = [yearly('2026-11-15', 365), yearly('2026-11-14', 1)];

    expect(due('2026-11-08', 90, days)).toBe('2201-01-08T07:00:00.000Z');
  });
});
