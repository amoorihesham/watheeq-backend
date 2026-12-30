import { describe, expect, it } from 'vitest';
import { gregorianDateOf, hijriDateOf } from './hijri-date.ts';

/**
 * The published Umm al-Qura dates of 1 Ramadan, 1 Shawwal, and 10 Dhu al-Hijjah, from R.H. van
 * Gent, Utrecht University, read 2026-12-30:
 * https://webspace.science.uu.nl/~gent0113/islam/ummalqura_principal.htm
 * A mismatch means Node and the published calendar disagree: report it, never change a date here.
 */
const PUBLISHED = [
  { year: 1447, month: 9, day: 1, date: '2026-02-18' },
  { year: 1447, month: 10, day: 1, date: '2026-03-20' },
  { year: 1447, month: 12, day: 10, date: '2026-05-27' },
  { year: 1448, month: 9, day: 1, date: '2027-02-08' },
  { year: 1448, month: 10, day: 1, date: '2027-03-09' },
  { year: 1448, month: 12, day: 10, date: '2027-05-16' },
  { year: 1449, month: 9, day: 1, date: '2028-01-28' },
  { year: 1449, month: 10, day: 1, date: '2028-02-26' },
  { year: 1449, month: 12, day: 10, date: '2028-05-05' },
  { year: 1450, month: 9, day: 1, date: '2029-01-16' },
  { year: 1450, month: 10, day: 1, date: '2029-02-14' },
  { year: 1450, month: 12, day: 10, date: '2029-04-24' },
];

describe('the Umm al-Qura conversions', () => {
  it.each(PUBLISHED)('$year-$month-$day is $date', ({ date, ...hijri }) => {
    expect(gregorianDateOf(hijri)).toBe(date);
    expect(hijriDateOf(date)).toEqual(hijri);
  });

  it.each([
    // Ramadan 1447 has 30 days.
    { year: 1447, month: 9, day: 30, date: '2026-03-19' },
    // Ramadan 1448 has 29 days, so the 30th is the 29th.
    { year: 1448, month: 9, day: 30, date: '2027-03-08' },
  ])('takes $year, $month, $day to $date', ({ date, ...hijri }) => {
    expect(gregorianDateOf(hijri)).toBe(date);
  });

  it('reads 2027-03-08 as the 29th of Ramadan 1448', () => {
    expect(hijriDateOf('2027-03-08')).toEqual({ year: 1448, month: 9, day: 29 });
  });

  it('goes there and back from 1970 to 2200: the estimate never misses, official or not', () => {
    const failures: string[] = [];
    let tried = 0;
    for (let d = Date.UTC(1970, 0, 1); d <= Date.UTC(2200, 11, 31); d += 86_400_000) {
      const date = new Date(d).toISOString().slice(0, 10);
      tried++;
      if (gregorianDateOf(hijriDateOf(date)) !== date) failures.push(date);
    }
    expect(tried).toBe(84_371);
    expect(failures).toEqual([]);
  });
});
