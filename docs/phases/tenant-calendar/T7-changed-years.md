# T7 Store changed years

Plan: [tenant-calendar.md](../tenant-calendar.md), pull request 1d-1.
Needs: [T14](T14-empty-start.md).
Status: built.

## Goal

The database can hold one year of a yearly entry that has its own start date and length, and every reader honours it: the clock, the year list, and the deletion of a tenant.
Each period in the year list says which year it is (`repeatYear`) and whether that year was changed (`changed`).
Nothing in the API can write a changed year yet; T9 makes the edits of an entry safe first, and T8 then adds the operations.
The contract becomes 0.29.0, an addition, together with T9.

## Read first

- The plan: "Naming one year", "Changing one year", "What the year list returns".
- `src/core/calendar/calendar-day.ts`: `ChangedYear` and `periodsTouching`, which already handle changed years (T2); this task does not touch the file.
- `src/organization/queries.ts`: `CALENDAR_DAY_COLUMNS`, `findCalendarDays`, `findCalendarDay`, `CalendarDayRow`.
- `src/organization/working-calendar.ts`: `toCalendarDay`, which gives `changedYears: []` today.
- `src/organization/settings.ts`: `listCalendarDays`.
- `migrations/0021_escalations.sql`: a child table keyed by its parent.
- `src/organization/commands/delete-tenant-data.ts`: `TENANT_DATA_TABLES`, children before parents.
- `docs/codebase.md` section 7: enums, dates, generated types.

## Files

Source:
- change `contracts/openapi.yaml`.
- add `migrations/0050_calendar_day_changes.sql`.
- change `src/organization/queries.ts`: both reads bring the changed years with the entry.
- change `src/organization/working-calendar.ts`: `toCalendarDay` passes them on.
- change `src/organization/settings.ts`: two new keys per occurrence.
- change `src/organization/commands/delete-tenant-data.ts`: one line in the list.
- generated, not counted: `src/platform/db/schema.ts`, with `pnpm db:types`.

Tests and helpers:
- add `test/calendar-day-changes-schema.test.ts`.
- change `test/support/calendar-days.ts`: `insertChangedYear`.
- change `src/organization/working-calendar.test.ts`, `src/organization/routes.test.ts`, and in `src/organization/commands/`: `add-calendar-day.test.ts`, `update-calendar-day.test.ts`, `delete-tenant-data.test.ts`.
- change `test/profile/check-profile.ts`.

Docs: change `docs/test-profile.md`.

## Behaviour

### The table

```sql
CREATE TABLE calendar_day_changes (
  tenant_id uuid NOT NULL,
  calendar_day_id uuid NOT NULL,
  -- The Hijri year for Ramadan and the Eids, the Gregorian year for every other entry.
  repeat_year integer NOT NULL,
  start_date date NOT NULL,
  length_days integer NOT NULL,
  PRIMARY KEY (tenant_id, calendar_day_id, repeat_year),
  CONSTRAINT calendar_day_changes_entry FOREIGN KEY (tenant_id, calendar_day_id)
    REFERENCES calendar_days (tenant_id, id),
  -- 1389 is the Hijri year of 1970-01-01, the first date an entry can have.
  CONSTRAINT calendar_day_changes_repeat_year CHECK (repeat_year BETWEEN 1389 AND 2200),
  CONSTRAINT calendar_day_changes_start_date CHECK (
    start_date BETWEEN DATE '1970-01-01' AND DATE '2200-12-31'
  ),
  CONSTRAINT calendar_day_changes_length CHECK (length_days BETWEEN 1 AND 366)
);
```

- The key gives one change per year, and the lookup by entry uses it, so no other index is needed.
- The foreign key does not cascade, like every other one here.
  Why: a cascade would hide a delete that forgot the changes; without it that delete fails as a visible defect.
- That the entry is yearly, that the year is not before its first one, and that years keep their order depend on other rows, so a check cannot hold them.
  The commands do, under the calendar lock (T8, T9).
- No grant is needed: migration 0037 gives the app its rights on later tables.
- If #113 or another branch took 0050 by then, use the next free number.

### Reading

`findCalendarDays` and `findCalendarDay` both add `changed_years`, an array of `{ repeatYear, startDate, lengthDays }` ordered by `repeat_year`, empty when there is none.
- Build it as one subquery with `jsonArrayFrom` from `kysely/helpers/postgres`, joined on both `tenant_id` and `calendar_day_id`.
  Share it between the two reads, so they cannot differ.
- Why one query and not two: an entry and its changes then come from one moment, and no caller has to remember the second read.
- `CalendarDayRow` gets the new field, and `toCalendarDay` passes it as `changedYears`.
- A `date` inside JSON arrives as `YYYY-MM-DD` text, the same as the column does.

