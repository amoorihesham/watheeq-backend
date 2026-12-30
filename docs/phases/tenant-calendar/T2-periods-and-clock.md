# T2 Periods of a year, and the clock

Plan: [tenant-calendar.md](../tenant-calendar.md), pull request 1a.
Needs: [T1](T1-hijri-dates.md).
Status: built.

## Goal

The clock can count a holiday or seasonal hours given as a start date, a length, and "once" or "yearly", with single years changed.
Nothing in the product creates a yearly entry yet, so no contract text, API answer, stored row, or deadline changes.

## Read first

- The plan: "One entry, one rule", "Naming one year", "Ramadan's length", and "The answer key".
- `src/core/calendar/working-calendar.ts`: the walk, and `hoursOn`, which this task replaces.
- `src/core/clock-engine/nfr7-cases.ts` and its test: how a case is written, and that a deadline is never computed there.
- `test/support/answer-key.ts`: how a case becomes a calendar.
- `src/organization/working-calendar.ts` and `insertCalendar` in `src/organization/queries.ts`: the two places between the core type and the table.

## Files

Source:
- add `src/core/calendar/calendar-day.ts`: the entry's type, and the function that gives its periods.
- change `src/core/calendar/working-calendar.ts`: drop the old `CalendarDay` type, and use the periods in the walk.
- change `src/organization/core/default-calendar.ts`: return the new type.
- change `src/organization/queries.ts`: `insertCalendar` writes the new type into today's columns.
- change `src/organization/working-calendar.ts`: read today's rows as the new type.

Tests and answer key:
- add `src/core/calendar/calendar-day.test.ts`.
- change `src/core/clock-engine/nfr7-cases.ts`, `src/core/clock-engine/nfr7-cases.test.ts`, and `test/support/answer-key.ts`: Q27 to Q42 and Q44.
- change `src/core/clock-engine/deadline.test.ts` and `src/requests/core/request-clock.test.ts`: the one entry each writes by hand.
- change `src/organization/core/default-calendar.test.ts` and `src/organization/working-calendar.test.ts`: the new type.
- change `test/nfr7-real-requests.test.ts`: how it finds a seeded holiday.

## Behaviour

### The type, in `calendar-day.ts`

```ts
export const BUILT_IN_DAYS = [
  'ramadan', 'eid_al_fitr', 'eid_al_adha', 'founding_day', 'national_day',
] as const;
export type BuiltInDay = (typeof BUILT_IN_DAYS)[number];

/** One year of a yearly entry that the tenant moved or gave another length. */
export type ChangedYear = { repeatYear: number; startDate: string; lengthDays: number };

export type CalendarDay = {
  builtIn: BuiltInDay | null;
  startDate: string;
  lengthDays: number;
  repeats: 'once' | 'yearly';
  changedYears: readonly ChangedYear[];
} & ({ kind: 'holiday' } | { kind: 'seasonal_hours'; hours: HoursRange });

export type CalendarPeriod = {
  /** Null for a one-time entry. */
  repeatYear: number | null;
  startDate: string;
  /** Inclusive. */
  endDate: string;
  changed: boolean;
};

/** The entry's periods that touch a Gregorian year, whole, in date order. */
export function periodsTouching(day: CalendarDay, year: number): CalendarPeriod[];

export function isBuiltInDay(value: string): value is BuiltInDay;
export function lastDayOf(startDate: string, lengthDays: number): string;
/** Both dates counted: from a day to itself is 1. */
export function lengthInDays(startDate: string, endDate: string): number;
```

`HoursRange` stays in `working-calendar.ts`; import it with `import type`, so the two files do not import each other at run time.
Every field is required, so a place that forgets `repeats` or `changedYears` does not compile.

### `periodsTouching`

- **Touching** means that at least one day of the period is in the year.
  A period is never cut at New Year.
- **Once:** the one period, `repeatYear` null, `changed` false.
  `changedYears` is not read.
