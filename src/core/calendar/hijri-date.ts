/**
 * The Umm al-Qura calendar through `Intl`, which reads no I/O and no clock.
 * `Intl` has its own Umm al-Qura table for the Hijri years 1300 to 1600 (up to 25 November 2174)
 * and silently answers with the arithmetic Hijri calendar outside it.
 */

/** A date of the Umm al-Qura calendar: month 1 to 12, day 1 to 30. */
export type HijriDate = { year: number; month: number; day: number };

const DAY_MS = 24 * 60 * 60 * 1000;
/** 19 July 622, the day the arithmetic estimate counts from. */
const HIJRI_EPOCH = Date.UTC(622, 6, 19);
/** Days around the estimate of a month's first day, nearest first. */
const AROUND_ESTIMATE = [0, -1, 1, -2, 2, -3, 3, -4, 4, -5, 5];

const hijriFormat = new Intl.DateTimeFormat('en-u-ca-islamic-umalqura', {
  timeZone: 'UTC',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
});
// A Node built without full ICU silently falls back to the Gregorian calendar here.
const { calendar } = hijriFormat.resolvedOptions();
if (calendar !== 'islamic-umalqura') {
  throw new Error(`Intl has no Umm al-Qura calendar (got ${calendar}); Node needs full ICU`);
}

// A date's answer never changes and the dates in use are limited to 1970 to 2200, so every answer
// is kept for the life of the process.
const hijriDates = new Map<string, Readonly<HijriDate>>();
const gregorianDates = new Map<string, string>();

/** The Hijri date of a `YYYY-MM-DD` date. */
export function hijriDateOf(date: string): Readonly<HijriDate> {
  let hijri = hijriDates.get(date);
  if (!hijri) {
    // A date alone parses as its UTC midnight.
    const parts = Object.fromEntries(
      hijriFormat.formatToParts(Date.parse(date)).map((part) => [part.type, part.value]),
    );
    hijri = { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day) };
    hijriDates.set(date, hijri);
  }
  return hijri;
}

/** The `YYYY-MM-DD` date of a Hijri date; the 30th of a month with 29 days is its 29th. */
export function gregorianDateOf(hijri: HijriDate): string {
  const key = `${hijri.year}-${hijri.month}-${hijri.day}`;
  let date = gregorianDates.get(key);
  if (date === undefined) {
    let instant = firstDayOfMonth(hijri) + (hijri.day - 1) * DAY_MS;
    if (hijri.day === 30 && hijriDateOf(isoDate(instant)).month !== hijri.month) instant -= DAY_MS;
    date = isoDate(instant);
    gregorianDates.set(key, date);
  }
  return date;
}

/** The UTC midnight of the first day of a Hijri date's month. */
function firstDayOfMonth({ year, month, day }: HijriDate): number {
  const estimate =
    HIJRI_EPOCH +
    (Math.ceil(29.5 * (month - 1)) + (year - 1) * 354 + Math.floor((3 + 11 * year) / 30)) * DAY_MS;
  for (const offset of AROUND_ESTIMATE) {
    const instant = estimate + offset * DAY_MS;
    const found = hijriDateOf(isoDate(instant));
    if (found.year === year && found.month === month && found.day === 1) return instant;
  }
  throw new Error(`No date found for the Hijri date ${year}-${month}-${day}`);
}

function isoDate(instant: number): string {
  return new Date(instant).toISOString().slice(0, 10);
}
