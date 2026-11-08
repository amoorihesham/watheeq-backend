import { describe, expect, it } from 'vitest';
import { calendar2026 } from '../../core/clock-engine/nfr7-cases.ts';
import { defaultCalendar } from './default-calendar.ts';

/** Every date of a calendar day, expanded, so ranges compare with the answer key's single days. */
function datesOf(day: { startDate: string; endDate: string }): string[] {
  const dates: string[] = [];
  for (let d = Date.parse(day.startDate); d <= Date.parse(day.endDate); d += 86_400_000) {
    dates.push(new Date(d).toISOString().slice(0, 10));
  }
  return dates;
}

describe('defaultCalendar', () => {
  it('has the FR-1.2 time zone, work week, and working hours', () => {
    const calendar = defaultCalendar(new Date('2026-11-08T07:00:00Z'));
    expect(calendar.timeZone).toBe('Asia/Riyadh');
    expect(calendar.workDays).toEqual(['sunday', 'monday', 'tuesday', 'wednesday', 'thursday']);
    expect(calendar.workingHours).toEqual({ start: '08:00', end: '17:00' });
  });

  it('computes Ramadan 1447 and both Eids as the T5 answer key wrote them by hand', () => {
    // 2026-01-01 is in 1447, so the calendar covers 1447 and 1448.
    const days = defaultCalendar(new Date('2026-01-01T12:00:00Z')).days;
    const in2026 = (date: string) => date.startsWith('2026-');

    const ramadan = days.filter((d) => d.kind === 'ramadan' && in2026(d.startDate));
    expect(ramadan.map((d) => ({ from: d.startDate, to: d.endDate }))).toEqual(
      calendar2026.ramadan,
    );

    const holidays2026 = days
      .filter((d) => d.kind === 'holiday')
      .flatMap(datesOf)
      .filter(in2026);
    expect(holidays2026).toEqual(calendar2026.holidays);
  });

  it('covers this and the next Hijri year from the demo instant, with Ramadan hours', () => {
    // Sunday 2026-11-08 is 28 Jumada al-Awwal 1448: the calendar covers 1448 and 1449, that is
    // 2026-06-16 to 2028-05-24. Pinned values: a change in Node's ICU data shows up here.
    const hours = { start: '10:00', end: '16:00' };
    expect(defaultCalendar(new Date('2026-11-08T07:00:00Z')).days).toEqual([
      { kind: 'holiday', label: 'national_day', startDate: '2026-09-23', endDate: '2026-09-23' },
      { kind: 'ramadan', label: 'ramadan', startDate: '2027-02-08', endDate: '2027-03-08', hours },
      { kind: 'holiday', label: 'founding_day', startDate: '2027-02-22', endDate: '2027-02-22' },
      { kind: 'holiday', label: 'eid_al_fitr', startDate: '2027-03-09', endDate: '2027-03-12' },
      { kind: 'holiday', label: 'eid_al_adha', startDate: '2027-05-16', endDate: '2027-05-19' },
      { kind: 'holiday', label: 'national_day', startDate: '2027-09-23', endDate: '2027-09-23' },
      { kind: 'ramadan', label: 'ramadan', startDate: '2028-01-28', endDate: '2028-02-25', hours },
      { kind: 'holiday', label: 'founding_day', startDate: '2028-02-22', endDate: '2028-02-22' },
      { kind: 'holiday', label: 'eid_al_fitr', startDate: '2028-02-26', endDate: '2028-02-29' },
      { kind: 'holiday', label: 'eid_al_adha', startDate: '2028-05-05', endDate: '2028-05-08' },
    ]);
  });

  it('reads the date in Riyadh, not UTC: 23:30Z on the last day of 1447 is already 1448', () => {
    // 2026-06-15 23:30Z is 2026-06-16 02:30 in Riyadh, which is 1 Muharram 1448.
    const days = defaultCalendar(new Date('2026-06-15T23:30:00Z')).days;
    expect(days[0]).toMatchObject({ label: 'national_day', startDate: '2026-09-23' });
    expect(days.filter((d) => d.label === 'ramadan').map((d) => d.startDate)).toEqual([
      '2027-02-08',
      '2028-01-28',
    ]);
  });
});
