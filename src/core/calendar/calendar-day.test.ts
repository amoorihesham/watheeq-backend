import { describe, expect, it } from 'vitest';
import {
  type CalendarDay,
  type ChangedYear,
  expectedPeriod,
  periodInYear,
  periodsTouching,
} from './calendar-day.ts';

type Repeats = CalendarDay['repeats'];
type Period = [first: string, last: string, repeatYear: number | null, changed?: 'changed'];

const holiday = (
  startDate: string,
  lengthDays: number,
  repeats: Repeats,
  changedYears: ChangedYear[] = [],
): CalendarDay => ({
  kind: 'holiday',
  builtIn: null,
  startDate,
  lengthDays,
  repeats,
  changedYears,
});

const eid = (
  startDate: string,
  lengthDays: number,
  repeats: Repeats = 'yearly',
  changedYears: ChangedYear[] = [],
): CalendarDay => ({
  ...holiday(startDate, lengthDays, repeats, changedYears),
  builtIn: 'eid_al_fitr',
});

const ramadan: CalendarDay = {
  kind: 'seasonal_hours',
  builtIn: 'ramadan',
  startDate: '2027-02-08',
  lengthDays: 30,
  repeats: 'yearly',
  changedYears: [],
  hours: { start: '10:00', end: '16:00' },
};

const periodsOf = (periods: Period[]) =>
  periods.map(([startDate, endDate, repeatYear, changed]) => ({
    repeatYear,
    startDate,
    endDate,
    changed: changed === 'changed',
  }));

const newYear = holiday('2026-12-30', 4, 'once');
const yearlyNewYear = holiday('2026-12-30', 4, 'yearly');
const anniversary = holiday('2027-02-20', 1, 'yearly');
const leap = holiday('2028-02-29', 1, 'yearly');
const winter = holiday('2026-11-01', 120, 'yearly');