**Who gets this without a change of its own.**
Every caller of `getWorkingCalendar`: `src/requests/live-requests.ts`, `src/requests/request-detail.ts`, `src/requests/list-requests.ts`, `src/requests/commands/fire-escalations.ts`, `src/requests/commands/hand-over-open-work.ts`, `src/requests/commands/reassign-request.ts`, and `src/organization/sla-duration.ts`.
Every caller of `findCalendarDays`: the year list, the suggestions, `addCalendarDay`, `updateCalendarDay`, and `acceptCalendarSuggestion`.

**Cost.**
The number of queries does not change anywhere.
Each entry costs one lookup on the new table's key, inside a query that runs once per list request and once per tenant in a sweep pass.
In the walk, a changed year is looked at once per calendar year the walk enters.

### The year list

`occurrences` gets the two keys straight from `periodsTouching`:

| Key | Value |
|---|---|
| `repeatYear` | the Hijri year for Ramadan and the Eids; the Gregorian year in which the period normally starts for every other yearly entry; null for a one-time entry |
| `changed` | true when that year has its own start date and length |

A changed year is listed under the Gregorian year it now touches, wherever the rule would have put it.

### Deleting a tenant

`calendar_day_changes` goes into `TENANT_DATA_TABLES` directly before `calendar_days`.

### What does not change

- **Erasure:** the table has no text column, so `src/users/core/erasure-columns.ts` stays as it is.
- **Export:** it holds no settings.
- **`updateCalendarDay` and `removeCalendarDay`:** T9, in the same pull request, before anything can write a change.

### Contract, 0.29.0

Set `info.version` to `0.29.0`.
Replace `CalendarDayOccurrence`:

```yaml
    CalendarDayOccurrence:
      type: object
      required: [repeatYear, startDate, endDate, lengthDays, changed]
      properties:
        repeatYear:
          type: [integer, 'null']
          description: |
            Which year of a yearly entry this period is: the Hijri year for `builtIn` `ramadan`, `eid_al_fitr`, and `eid_al_adha`, and for every other entry the Gregorian year in which it normally starts; null for a one-time entry.
            It names the period and is not the year asked for: a period from 30 December 2026 is 2026 in the list of 2027 too, and 2033 has two Eid al-Fitrs, 1454 and 1455.
            Never work it out; use the number given here.
        startDate: { type: string, format: date }
        endDate: { type: string, format: date, description: Inclusive. }
        lengthDays: { type: integer }
        changed: { type: boolean, description: True when this year has its own start date and length instead of the entry's. }
```

## Steps

1. The migration and `pnpm db:types`; the schema test.
2. `insertChangedYear`, then the loader and list tests red, then the reads.
3. The contract, the two keys, and the tests that compare occurrences whole.
4. The deletion list, the profile, and the mutations.

## Tests

### Helper

`insertChangedYear(db, tenantId, dayId, { repeatYear, startDate, lengthDays })` in `test/support/calendar-days.ts` writes one row, with no command and no event, like `insertDay`.

### `test/calendar-day-changes-schema.test.ts`

- Each is refused with its constraint: a second row for the same entry and year (`23505`), a change of an entry that does not exist and one of another tenant's entry (`23503`, `calendar_day_changes_entry`), a year of 1388 and 2201, a start on 1969-12-31 and 2201-01-01, a length of 0 and 367.
- Accepted: the years 1389 and 2200, both end dates, and lengths of 1 and 366.
- Deleting an entry that has a change is refused with `23503`.

### Loader and clock, `working-calendar.test.ts`

One tenant with Eid al-Fitr picked, so yearly from 2027-03-09 for 4 days, and 1448 changed to 2027-03-10, 4 days.
- `getWorkingCalendar` gives `changedYears: [{ repeatYear: 1448, startDate: '2027-03-10', lengthDays: 4 }]`.
- Two changes written in the order 1455, 1448 are read in the order 1448, 1455.
- The deadline, through `addWorkingMinutes` of `src/core/clock-engine/deadline.ts`, 5,400 minutes (10 days of 540) from Sunday 2027-03-07 08:00 in Riyadh:
  - without the change, Eid on Tue 9 to Fri 12 March: Sun 7 (1), Mon 8 (2), Sun 14 to Thu 18 (7), Sun 21 to Tue 23 (10): `2027-03-23T14:00:00.000Z`;
  - with it, Eid on Wed 10 to Sat 13 March: Sun 7 to Tue 9 (3), Sun 14 to Thu 18 (8), Sun 21 and Mon 22 (10): `2027-03-22T14:00:00.000Z`.
- From Thursday 2028-02-24 08:00, with the same change: Eid 1449 stays on Sat 26 to Tue 29 February; Thu 24 (1), Wed 1 and Thu 2 March (3), Sun 5 to Thu 9 (8), Sun 12 and Mon 13 (10): `2028-03-13T14:00:00.000Z`.
- A change of another tenant's Eid is not in this tenant's calendar.

### Year list, `working-calendar.test.ts`

Occurrences compared whole, `repeatYear` and `changed` included.
The dates of 2030 to 2034 come from Node's table and were not checked against a published calendar, so these cases are in a test that says so.

