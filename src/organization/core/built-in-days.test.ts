import { describe, expect, it } from 'vitest';
import { BUILT_IN_DAYS, lastDayOf, periodsTouching } from '../../core/calendar/calendar-day.ts';
import { calendar2026 } from '../../core/clock-engine/nfr7-cases.ts';
import { builtInEntry, suggestedEntry } from './built-in-days.ts';
import { checkCalendarDay } from './calendar-rules.ts';

/** Every date is typed by hand; those of 2026 to 2028 are the published Umm al-Qura ones. */
const AT_PINNED = '2026-11-08';
const allAt = (today: string) => BUILT_IN_DAYS.map((builtIn) => suggestedEntry(builtIn, today));

describe('suggestedEntry: the next expected first day', () => {
  it.each([
    ['ramadan', '2027-02-07', '2027-02-08', 'the day before'],
    ['ramadan', '2027-02-08', '2027-02-08', 'its first day'],
    ['ramadan', '2027-02-20', '2027-02-08', 'during it'],
    ['ramadan', '2027-03-09', '2027-02-08', 'the last of its 30 days'],
    ['ramadan', '2027-03-10', '2028-01-28', 'the day after'],
    ['eid_al_fitr', '2027-03-08', '2027-03-09', 'the day before'],
    ['eid_al_fitr', '2027-03-09', '2027-03-09', 'its first day'],
    ['eid_al_fitr', '2027-03-12', '2027-03-09', 'its last day'],
    ['eid_al_fitr', '2027-03-13', '2028-02-26', 'the day after'],
    ['eid_al_adha', '2027-05-15', '2027-05-16', 'the day before'],
    ['eid_al_adha', '2027-05-16', '2027-05-16', 'its first day'],
    ['eid_al_adha', '2027-05-19', '2027-05-16', 'its last day'],
    ['eid_al_adha', '2027-05-20', '2028-05-05', 'the day after'],
    ['founding_day', '2027-02-21', '2027-02-22', 'the day before'],
    ['founding_day', '2027-02-22', '2027-02-22', 'the day itself'],
    ['founding_day', '2027-02-23', '2028-02-22', 'the day after'],
    ['national_day', '2027-09-22', '2027-09-23', 'the day before'],
    ['national_day', '2027-09-23', '2027-09-23', 'the day itself'],
    ['national_day', '2027-09-24', '2028-09-23', 'the day after'],
  ] as const)('%s on %s starts %s (%s)', (builtIn, today, start, _why) => {
    expect(suggestedEntry(builtIn, today).startDate).toBe(start);
  });

  // The two Ramadans of 2030 come from Node's table; no published calendar was checked for them.
  it.each([
    ['2030-02-04', 'the second Ramadan of 2030'],
    ['2031-01-10', 'running over New Year'],
  ])("Node's table: on %s Ramadan starts 2030-12-26 (%s)", (today) => {
    expect(suggestedEntry('ramadan', today).startDate).toBe('2030-12-26');
  });
});

describe('suggestedEntry: the whole entry', () => {
  it('gives all five as they are listed and stored', () => {
    const yearly = { repeats: 'yearly' };
    const holiday = { kind: 'holiday', hours: null, ...yearly };
    expect(allAt(AT_PINNED)).toEqual([
      {
        builtIn: 'ramadan',
        kind: 'seasonal_hours',
        nameAr: 'رمضان',
        nameEn: 'Ramadan',
        startDate: '2027-02-08',
        lengthDays: 30,
        hours: { start: '10:00', end: '16:00' },
        ...yearly,
      },
      {
        builtIn: 'eid_al_fitr',
        nameAr: 'عيد الفطر',
        nameEn: 'Eid al-Fitr',
        startDate: '2027-03-09',
        lengthDays: 4,
        ...holiday,
      },
      {
        builtIn: 'eid_al_adha',
        nameAr: 'عيد الأضحى',
        nameEn: 'Eid al-Adha',
        startDate: '2027-05-16',
        lengthDays: 4,
        ...holiday,
      },
      {
        builtIn: 'founding_day',
        nameAr: 'يوم التأسيس',
        nameEn: 'Founding Day',
        startDate: '2027-02-22',
        lengthDays: 1,
        ...holiday,
      },
      {
        builtIn: 'national_day',
        nameAr: 'اليوم الوطني',
        nameEn: 'National Day',
        startDate: '2027-09-23',
        lengthDays: 1,
        ...holiday,
      },
    ]);
  });

  it('gives from 2026-01-01 the Ramadan and holidays of the answer key for 2026', () => {
    const holidays: string[] = [];
    const ramadan: { from: string; to: string }[] = [];
    for (const entry of allAt('2026-01-01')) {
      const periods = periodsTouching({ ...entry, changedYears: [] }, 2026);
      for (const { startDate, endDate } of periods) {
        if (entry.builtIn === 'ramadan') ramadan.push({ from: startDate, to: endDate });
        else {
          for (let i = 1; i <= entry.lengthDays; i++) holidays.push(lastDayOf(startDate, i));
        }
      }
    }
    expect(holidays.sort()).toEqual([...calendar2026.holidays]);
    expect(ramadan).toEqual([...calendar2026.ramadan]);
  });

  it.each(BUILT_IN_DAYS)('%s passes the rules of a calendar entry beside the others', (builtIn) => {
    const others = allAt(AT_PINNED)
      .filter((entry) => entry.builtIn !== builtIn)
      .map((entry) =>
        entry.kind === 'seasonal_hours' && entry.hours
          ? { ...entry, kind: entry.kind, hours: entry.hours, changedYears: [] }
          : { ...entry, kind: 'holiday' as const, changedYears: [] },
      );
    expect(others).toHaveLength(4);
    expect(checkCalendarDay(suggestedEntry(builtIn, AT_PINNED), builtIn, others)).toEqual([]);
    expect(builtInEntry(builtIn).builtIn).toBe(builtIn);
  });
});
