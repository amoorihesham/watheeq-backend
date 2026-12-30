# T1 Hijri dates

Plan: [tenant-calendar.md](../tenant-calendar.md), pull request 1a.
Needs: branch `feat/tenant-calendar`, no other task.
Status: built.

## Goal

The Umm al-Qura arithmetic moves out of the default calendar into the shared core, where the clock can use it (T2).
Nothing changes for a user or a caller: no contract text, no API answer, no stored row.

## Read first

- `src/organization/core/default-calendar.ts`: the code that moves, and the only place that uses the Hijri calendar today.
- `src/core/calendar/time-zone.ts` and its test: the shape of a small shared module.
- `docs/codebase.md` section 4 and `test/import-rules.test.ts`: `src/core/` imports only core, and does no I/O.
- `.claude/rules/testing.md`: expected values are written by hand.

## Files

- add `src/core/calendar/hijri-date.ts`: the two conversions.
- add `src/core/calendar/hijri-date.test.ts`: unit tests.
- change `src/organization/core/default-calendar.ts`: use them, and delete its own `hijriFormat`, `hijriDaysOfTwoYears`, `hijriOf`, `HijriDay`, and `rangeOf`.

## Behaviour

```ts
/** A date of the Umm al-Qura calendar: month 1 to 12, day 1 to 30. */
export type HijriDate = { year: number; month: number; day: number };

/** The Hijri date of a `YYYY-MM-DD` date. */
export function hijriDateOf(date: string): HijriDate;

/** The `YYYY-MM-DD` date of a Hijri date; the 30th of a month with 29 days is its 29th. */
export function gregorianDateOf(hijri: HijriDate): string;
```

- Both read `Intl` with `en-u-ca-islamic-umalqura` and `timeZone: 'UTC'`, on the date's UTC midnight, as today.
- The existing check that `Intl` really has the calendar moves here with its message, and runs before the first conversion.
- `gregorianDateOf` finds the first day of the month: an arithmetic estimate, then the days on both sides of it, nearest first, up to 5 days away.
  It throws, naming the Hijri date, when it finds none; that is a defect, not a refusal.
  The estimate, in days after 19 July 622: `ceil(29.5 * (month - 1)) + (year - 1) * 354 + floor((3 + 11 * year) / 30)`.
- Each function remembers its answers in a `Map` for the life of the process.
  Why this is safe: a date's answer never changes, and the dates in use are limited to 1970 to 2200.
  Return a fresh object or a `Readonly` one, so a caller cannot change what is remembered.
- A comment says what the plan found: `Intl` has its own table for the Hijri years 1300 to 1600, and answers with the arithmetic calendar outside it.

## Steps

1. Write `hijri-date.test.ts` and see it fail.
2. Add `hijri-date.ts`.
3. Rewrite `defaultCalendar` on top of it.
   Its result does not change: the same type, rows, order, and window, which runs from 1 Muharram of today's Hijri year to the last day of the next one.
   - Ramadan runs from 1 Ramadan to the day before 1 Shawwal.
   - Eid al-Fitr is 1 to 4 Shawwal, and Eid al-Adha 10 to 13 Dhu al-Hijjah.
4. Run the checks.

## Tests

`src/core/calendar/hijri-date.test.ts`, unit.

**The published dates.**
Source: R.H. van Gent, Utrecht University, https://webspace.science.uu.nl/~gent0113/islam/ummalqura_principal.htm, read 2026-12-30.
Name the source in a comment of the test.

| Hijri year | 1 Ramadan (month 9) | 1 Shawwal (month 10) | 10 Dhu al-Hijjah (month 12) |
|---|---|---|---|
| 1447 | 2026-02-18 | 2026-03-20 | 2026-05-27 |
| 1448 | 2027-02-08 | 2027-03-09 | 2027-05-16 |
| 1449 | 2028-01-28 | 2028-02-26 | 2028-05-05 |
| 1450 | 2029-01-16 | 2029-02-14 | 2029-04-24 |

Each of the twelve is one case of a table, asked in both directions.
The source publishes nothing after 1450.
Never add a later year taken from Node to this table, and never change a date in it to make a test pass: a mismatch means Node and the published calendar disagree, so stop and report it.

**The 30th.**
Both follow from the published dates.

| Hijri date | Gregorian date | Why |
|---|---|---|
| 1447, 9, 30 | 2026-03-19 | Ramadan 1447 has 30 days |
| 1448, 9, 30 | 2027-03-08 | Ramadan 1448 has 29 days, so the 29th |

And `hijriDateOf('2027-03-08')` is 1448, 9, 29.

**There and back.**
For every date from 1970-01-01 to 2200-12-31, `gregorianDateOf(hijriDateOf(date))` is that date.
Collect the failures and expect an empty list, after asserting that 84,371 dates were tried.
This proves that the estimate never misses, not that the dates are the official ones; the test's name says so.

Existing tests that must pass unedited: `src/organization/core/default-calendar.test.ts`, `src/organization/commands/provision-tenant.test.ts`, `src/organization/working-calendar.test.ts`, and `test/import-rules.test.ts`.

**Mutations.**
Make each one, see the named test fail, and put the code back.
Write the counts here, only from runs that were made.
- Read the calendar as `islamic-civil`: the published dates fail.
  Result: 5 of the file's 16 cases failed (1448-10-1, 1448-12-10, 1449-10-1, 1450-10-1, and "1448, 9, 30").
- Leave out the rule for the 30th: "1448, 9, 30" fails.
  Result: 1 of 16 failed: "1448, 9, 30" (2027-03-09 instead of 2027-03-08).
- Look at no day but the estimate itself: the published dates or "there and back" fail.
  Result: 5 of 16 failed: 1448-10-1, 1448-12-10, 1449-10-1, 1450-10-1, and "there and back".

## Edge cases

- A date after 25 November 2174 gets an arithmetic Hijri date, silently; it must still go there and back.
- An instant late in the evening UTC is the caller's concern: `defaultCalendar` still takes the date in Riyadh first, and its test for 23:30Z stays.

## Acceptance criteria

- A tenant made at the pinned instant has exactly the calendar rows it has today.
- `grep -rn "islamic-umalqura" src` finds one file, `src/core/calendar/hijri-date.ts`.
- The twelve published dates pass in both directions.
- `contracts/`, `migrations/`, and every route are untouched.

## Checks

```
pnpm vitest run --project unit src/core/calendar src/organization/core/default-calendar.test.ts
pnpm infra:up
systemd-run --user --wait --pipe --quiet --same-dir -E PATH="$PATH" -E HOME="$HOME" pnpm check
```

## Commit

`refactor(calendar): share the Umm al-Qura dates from core`

Body: the clock needs each year's Hijri dates, and the default calendar worked them out by converting every day of two years.
Stage the three code files, this spec with its mutation results, and the tick of T1 in the plan.

## Out of scope

- Yearly entries, and anything that reads them (T2).
- `addDays` in `src/organization/core/tenant-lifecycle.ts`: it stays where it is.