- **Yearly by the Gregorian calendar,** for every entry that is not `ramadan`, `eid_al_fitr`, or `eid_al_adha`:
  the start date's month and day in each year from the start date's own; 29 February is 28 February in a common year; `repeatYear` is that year.
- **Yearly by the Hijri calendar,** for those three:
  the start date's Hijri month and day in each Hijri year from the start date's own; `repeatYear` is the Hijri year.
- **A changed year** replaces the start date and length of its repeat year, and has `changed` true.
  It counts wherever it lands, so look at every changed year and not only at those whose rule date is near.
  One for a year before the first is ignored.
- Which repeat years to look at: the Gregorian year asked for and the one before it; for Hijri entries, from one year before the Hijri year of 1 January to the Hijri year of 31 December.
  That is enough because a yearly period is shorter than its own year.

### The walk

- On each new calendar year of the walk, work out the periods of every entry once, and keep them for the dates of that year only.
- The hours of a date: none when it is not a work day; none when a holiday covers it; else Ramadan's hours when the entry with `builtIn` `ramadan` covers it; else the hours of another seasonal entry; else the normal hours.
- Everything else stays: the time zone, the 366-day error and its message, and the generator's contract.

### Between the type and the table

- Reading: `kind` `ramadan` becomes `seasonal_hours`; `builtIn` is the label when it is one of the five codes, else null; `lengthDays` comes from the two dates; `repeats` is `once`, and `changedYears` is empty.
  The error for a Ramadan row without hours stays.
- Writing (`insertCalendar`): `seasonal_hours` becomes `ramadan`, `label` is `builtIn`, and `end_date` is the last day.
- `DefaultCalendar.days` holds entries whose `builtIn` is never null, and `LabelledCalendarDay` goes.
  The default calendar still gives two years of one-time entries, in the same order; making them yearly is T5.

## The answer key

`Calendar` in `nfr7-cases.ts` gains an optional `entries`, a type written out in that file, so the key still imports nothing.
A case that uses it has empty `holidays` and `ramadan`, and also a hand-written `deadlineDayHours`, the opening and closing time of the day its deadline falls on.
`fromAnswerKey` adds the entries to `days`, and gives the older holidays and Ramadan ranges as one-time entries.

The entries:

| Name | Entry |
|---|---|
| National | holiday, `national_day`, 2026-09-23, 1 day, yearly |
| Founding | holiday, `founding_day`, 2027-02-22, 1 day, yearly |
| New Year | holiday, no mark, 2026-12-30, 4 days, yearly |
| Leap | holiday, no mark, 2028-02-29, 1 day, yearly |
| Eid | holiday, `eid_al_fitr`, 2027-03-09, 4 days, yearly |
| Moved Eid | the same, with 1448 changed to 2027-03-10, 4 days |
| Ramadan | seasonal hours, `ramadan`, 2027-02-08, 30 days, yearly, 10:00 to 16:00 |
| Summer | seasonal hours, no mark, 2027-07-01, 62 days, once, 07:00 to 14:00 |
| Winter | seasonal hours, no mark, 2026-11-01, 120 days, yearly, 09:00 to 15:00 |
| January | holiday, no mark, 2026-01-03, 1 day, yearly |

The cases, with the working to write beside each one after counting it again on paper:

| Case | Entries | Start | Days | Working | Deadline | Hours that day |
|---|---|---|---|---|---|---|
| Q27 | National | 2027-09-22T14:00 | 1 | Wed 3h (6); Thu 23 holiday; Fri, Sat; Sun 6h | 2027-09-26T14:00 | 08:00 to 17:00 |
| Q28 | Founding | 2026-02-19T14:00 | 1 | Thu 3h (6); Fri, Sat; Sun 22 Feb 2026 is a normal day, 6h | 2026-02-22T14:00 | 08:00 to 17:00 |
| Q29 | New Year | 2027-12-29T14:00 | 1 | Wed 3h (6); Thu 30 to Sun 2 Jan off; Mon 6h | 2028-01-03T14:00 | 08:00 to 17:00 |
| Q30 | Leap | 2029-02-27T14:00 | 1 | Tue 3h (6); Wed 28 Feb off; Thu 6h | 2029-03-01T14:00 | 08:00 to 17:00 |
| Q31 | Leap | 2032-02-26T14:00 | 1 | Thu 3h (6); Fri, Sat; Sun 29 Feb off; Mon 6h | 2032-03-01T14:00 | 08:00 to 17:00 |
| Q32 | Eid | 2028-02-24T14:00 | 1 | Thu 3h (6); Fri; Sat 26 to Tue 29 Feb Eid; Wed 6h | 2028-03-01T14:00 | 08:00 to 17:00 |
| Q33 | Ramadan | 2030-12-25T14:00 | 1 | Wed 3h (6); Thu 26 Dec, 1 Ramadan 1452, 10:00 to 16:00, 6h | 2030-12-26T16:00 | 10:00 to 16:00 |
| Q34 | Ramadan, Eid | 2027-03-08T14:00 | 1 | Mon, 29 Ramadan, 2h (7); Tue 9 to Fri 12 Eid; Sat; Sun 7h | 2027-03-14T15:00 | 08:00 to 17:00 |
| Q35 | Ramadan | 2027-03-08T14:00 | 1 | Mon 2h (7); Tue, the 30th day, 6h (1); Wed 1h | 2027-03-10T09:00 | 08:00 to 17:00 |
| Q36 | Ramadan, Moved Eid | 2027-03-08T14:00 | 1 | Mon 2h (7); Tue, the 30th day, 6h (1); Wed 10 to Sat 13 Eid; Sun 1h | 2027-03-14T09:00 | 08:00 to 17:00 |
| Q37 | Moved Eid | 2028-02-24T14:00 | 1 | as Q32 | 2028-03-01T14:00 | 08:00 to 17:00 |
| Q38 | Summer | 2027-06-30T14:00 | 1 | Wed 3h (6); Thu 07:00 to 13:00, 6h | 2027-07-01T13:00 | 07:00 to 14:00 |
| Q39 | Summer | 2027-07-04T07:00 | 2 | need 18h; Sun 7h (11); Mon 7h (4); Tue 4h | 2027-07-06T11:00 | 07:00 to 14:00 |
| Q40 | Summer | 2027-08-31T10:00 | 1 | Tue 10:00 to 14:00, 4h (5); Wed, normal, 5h | 2027-09-01T13:00 | 08:00 to 17:00 |
| Q41 | Winter, Ramadan, Founding | 2028-02-21T13:00 | 1 | Mon, Ramadan, 3h (6); Tue 22 holiday; Wed, Ramadan, 6h | 2028-02-23T16:00 | 10:00 to 16:00 |
| Q42 | Winter | 2027-12-30T14:00 | 1 | Thu 14:00 to 15:00, 1h (8); Fri, Sat; Sun 6h (2); Mon 2h | 2028-01-03T11:00 | 09:00 to 15:00 |
| Q44 | January | 2027-12-30T14:00 | 2 | need 18h; Thu 3h (15); Fri, Sat; Sun 9h (6); Mon 3 Jan off; Tue 6h | 2028-01-04T14:00 | 08:00 to 17:00 |

Every time is `+03:00`.
Q43 is not added here: `test/nfr7-real-requests.test.ts` replays every case with a pause through the real commands, and no command can add a season yet (T12).
Q33 rests on Node's table, not on a published date; say so in its comment.
The file's header rules gain three lines: a yearly entry, the order of winners, and that Ramadan and the two Eids repeat by the Hijri calendar.

## Steps

1. Add the type and `periodsTouching` with its unit table, test first.
2. Add the cases and `entries` to the key, and see the new cases fail in `deadline.test.ts`.
3. Change the walk, the default calendar, and the two places next to the table.
4. Change the tests that write or read the old type.
5. Do the mutations, then the checks.

## Tests

`src/core/calendar/calendar-day.test.ts`, unit.
An entry is written as start, length, repeats; a period as first day to last day, then its repeat year.