| Entry, with its change | Year | Occurrences |
|---|---|---|
| Ramadan, 1452 to 2030-12-27, 29 days | 2030 | 1451, 2030-01-05 to 2030-02-03, 30 days, not changed; 1452, 2030-12-27 to 2031-01-24, 29 days, changed |
| the same | 2031 | 1452 as above; 1453, 2031-12-16 to 2032-01-14, 30 days, not changed |
| Eid al-Fitr, 1455 to 2033-12-24, 4 days | 2033 | 1454, 2033-01-03 to 2033-01-06, not changed; 1455, 2033-12-24 to 2033-12-27, changed |
| Eid al-Fitr, 1454 to 2032-12-31, 4 days | 2032 | 1453, 2032-01-14 to 2032-01-17, not changed; 1454, 2032-12-31 to 2033-01-03, changed |
| the same | 2033 | 1454 as above; 1455, 2033-12-23 to 2033-12-26, not changed |

### Tests that compare an occurrence whole

- `working-calendar.test.ts`: 1448 and 1449 in "lists Eid al-Fitr in 2027 and ... in 2028".
- `routes.test.ts`: null for the once holiday of 2031, and 1448 and 1449 for Eid al-Fitr; the Eid al-Adha case has the same two years.
  Also in this file: a yearly holiday from 2026-12-30 for 4 days shows 2026 and 2027 in the list of 2027, valid to the contract.
- `add-calendar-day.test.ts` and `update-calendar-day.test.ts`: null and false for the once entries.
- `check-profile.ts`, `yearlyDay`: 1448 for Ramadan and both Eids, 2027 for the other two, and `changed` false.

### Deletion, `delete-tenant-data.test.ts`

The seed also picks Eid al-Fitr (`builtInDay`) and gives its 1448 a changed year (`insertChangedYear`).
The "has a row in every table" test then covers the new table, and the run leaves none of its rows.

## Guards and mutations

| Guard | Where | Test that must fail without it |
|---|---|---|
| tenant and entry in the subquery | the shared subquery in `queries.ts` | the other tenant's change; two entries with different changes |
| the tenant's rows are deleted | `TENANT_DATA_TABLES` | `test/tenant-deletion-schema.test.ts` and the deletion run |

Each run was over the integration files of "Checks" below, 659 tests.
- Give `toCalendarDay` an empty `changedYears` again.
  Result: 6 failed, all in `working-calendar.test.ts` ("a changed year").
- Drop the entry from the subquery's join, so every entry gets all changes of the tenant.
  Result: 1 failed: two entries with different changes. The other tenant's change stays green, because the tenant is still joined.
- Drop the order of the subquery.
  Result: 1 failed: the order test. It first survived (0 failed), because Postgres answers from the key's index, which is already in year order, so the test now reads with index scans off.
- Take the table off `TENANT_DATA_TABLES`.
  Result: 14 failed: `test/tenant-deletion-schema.test.ts` and 13 of `delete-tenant-data.test.ts`.
- Put it after `calendar_days`.
  Result: 13 failed, all in `delete-tenant-data.test.ts`.
- Give `repeatYear` the year asked for: the New Year and 2033 cases fail.
  Result: 7 failed, the New Year and 2033 cases among them.

Every entry ID is unique across tenants, so dropping only the tenant from the join turns no test red; the database rule asks for it in every join.

## Edge cases

- **A one-time entry with a change left in the table:** `periodsTouching` ignores it, and T9 never leaves one.
- **A changed year in no list of its own Gregorian year:** a period moved over New Year is listed in the years it touches only.
- **A tenant deleted while it has changes:** the changes go first, then the entries.

## Acceptance criteria

- A changed year written to the table moves a deadline and is listed as changed; the year after it is not.
- No deadline and no date of a tenant without changes moves; the answer key and `test/nfr7-real-requests.test.ts` pass unedited.
- Deleting a tenant removes its changed years.

## Checks

```
pnpm infra:up
pnpm db:types
pnpm vitest run --project integration src/organization test/calendar-day-changes-schema.test.ts test/tenant-deletion-schema.test.ts test/calendar-edits.test.ts test/nfr7-real-requests.test.ts
node test/profile/check-profile.ts before-restart   # against compose.e2e.yaml
systemd-run --user --wait --pipe --quiet --same-dir -E PATH="$PATH" -E HOME="$HOME" pnpm check
```

`docs/test-profile.md`, "Changes", one entry: each occurrence of `GET /calendar/days` has `repeatYear` and `changed`; no date and no deadline moved (issue #112).

## Commit

`feat(calendar): store changed years (contract 0.29.0)`

Body: one year of a yearly entry can have its own start date and length in the database, and the clock, the year list, and the deletion of a tenant honour it; no operation writes one yet.
Stage the files by name, with this spec, its results, and the tick of T7.

## Out of scope

- What an edit or a removal of the entry does with its changed years (T9).
- The operations that write a changed year (T8).
- Skipping a year; see "Deferred" in the plan.
