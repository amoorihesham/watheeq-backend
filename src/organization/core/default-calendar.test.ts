import { describe, expect, it } from 'vitest';
import { periodsTouching } from '../../core/calendar/calendar-day.ts';
import { calendar2026 } from '../../core/clock-engine/nfr7-cases.ts';
import { defaultCalendar } from './default-calendar.ts';

/** Every date from the first to the last, so ranges compare with the answer key's single days. */
function datesOf(first: string, last: string): string[] {
  const length = (Date.parse(last) - Date.parse(first)) / 86_400_000 + 1;
  return Array.from({ length }, (_, i) =>
    new Date(Date.parse(first) + i * 86_400_000).toISOString().slice(0, 10),
  );
}

describe('defaultCalendar', () => {
  it('has the FR-1.2 time zone, work week, and working hours', () => {
    const calendar = defaultCalendar(new Date('2026-11-08T07:00:00Z'));
    expect(calendar.timeZone).toBe('Asia/Riyadh');
    expect(calendar.workDays).toEqual(['sunday', 'monday', 'tuesday', 'wednesday', 'thursday']);
    expect(calendar.workingHours).toEqual({ start: '08:00', end: '17:00' });
  });

  it('gives the Ramadan and holidays of 2026 that the answer key wrote by hand', () => {
    // 2026-01-01 is in 1447.
    const days = defaultCalendar(new Date('2026-01-01T12:00:00Z')).days;
    const periods = days.flatMap((day) =>
      periodsTouching(day, 2026).map((period) => ({ day, ...period })),
    );

    const ramadan = periods.filter((p) => p.day.builtIn === 'ramadan');
    expect(ramadan.map((p) => ({ from: p.startDate, to: p.endDate }))).toEqual(
      calendar2026.ramadan,
    );
    const holidays2026 = periods
      .filter((p) => p.day.kind === 'holiday')
      .flatMap((p) => datesOf(p.startDate, p.endDate))
      .sort();
    expect(holidays2026).toEqual(calendar2026.holidays);
  });

  it('has the five built-in entries, yearly, at the demo instant', () => {
    // Sunday 2026-11-08 is 28 Jumada al-Awwal 1448. Pinned values: a change in Node's ICU data
    // shows up here.
    const yearly = { repeats: 'yearly', changedYears: [] };
    expect(defaultCalendar(new Date('2026-11-08T07:00:00Z')).days).toEqual([
      {
        kind: 'holiday',
        builtIn: 'national_day',
        nameAr: 'اليوم الوطني',
        nameEn: 'National Day',
        startDate: '2026-09-23',
        lengthDays: 1,
        ...yearly,
      },
      {
        kind: 'seasonal_hours',
        builtIn: 'ramadan',
        nameAr: 'رمضان',
        nameEn: 'Ramadan',
        startDate: '2027-02-08',
        lengthDays: 30,
        ...yearly,
        hours: { start: '10:00', end: '16:00' },
      },
      {
        kind: 'holiday',
        builtIn: 'founding_day',
        nameAr: 'يوم التأسيس',
        nameEn: 'Founding Day',
        startDate: '2027-02-22',
        lengthDays: 1,
        ...yearly,
      },
      {
        kind: 'holiday',
        builtIn: 'eid_al_fitr',
        nameAr: 'عيد الفطر',
        nameEn: 'Eid al-Fitr',
        startDate: '2027-03-09',
        lengthDays: 4,
        ...yearly,
      },
      {
        kind: 'holiday',
        builtIn: 'eid_al_adha',
        nameAr: 'عيد الأضحى',
        nameEn: 'Eid al-Adha',
        startDate: '2027-05-16',
        lengthDays: 4,
        ...yearly,
      },
    ]);
  });

  const firstDates = (instant: string) =>
    defaultCalendar(new Date(instant)).days.map((d) => [d.builtIn, d.startDate]);

  it('starts in 1447 for a tenant created in 1447', () => {
    expect(firstDates('2026-01-01T12:00:00Z')).toEqual([
      ['national_day', '2025-09-23'],
      ['ramadan', '2026-02-18'],
      ['founding_day', '2026-02-22'],
      ['eid_al_fitr', '2026-03-20'],
      ['eid_al_adha', '2026-05-27'],
    ]);
  });

  it('reads the date in Riyadh, not UTC: 23:30Z on the last day of 1447 is already 1448', () => {
    // 2026-06-15 23:30Z is 2026-06-16 02:30 in Riyadh, which is 1 Muharram 1448.
    expect(firstDates('2026-06-15T23:30:00Z')).toEqual([
      ['national_day', '2026-09-23'],
      ['ramadan', '2027-02-08'],
      ['founding_day', '2027-02-22'],
      ['eid_al_fitr', '2027-03-09'],
      ['eid_al_adha', '2027-05-16'],
    ]);
  });
});
