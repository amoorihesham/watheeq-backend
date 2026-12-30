import { describe, expect, it } from 'vitest';
import { addWorkingMinutes } from '../clock-engine/deadline.ts';
import type { BuiltInDay, CalendarDay, ChangedYear } from './calendar-day.ts';
import { hasWorkLeft, toWeekdays, type Weekday } from './working-calendar.ts';

describe('toWeekdays', () => {
  it('keeps the stored names in order', () => {
    expect(toWeekdays(['sunday', 'thursday'])).toEqual(['sunday', 'thursday']);
  });

  it('throws on a name that is not a weekday', () => {
    expect(() => toWeekdays(['sunday', 'Sunday'])).toThrow('Not a weekday: Sunday');
  });
});

const WEEK: Weekday[] = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'];
const ALL_SEVEN: Weekday[] = [...WEEK, 'friday', 'saturday'];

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
const eidAlFitr = (lengthDays: number) =>
  holiday('yearly', '2027-03-09', lengthDays, 'eid_al_fitr');
const season = (
  startDate: string,
  lengthDays: number,
  builtIn: BuiltInDay | null = null,
): CalendarDay => ({
  kind: 'seasonal_hours',
  builtIn,
  startDate,
  lengthDays,
  repeats: 'yearly',
  changedYears: [],
  hours: { start: '10:00', end: '16:00' },
});

/*
 * Every answer was counted by hand. 1 January 2027 is a Friday and 1 January 2028 a Saturday,
 * and the work week is Sunday to Thursday unless a row says otherwise.
 */
describe('hasWorkLeft', () => {
  const table: { name: string; days: CalendarDay[]; workDays?: Weekday[]; left: boolean }[] = [
    { name: 'no holiday', days: [], left: true },
    // Works on Sunday the 8th and on Wednesday 10 November 2027: 366 days off.
    { name: '366 days once from a Monday', days: [once('2026-11-09', 366)], left: true },
    // To Saturday 2027-11-13, with the Friday and Saturday before it: 366.
    { name: '364 days once from a Sunday', days: [once('2026-11-15', 364)], left: true },
    // To Sunday 2027-11-14: 367.
    { name: '365 days once from a Sunday', days: [once('2026-11-15', 365)], left: false },
    // Side by side, to 2027-11-13: 366.
    {
      name: 'two holidays side by side, 366',
      days: [once('2026-11-15', 182), once('2027-05-16', 182)],
      left: true,
    },
    {
      name: 'two holidays side by side, 367',
      days: [once('2026-11-15', 182), once('2027-05-16', 183)],
      left: false,
    },
    // Sunday 2027-05-16 works between them.
    {
      name: 'two holidays with one working day between them',
      days: [once('2026-11-15', 182), once('2027-05-17', 200)],
      left: true,
    },
    // The short one inside the first changes nothing: 367.
    {
      name: 'a short holiday inside a long one, then a third',
      days: [once('2026-11-15', 300), once('2026-12-01', 10), once('2027-05-16', 183)],
      left: false,
    },
    // Free only on 31 December of leap years.
    { name: 'yearly, 365 days', days: [yearly('2027-01-01', 365)], left: false },
    // Five free days a year always hold a work day.
    { name: 'yearly, 360 days', days: [yearly('2027-01-01', 360)], left: true },
    // Works Monday 2027-12-27, then not before Monday 2029-12-31.
    {
      name: 'yearly, 360 days, Monday the only work day',
      days: [yearly('2027-01-01', 360)],
      workDays: ['monday'],
      left: false,
    },
    // The two fill a common year.
    {
      name: 'two yearly holidays that fill the year',
      days: [yearly('2027-01-01', 180), yearly('2027-06-30', 185)],
      left: false,
    },
    { name: 'Eid al-Fitr of 353 days', days: [eidAlFitr(353)], left: false },
    { name: 'yearly, 340 days', days: [yearly('2027-01-01', 340)], left: true },
    {
      name: '340 days and Eid al-Fitr of 4',
      days: [yearly('2027-01-01', 340), eidAlFitr(4)],
      left: true,
    },
    // First in 2034: Tuesday 2034-12-12 to Sunday 2035-12-30, 384 days.
    {
      name: '340 days and Eid al-Fitr of 30, which meet years later',
      days: [yearly('2027-01-01', 340), eidAlFitr(30)],
      left: false,
    },
    // The changed year and the 100 days of 2051 follow each other: 466.
    {
      name: 'a changed year far away that meets the next year',
      days: [
        holiday('yearly', '2027-01-01', 100, null, [
          { repeatYear: 2050, startDate: '2050-01-01', lengthDays: 365 },
        ]),
      ],
      left: false,
    },
    // The far end: 2200-12-31, all of 2201, and 2202-01-01 are 367 days.
    {
      name: 'the last date a holiday can start on, run into 2202',
      days: [once('2200-12-31', 366), yearly('2027-01-01', 1)],
      workDays: ALL_SEVEN,
      left: false,
    },
    // 2200-01-01 to 2201-07-19 is 565 days; without the 200 days of 2201 it is 365.
    {
      name: 'a run that begins in 2200 and ends in 2201',
      days: [once('2200-07-01', 184), yearly('2199-01-01', 200)],
      workDays: ALL_SEVEN,
      left: false,
    },
    { name: 'yearly seasonal hours of 365 days', days: [season('2027-01-01', 365)], left: true },
    {
      name: 'Ramadan and the four built-in holidays',
      days: [
        season('2027-02-08', 30, 'ramadan'),
        holiday('yearly', '2027-02-22', 1, 'founding_day'),
        eidAlFitr(4),
        holiday('yearly', '2027-05-16', 4, 'eid_al_adha'),
        holiday('yearly', '2027-09-23', 1, 'national_day'),
      ],
      left: true,
    },
  ];

  it.each(table)('$name: $left', ({ days, workDays = WEEK, left }) => {
    expect(hasWorkLeft({ workDays, days })).toBe(left);
  });

  it('gives the same answer in either order', () => {
    const [first, second] = [once('2026-11-15', 182), once('2027-05-16', 183)];

    expect(hasWorkLeft({ workDays: WEEK, days: [second, first] })).toBe(false);
  });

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
    expect(hasWorkLeft({ workDays: WEEK, days })).toBe(true);
  });

  it('refuses the calendar the walk gives up on, 365 days once', () => {
    const days = [once('2026-11-15', 365)];

    expect(() => clockAcross(days)).toThrow('no working day for 366 days');
    expect(hasWorkLeft({ workDays: WEEK, days })).toBe(false);
  });
});
