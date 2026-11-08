import type { CalendarDay, WorkingCalendar } from '../../core/calendar/working-calendar.ts';

/**
 * The working calendar every tenant starts with (FR-1.2), editable later by the IT-Admin.
 * Pure: the Hijri dates come from `Intl`'s Umm al-Qura calendar, which reads no I/O and no clock;
 * the caller passes the instant that decides which Hijri years are covered.
 */

/** A calendar day with the code the frontend translates (contract `CalendarDayInput.label`). */
export type LabelledCalendarDay = CalendarDay & { label: string };

export type DefaultCalendar = Omit<WorkingCalendar, 'days'> & {
  days: readonly LabelledCalendarDay[];
};

const TIME_ZONE = 'Asia/Riyadh';
const RAMADAN_HOURS = { start: '10:00', end: '16:00' };
const DAY_MS = 24 * 60 * 60 * 1000;

/** Gregorian holidays on the same date every year, as `MM-DD`. */
const FIXED_HOLIDAYS = [
  { label: 'founding_day', monthDay: '02-22' },
  { label: 'national_day', monthDay: '09-23' },
] as const;

/**
 * The FR-1.2 calendar, with Ramadan and both Eids for the Hijri year that holds `today` in Riyadh
 * and the next one, and the fixed holidays that fall between the first and last day of those years.
 * Eid al-Fitr is 1 to 4 Shawwal and Eid al-Adha 10 to 13 Dhu al-Hijjah, as in the T5 answer key.
 */
export function defaultCalendar(today: Date): DefaultCalendar {
  const days = hijriDaysOfTwoYears(localDay(today));
  const first = days[0];
  const last = days.at(-1);
  if (!first || !last) throw new Error('No Hijri days found');
  const thisYear = first.year;

  const hijriRanges = [thisYear, thisYear + 1].flatMap((year): LabelledCalendarDay[] => [
    { kind: 'ramadan', label: 'ramadan', ...rangeOf(days, year, 9, 1, 30), hours: RAMADAN_HOURS },
    { kind: 'holiday', label: 'eid_al_fitr', ...rangeOf(days, year, 10, 1, 4) },
    { kind: 'holiday', label: 'eid_al_adha', ...rangeOf(days, year, 12, 10, 13) },
  ]);

  const fixed: LabelledCalendarDay[] = [];
  for (let year = Number(first.date.slice(0, 4)); year <= Number(last.date.slice(0, 4)); year++) {
    for (const { label, monthDay } of FIXED_HOLIDAYS) {
      const date = `${year}-${monthDay}`;
      if (first.date <= date && date <= last.date) {
        fixed.push({ kind: 'holiday', label, startDate: date, endDate: date });
      }
    }
  }

  return {
    timeZone: TIME_ZONE,
    workDays: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'],
    workingHours: { start: '08:00', end: '17:00' },
    days: [...hijriRanges, ...fixed].sort(
      (a, b) => a.startDate.localeCompare(b.startDate) || a.label.localeCompare(b.label),
    ),
  };
}

type HijriDay = { date: string; year: number; month: number; day: number };

const hijriFormat = new Intl.DateTimeFormat('en-u-ca-islamic-umalqura', {
  timeZone: 'UTC',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
});

/**
 * Every day of the Hijri year holding `day` and of the next year, in order.
 * Days are UTC midnights of local dates, so the arithmetic needs no zone.
 */
function hijriDaysOfTwoYears(day: number): HijriDay[] {
  // A Node built without full ICU silently falls back to the Gregorian calendar here.
  const calendar = hijriFormat.resolvedOptions().calendar;
  if (calendar !== 'islamic-umalqura') {
    throw new Error(`Intl has no Umm al-Qura calendar (got ${calendar}); Node needs full ICU`);
  }
  const thisYear = hijriOf(day).year;
  let start = day;
  while (hijriOf(start - DAY_MS).year === thisYear) start -= DAY_MS;

  const days: HijriDay[] = [];
  for (let d = start; ; d += DAY_MS) {
    const hijri = hijriOf(d);
    if (hijri.year > thisYear + 1) return days;
    days.push(hijri);
  }
}

function hijriOf(day: number): HijriDay {
  const parts = Object.fromEntries(
    hijriFormat.formatToParts(day).map((part) => [part.type, part.value]),
  );
  return {
    date: new Date(day).toISOString().slice(0, 10),
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
  };
}

/** First and last Gregorian date of Hijri days `fromDay` to `toDay` of a month; months end at 29 or 30. */
function rangeOf(
  days: readonly HijriDay[],
  year: number,
  month: number,
  fromDay: number,
  toDay: number,
) {
  const inRange = days.filter(
    (d) => d.year === year && d.month === month && d.day >= fromDay && d.day <= toDay,
  );
  const first = inRange[0];
  const last = inRange.at(-1);
  if (!first || !last) throw new Error(`No dates for ${year}-${month}-${fromDay}`);
  return { startDate: first.date, endDate: last.date };
}

/** The Riyadh date of an instant, as the UTC midnight of that date. */
function localDay(instant: Date): number {
  return Date.parse(instant.toLocaleDateString('en-CA', { timeZone: TIME_ZONE }));
}