describe('periodsTouching', () => {
  it.each<[string, CalendarDay, number, Period[]]>([
    ['once, in its first year', newYear, 2026, [['2026-12-30', '2027-01-02', null]]],
    ['once, in its second year', newYear, 2027, [['2026-12-30', '2027-01-02', null]]],
    ['once, the year before', newYear, 2025, []],
    ['once, the year after', newYear, 2028, []],
    ['yearly, before the first year', anniversary, 2026, []],
    ['yearly, the first year', anniversary, 2027, [['2027-02-20', '2027-02-20', 2027]]],
    ['yearly, a later year', anniversary, 2040, [['2040-02-20', '2040-02-20', 2040]]],
    ['across New Year, the first year', yearlyNewYear, 2026, [['2026-12-30', '2027-01-02', 2026]]],
    [
      'across New Year, twice in one year',
      yearlyNewYear,
      2027,
      [
        ['2026-12-30', '2027-01-02', 2026],
        ['2027-12-30', '2028-01-02', 2027],
      ],
    ],
    ['29 February in 2029', leap, 2029, [['2029-02-28', '2029-02-28', 2029]]],
    ['29 February in 2032', leap, 2032, [['2032-02-29', '2032-02-29', 2032]]],
    ['29 February in 2100', leap, 2100, [['2100-02-28', '2100-02-28', 2100]]],
    [
      '120 days across New Year',
      winter,
      2028,
      [
        ['2027-11-01', '2028-02-28', 2027],
        ['2028-11-01', '2029-02-28', 2028],
      ],
    ],
    ['an Eid before the first year', eid('2027-03-09', 4), 2026, []],
    ['an Eid in 2027', eid('2027-03-09', 4), 2027, [['2027-03-09', '2027-03-12', 1448]]],
    ['an Eid in 2028', eid('2027-03-09', 4), 2028, [['2028-02-26', '2028-02-29', 1449]]],
    ['an Eid in 2029', eid('2027-03-09', 4), 2029, [['2029-02-14', '2029-02-17', 1450]]],
    [
      'an Eid al-Adha in 2028',
      { ...holiday('2027-05-16', 4, 'yearly'), builtIn: 'eid_al_adha' },
      2028,
      [['2028-05-05', '2028-05-08', 1449]],
    ],
    ['Ramadan in 2028', ramadan, 2028, [['2028-01-28', '2028-02-26', 1449]]],
    ['from 29 Ramadan', eid('2027-03-08', 5), 2028, [['2028-02-25', '2028-02-29', 1449]]],
    [
      'from 30 Ramadan into a 29-day one',
      eid('2026-03-19', 1),
      2027,
      [['2027-03-08', '2027-03-08', 1448]],
    ],
    ['an Eid once, the year after', eid('2027-03-09', 4, 'once'), 2028, []],
  ])('%s', (_, day, year, periods) => {
    expect(periodsTouching(day, year)).toEqual(periodsOf(periods));
  });

  // 1,096 days from 2027-01-01 end on 2029-12-31.
  it.each<[number, Period[]]>([
    [2026, []],
    [2027, [['2027-01-01', '2029-12-31', null]]],
    [2028, [['2027-01-01', '2029-12-31', null]]],
    [2029, [['2027-01-01', '2029-12-31', null]]],
    [2030, []],
  ])('gives a once entry of three years whole in %i', (year, periods) => {
    expect(periodsTouching(holiday('2027-01-01', 1096, 'once'), year)).toEqual(periodsOf(periods));
  });

  it.each<[string, CalendarDay, number, Period[]]>([
    [
      "twice in 2033, by Node's table",
      eid('2027-03-09', 4),
      2033,
      [
        ['2033-01-03', '2033-01-06', 1454],
        ['2033-12-23', '2033-12-26', 1455],
      ],
    ],
    [
      "Ramadan twice in 2030, by Node's table",
      ramadan,
      2030,
      [
        ['2030-01-05', '2030-02-03', 1451],
        ['2030-12-26', '2031-01-24', 1452],
      ],
    ],
  ])('not published: %s', (_, day, year, periods) => {
    expect(periodsTouching(day, year)).toEqual(periodsOf(periods));
  });

  const moved = holiday('2027-02-20', 1, 'yearly', [
    { repeatYear: 2028, startDate: '2028-02-22', lengthDays: 2 },
  ]);
  const movedForward = holiday('2027-12-30', 1, 'yearly', [
    { repeatYear: 2028, startDate: '2029-01-02', lengthDays: 1 },
  ]);
  const movedBack = holiday('2027-01-02', 1, 'yearly', [
    { repeatYear: 2028, startDate: '2027-12-31', lengthDays: 1 },
  ]);
  const movedAhead = holiday('2027-02-20', 1, 'yearly', [
    { repeatYear: 2030, startDate: '2029-01-05', lengthDays: 1 },
  ]);
  const movedEid = eid('2027-03-09', 4, 'yearly', [
    { repeatYear: 1448, startDate: '2027-03-10', lengthDays: 4 },
  ]);
  const tooEarly = holiday('2027-02-20', 1, 'yearly', [
    { repeatYear: 2026, startDate: '2026-02-20', lengthDays: 1 },
  ]);

  it.each<[string, CalendarDay, number, Period[]]>([
    ['the changed year', moved, 2028, [['2028-02-22', '2028-02-23', 2028, 'changed']]],
    ['the year after a change', moved, 2029, [['2029-02-20', '2029-02-20', 2029]]],
    ['moved out of its year', movedForward, 2028, []],
    [
      'moved into the next year',
      movedForward,
      2029,
      [
        ['2029-01-02', '2029-01-02', 2028, 'changed'],
        ['2029-12-30', '2029-12-30', 2029],
      ],
    ],
    [
      'moved into the year before',
      movedBack,
      2027,
      [
        ['2027-01-02', '2027-01-02', 2027],
        ['2027-12-31', '2027-12-31', 2028, 'changed'],
      ],
    ],
    ['the year it was moved out of', movedBack, 2028, []],
    [
      "a later year moved ahead of this year's",
      movedAhead,
      2029,
      [
        ['2029-01-05', '2029-01-05', 2030, 'changed'],
        ['2029-02-20', '2029-02-20', 2029],
      ],
    ],
    ['a changed Eid', movedEid, 2027, [['2027-03-10', '2027-03-13', 1448, 'changed']]],
    ['the Eid after a changed one', movedEid, 2028, [['2028-02-26', '2028-02-29', 1449]]],
    ['a change before the first year', tooEarly, 2026, []],
  ])('with a changed year: %s', (_, day, year, periods) => {
    expect(periodsTouching(day, year)).toEqual(periodsOf(periods));
  });
});

describe('one named year of an entry', () => {
  const moved: ChangedYear = { repeatYear: 1448, startDate: '2027-03-10', lengthDays: 4 };
  const yearly = eid('2027-03-09', 4);
  const changed = eid('2027-03-09', 4, 'yearly', [moved]);
  const byTheRule = (repeatYear: number, startDate: string, endDate: string) => ({
    repeatYear,
    startDate,
    endDate,
    changed: false,
  });

  it.each([
    [1447, '2026-03-20', '2026-03-23'],
    [1448, '2027-03-09', '2027-03-12'],
    [1449, '2028-02-26', '2028-02-29'],
  ])('expects %i by the rule alone, started or not, changed or not', (year, start, end) => {
    expect(expectedPeriod(yearly, year)).toEqual(byTheRule(year, start, end));
    expect(expectedPeriod(changed, year)).toEqual(byTheRule(year, start, end));
  });

  it('gives the changed period of a changed year and the rule for every other', () => {
    expect(periodInYear(changed, 1448)).toEqual({
      repeatYear: 1448,
      startDate: '2027-03-10',
      endDate: '2027-03-13',
      changed: true,
    });
    expect(periodInYear(changed, 1449)).toEqual(byTheRule(1449, '2028-02-26', '2028-02-29'));
  });

  it('has no year before the first, and no year of a one-time entry', () => {
    expect(periodInYear(changed, 1447)).toBeNull();
    expect(periodInYear(eid('2027-03-09', 4, 'once'), 1448)).toBeNull();
  });
});
