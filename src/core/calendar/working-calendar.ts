/**
 * A tenant's working calendar (FR-1.2, FR-1.3): the contract's `Calendar` and the entries of
 * `calendar-day.ts`, and the walk over its working windows as real instants.
 * Pure: the time zone is read through `Intl`, which depends on no I/O and no current time.
 */
import {
  type CalendarDay,
  type CalendarPeriod,
  LAST_DATE,
  periodsTouching,
} from './calendar-day.ts';

export type Weekday =
  | 'sunday'
  | 'monday'
  | 'tuesday'
  | 'wednesday'
  | 'thursday'
  | 'friday'
  | 'saturday';

/** Wall-clock hours, `HH:MM` to `HH:MM`, end after start, same day. */
export type HoursRange = { start: string; end: string };

export type WorkingCalendar = {
  /** IANA time zone, such as `Asia/Riyadh`. */
  timeZone: string;
  workDays: readonly Weekday[];
  /** The normal day; its length is one working day (FR-1.7). */
  workingHours: HoursRange;
  days: readonly CalendarDay[];
};

/** One day's working hours as instants in epoch milliseconds, `[start, end)`. */
export type WorkingWindow = { start: number; end: number };

const WEEKDAYS: readonly Weekday[] = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
];
/**
 * Stored work days as `Weekday`s. The column is `text[]` (codebase.md section 7), so a value
 * outside the seven names is a defect in what was stored, not something to skip or cast.
 */
export function toWeekdays(values: readonly string[]): Weekday[] {
  return values.map((value) => {
    const weekday = WEEKDAYS.find((day) => day === value);
    if (!weekday) throw new Error(`Not a weekday: ${value}`);
    return weekday;
  });
}

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** Minutes since midnight of an `HH:MM` time. */
export function minuteOfDay(time: string): number {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!match) throw new Error(`Not an HH:MM time: ${time}`);
  return Number(match[1]) * 60 + Number(match[2]);
}

/** Length of an hours range in minutes. */
export function rangeMinutes(hours: HoursRange): number {
  const length = minuteOfDay(hours.end) - minuteOfDay(hours.start);
  if (length <= 0)
    throw new Error(`Working hours end before they start: ${hours.start}-${hours.end}`);
  return length;
}

/**
 * The working windows from the day that holds `from` onwards, in order.
 * A window may start before `from`; the caller clips it.
 * A holiday is skipped whole, however long it is. After `LAST_DATE` no entry counts, so every walk
 * comes to the normal week, which always has a work day: no calendar can stop a clock (FR-1.15).
 */
export function* workingWindows(
  calendar: WorkingCalendar,
  from: number,
): Generator<WorkingWindow, never> {
  if (calendar.workDays.length === 0) throw new Error('The working calendar has no work days');
  const offsetOf = offsetReader(calendar.timeZone);
  // Days are counted as UTC midnights of the local date: plain date arithmetic, no zone.
  let day = Date.parse(new Date(from + offsetOf(from)).toISOString().slice(0, 10));
  const lastDay = Date.parse(LAST_DATE);
  // The periods of the calendar year the walk is in, worked out again only when it enters another.
  let year: number | null = null;
  let periods: EntryPeriod[] = [];
  for (;;) {
    const dayYear = new Date(day).getUTCFullYear();
    if (dayYear !== year) {
      year = dayYear;
      periods = periodsOfYear(calendar.days, year);
    }
    const date = new Date(day).toISOString().slice(0, 10);
    const covering =
      day <= lastDay ? periods.filter((p) => p.startDate <= date && date <= p.endDate) : [];
    const holiday = covering.find((p) => p.entry.kind === 'holiday');
    if (holiday) {
      // A holiday may run past the last date: the walk goes on the day after it at the latest.
      day = Math.min(Date.parse(holiday.endDate), lastDay) + DAY_MS;
      continue;
    }
    const hours = hoursOn(
      calendar,
      covering.map((p) => p.entry),
      day,
    );
    if (hours) {
      yield {
        start: localToInstant(day + minuteOfDay(hours.start) * MINUTE_MS, offsetOf),
        end: localToInstant(day + minuteOfDay(hours.end) * MINUTE_MS, offsetOf),
      };
    }
    day += DAY_MS;
  }
}

type EntryPeriod = CalendarPeriod & { entry: CalendarDay };

function periodsOfYear(days: readonly CalendarDay[], year: number): EntryPeriod[] {
  return days.flatMap((entry) =>
    periodsTouching(entry, year).map((period) => ({ ...period, entry })),
  );
}

/**
 * The working hours of a local date that no holiday covers, or null when its weekday is no work
 * day. `covering` are the entries on that date. One winner per day: a holiday, which the walk
 * skips, then Ramadan, then other seasonal hours, then normal hours.
 */
function hoursOn(
  calendar: WorkingCalendar,
  covering: readonly CalendarDay[],
  day: number,
): HoursRange | null {
  const weekday = WEEKDAYS[new Date(day).getUTCDay()];
  if (!weekday || !calendar.workDays.includes(weekday)) return null;
  const seasons = covering.filter((entry) => entry.kind === 'seasonal_hours');
  const season = seasons.find((entry) => entry.builtIn === 'ramadan') ?? seasons[0];
  return season ? season.hours : calendar.workingHours;
}

/**
 * The instant of a local wall-clock time, given as if it were UTC.
 * The offset is looked up twice because it is known only for an instant, not a wall-clock time;
 * the second lookup corrects a guess that landed across a daylight-saving change.
 */
function localToInstant(local: number, offsetOf: (instant: number) => number): number {
  const guess = local - offsetOf(local);
  return local - offsetOf(guess);
}

/** A function giving the zone's UTC offset in milliseconds at an instant. */
function offsetReader(timeZone: string): (instant: number) => number {
  const format = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' });
  return (instant) => {
    const name = format.formatToParts(instant).find((p) => p.type === 'timeZoneName')?.value;
    const match = /^GMT(?:([+-])(\d{2}):(\d{2}))?$/.exec(name ?? '');
    if (!match) throw new Error(`Unreadable offset for ${timeZone}: ${name}`);
    if (!match[1]) return 0;
    const minutes = Number(match[2]) * 60 + Number(match[3]);
    return (match[1] === '-' ? -minutes : minutes) * MINUTE_MS;
  };
}