| Entry | Year | Periods |
|---|---|---|
| 2026-12-30, 4, once | 2026 and 2027 | 2026-12-30 to 2027-01-02, null, in both |
| the same | 2025 and 2028 | none |
| 2027-02-20, 1, yearly | 2026 | none |
| the same | 2027 and 2040 | the 20 February of that year, with that year |
| 2026-12-30, 4, yearly | 2026 | 2026-12-30 to 2027-01-02, 2026 |
| the same | 2027 | 2026-12-30 to 2027-01-02, 2026; then 2027-12-30 to 2028-01-02, 2027 |
| 2028-02-29, 1, yearly | 2029, 2032, 2100 | 2029-02-28; 2032-02-29; 2100-02-28 |
| 2026-11-01, 120, yearly | 2028 | 2027-11-01 to 2028-02-28, 2027; then 2028-11-01 to 2029-02-28, 2028 |
| Eid al-Fitr, 2027-03-09, 4, yearly | 2026 | none |
| the same | 2027, 2028, 2029 | 2027-03-09 to 2027-03-12, 1448; 2028-02-26 to 2028-02-29, 1449; 2029-02-14 to 2029-02-17, 1450 |
| the same | 2033 (Node's table) | 2033-01-03 to 2033-01-06, 1454; then 2033-12-23 to 2033-12-26, 1455 |
| Ramadan, 2027-02-08, 30, yearly | 2028 | 2028-01-28 to 2028-02-26, 1449 |
| the same | 2030 (Node's table) | 2030-01-05 to 2030-02-03, 1451; then 2030-12-26 to 2031-01-24, 1452 |
| Eid al-Fitr from 29 Ramadan, 2027-03-08, 5, yearly | 2028 | 2028-02-25 to 2028-02-29, 1449 |
| Eid al-Fitr from 30 Ramadan, 2026-03-19, 1, yearly | 2027 | 2027-03-08 to 2027-03-08, 1448 |
| Eid al-Fitr, 2027-03-09, 4, once | 2028 | none |

Changed years, each with `changed` true on that period and false on the others:

| Entry | Changed year | Year | Periods |
|---|---|---|---|
| 2027-02-20, 1, yearly | 2028: 2028-02-22, 2 days | 2028 | 2028-02-22 to 2028-02-23, 2028 |
| the same | the same | 2029 | 2029-02-20, 2029, not changed |
| 2027-12-30, 1, yearly | 2028: 2029-01-02, 1 day | 2028 | none |
| the same | the same | 2029 | 2029-01-02, 2028, changed; then 2029-12-30, 2029 |
| 2027-01-02, 1, yearly | 2028: 2027-12-31, 1 day | 2027 | 2027-01-02, 2027; then 2027-12-31, 2028, changed |
| the same | the same | 2028 | none |
| Eid al-Fitr, 2027-03-09, 4, yearly | 1448: 2027-03-10, 4 days | 2027 and 2028 | 2027-03-10 to 2027-03-13, 1448, changed; 2028-02-26 to 2028-02-29, 1449, not changed |
| 2027-02-20, 1, yearly | 2026: 2026-02-20, 1 day | 2026 | none |

Put the two rows that rest on Node's table in a test of their own, whose name says so, apart from the published ones.

Other tests:
- `nfr7-cases.test.ts`: the last test uses `deadlineDayHours` when a case has it, and otherwise works as today; every case with `entries` must have it.
- `default-calendar.test.ts`: the same ten entries with `lengthDays`, typed by hand: 29 for both Ramadans, 4 for each Eid, 1 for each fixed day; every one `once` with no changed years.
  The dates and their order do not change.
- `src/organization/working-calendar.test.ts`: what is read back equals the default calendar, with no label to take off.
- `test/nfr7-real-requests.test.ts`: look for a seeded holiday or Ramadan in the `periodsTouching` of the case's years, with the same expectations as today.

Existing tests that must pass unedited: `src/core/clock-engine/clock.test.ts`, `src/requests/core/escalation-rule.test.ts`, `src/organization/commands/provision-tenant.test.ts`, `src/organization/commands/create-tenant.test.ts`, `src/requests/derived-queues.test.ts`, `src/organization/routes.test.ts`, and `test/calendar-edits.test.ts`.
They show that stored rows, answers, and deadlines did not move.

**Mutations.**
Make each one, see the named case fail, and put the code back.
Write the counts here, only from runs that were made.
- Repeat an Eid by its Gregorian date: Q32 and the 2028 row fail.
  Result: 14 of 369 `src/core` unit tests failed, among them Q32, Q36, Q37, and the Eid rows for 2027 to 2029 and 2033.
- Drop the first-year limit: Q28 and the 2026 rows fail.
  Result: 6 of 369 failed: Q28 (twice, the key and `clock.test.ts`) and the rows before the first year, "across New Year, the first year" included.
- Ignore changed years: Q36 and the changed-year table fail.
  Result: 8 of 369 failed: Q36 (twice) and six rows of the changed-year table.
- Let a season win over Ramadan: Q41 fails.
  Result: 2 of 369 failed: Q41 (twice).
- Keep the first year's periods for the whole walk: Q44 fails.
  Result: 2 of 369 failed: Q44 (twice).
- Look only at repeats that start in the year asked for: the 2027 row of the New Year entry fails.
  Result: 6 of 369 failed: "across New Year, twice in one year", "120 days across New Year", Q29, and Q42 (each case twice).

Added by the review of 1a, each run on 372 `src/core` tests:
- Leave `eid_al_adha` out of the Hijri entries: the Eid al-Adha row of 2028 fails.
  Result: 1 of 372 failed: "an Eid al-Adha in 2028" (repeat year 2028 instead of 1449).
- Take the walk's year from the UTC instant of local midnight: the New Year's night case in `deadline.test.ts` fails.
  Result: 1 of 372 failed: that case (due 2029-01-01 09:00 instead of 2029-01-02 09:00).
- Delete the sort in `periodsTouching`: the changed year moved ahead of this year's fails.
  Result: 1 of 372 failed: "a later year moved ahead of this year's".

## Edge cases

- A stored one-time holiday longer than 366 days still throws the 366-day error, as today; T10 refuses it at the door.
- Two entries of one kind on one day: a holiday is a holiday, and two seasons cannot meet yet, because nothing can store them.
- A clock that starts on 31 December in the tenant's zone: the year is that of the local date, never of the UTC instant.

## Acceptance criteria

- Q1 to Q26 pass with their deadlines unedited, and Q27 to Q42 and Q44 match to the minute.
- `GET /calendar/days` answers the same days, in the same shape and order, as before for a new tenant, and `POST`, `PUT`, and `DELETE` behave as before.
- `git diff --stat feat/user-timezone -- contracts migrations src/platform/db/schema.ts` shows nothing.
- `node test/profile/check-profile.ts before-restart` passes unedited on a clean profile.

## Checks

```
pnpm vitest run --project unit src/core src/organization/core src/requests/core
pnpm infra:up
systemd-run --user --wait --pipe --quiet --same-dir -E PATH="$PATH" -E HOME="$HOME" pnpm check
docker compose -f compose.e2e.yaml down
docker compose -f compose.e2e.yaml up --build --wait
node test/profile/check-profile.ts before-restart
docker compose -f compose.e2e.yaml down
```

## Commit

`feat(calendar): repeat entries yearly in the clock`

Body: one entry holds its first date, its length, and whether it repeats; Ramadan and the Eids repeat by the Hijri calendar; nothing creates a yearly entry yet.
Stage the 14 code and test files by name, this spec with its mutation results, and the tick of T2 in the plan.

## Out of scope

- Any change to the contract, the table, the commands, or `src/organization/settings.ts`.
- The season overlap check (T4) and the 366-day check (T10).
- Yearly entries in the default calendar (T5).
