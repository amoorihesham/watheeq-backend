# T3 The entry's table

Plan: [tenant-calendar.md](../tenant-calendar.md), pull request 1b-2.
Needs: [T13](T13-calendar-test-helper.md).
Status: built.

## Goal

The table holds an entry as a name in two languages, a first date, a length, and "once" or "yearly".
Existing tenants get the five built-in entries as yearly ones and keep their own days.

## Read first

- The plan: "Existing rows".
  The condition there still holds: if any real tenant exists, stop and ask the owner.
- `migrations/0001_tenancy.sql`: `calendar_days` today.
- `migrations/0024_sections.sql` and `migrations/0025_*.sql`: how a name's rules are written in SQL.
  Copy the character pattern from the bytes of the file, not from a screen: it holds invisible characters.
- `test/operator-events-schema.test.ts`, "the backfill of 0034": how a migration is tested on old rows.
- `.claude/rules/database.md`: a rule the code depends on is also a constraint.

## Files

- add `migrations/0049_calendar_entries.sql`.
- change `src/platform/db/schema.ts`: regenerate it with `pnpm db:types`, never by hand.
- change `src/users/core/erasure-columns.ts`: `calendar_days.label` goes; `calendar_days.name_ar` and `calendar_days.name_en` are `never_personal`.
- change `src/organization/queries.ts`: every query on `calendar_days` uses the new columns.
- change `src/organization/working-calendar.ts`: a stored row becomes a `CalendarDay` with no translation.
- change `src/core/calendar/calendar-day.ts`: `isBuiltInDay` goes, since the column has a type now; nothing else reads it.
- change `test/support/calendar-days.ts`: the new shape inside, the same signatures outside.
  `insertDay` always writes `built_in` null: with `hours` it is the company's own one-time seasonal entry, since writing `ramadan` would break `calendar_days_built_in_key` for a tenant that has the built-in one.
- add `test/calendar-entries-migration.test.ts`.

## Behaviour

### The table after 0049

| Column | Type | Rule |
|---|---|---|
| `tenant_id`, `id` | as today | |
| `kind` | `calendar_day_kind`: `holiday`, `seasonal_hours` | |
| `built_in` | new enum `built_in_day`: the five codes; null for the tenant's own | |
| `name_ar`, `name_en` | text, not null | trimmed, not empty, at most 100 characters, the section name's character rule |
| `start_date` | date, not null | 1970-01-01 to 2200-12-31, the limits of T4's rule |
| `length_days` | integer, not null | 1 to 366 |
| `repeats` | new enum `calendar_day_repeats`: `once`, `yearly`; not null | |
| `hours_start`, `hours_end` | as today | the check of 0001 stays |

`label` and `end_date` are dropped; the check on them goes with them.

Named constraints, so that a test can say which one refused:
- `calendar_days_built_in_key`: unique on `(tenant_id, built_in)`; rows with no mark never clash.
- `calendar_days_start_date`: `start_date` from 1970-01-01 to 2200-12-31.
- `calendar_days_length`: `length_days` from 1 to 366.
- `calendar_days_yearly_length`: a yearly entry has at most 353 days when `built_in` is `ramadan`, `eid_al_fitr`, or `eid_al_adha`, and at most 365 otherwise.
- `calendar_days_built_in_kind`: `ramadan` is `seasonal_hours`, and the other four are `holiday`.
- `calendar_days_names_trimmed`, `calendar_days_names_length`, `calendar_days_names_no_control_characters`.

### The migration, in this order

1. Delete the built-in rows: kind `ramadan` with label `ramadan`, and kind `holiday` with label `eid_al_fitr`, `eid_al_adha`, `founding_day`, or `national_day`.
2. `ALTER TYPE calendar_day_kind RENAME VALUE 'ramadan' TO 'seasonal_hours'`.
   It works inside the file's transaction, and the rows follow by themselves.
3. Add the new columns, nullable, and fill them for the rows left:
   - `built_in` null, `repeats` `once`, `length_days` = `end_date - start_date + 1`.
   - `name_en`: the label with underscores turned into spaces, trimmed, first letter in upper case.
     `company_day`, and a label of underscores only, give "Company holiday", or "Seasonal hours" for seasonal hours.
   - `name_ar`: `إجازة الشركة` for a holiday, `ساعات عمل موسمية` for seasonal hours.
4. Set the columns not null, drop `label` and `end_date`, and add the constraints.
   A row longer than 366 days breaks `calendar_days_length`, and a row of the tenant's own that starts before 1970 or after 2200 breaks `calendar_days_start_date`; either undoes the whole file, and that is meant.
5. Insert the five entries for each row of `working_calendars`, `yearly`, as literal values:

| `built_in` | Names | Start | Days | Hours |
|---|---|---|---|---|
| `national_day` | `اليوم الوطني`, `National Day` | 2026-09-23 | 1 | |
| `ramadan` | `رمضان`, `Ramadan` | 2027-02-08 | 30 | 10:00 to 16:00 |
| `founding_day` | `يوم التأسيس`, `Founding Day` | 2027-02-22 | 1 | |
| `eid_al_fitr` | `عيد الفطر`, `Eid al-Fitr` | 2027-03-09 | 4 | |
| `eid_al_adha` | `عيد الأضحى`, `Eid al-Adha` | 2027-05-16 | 4 | |

The file's header comment says what is lost on purpose, that no event is written because no person changed a setting, which old rows stop it, and that it may only run while no real tenant exists.

### Reading and writing

- `queries.ts` has one list of columns and one function from an entry to column values, used by `insertCalendar`, `insertCalendarDay`, and `updateCalendarDayRow`.
  `updateCalendarDayRow` never writes `built_in`: the mark is set when the row is made.
- `findCalendarDaysTouching` and `findOtherRamadanRanges` go.
  T4 reads all entries of the tenant with `findCalendarDays` and works out years and overlaps in code.
- `toCalendarDay(row)` in `src/organization/working-calendar.ts` is exported; T4 uses it for the list and for the overlap check.
  `changedYears` is empty until 1d.
  The error for seasonal hours without hours stays.

## Tests

`test/calendar-entries-migration.test.ts`, integration: migrate a copy up to 0048, insert rows, run 0049, and compare all rows of `calendar_days` without their IDs.

Before, for tenant "Old":

| kind | label | start | end | hours |
|---|---|---|---|---|
| holiday | `eid_al_fitr` | 2027-03-10 | 2027-03-14 | |
| ramadan | `ramadan` | 2027-02-08 | 2027-03-08 | 09:00 to 14:00 |
| holiday | `company_day` | 2026-11-19 | 2026-11-19 | |
| holiday | `year_end` | 2026-12-30 | 2027-01-02 | |
| ramadan | `summer_hours` | 2027-07-01 | 2027-08-31 | 07:00 to 14:00 |
| holiday | `ramadan` | 2027-02-07 | 2027-02-07 | |

After, besides the five rows above:

| kind | names | start | days | repeats | hours |
|---|---|---|---|---|---|
| holiday | `إجازة الشركة`, `Company holiday` | 2026-11-19 | 1 | once | |
| holiday | `إجازة الشركة`, `Year end` | 2026-12-30 | 4 | once | |
| seasonal_hours | `ساعات عمل موسمية`, `Summer hours` | 2027-07-01 | 62 | once | 07:00 to 14:00 |
| holiday | `إجازة الشركة`, `Ramadan` | 2027-02-07 | 1 | once | |

- Tenant "Empty", with a working calendar and no day: exactly the five rows.
- Tenant "Deleted", a `tenants` row with no working calendar: no row.
- `audit_events` has as many rows as before.
- In a second database: one holiday from 2026-01-01 to 2027-01-02 (367 days) makes `migrate` reject with `calendar_days_length`, and `calendar_days` still has `label`.
- In two more: one own holiday on 1969-12-31, and one on 2201-01-01, make it reject with `calendar_days_start_date`, and `calendar_days` still has `label`.

One refused row for each constraint, inserted directly, matching the constraint's name:
- a second `ramadan` for one tenant, while a second tenant may have one;
- `start_date` 1969-12-31 and 2201-01-01, and 1970-01-01 and 2200-12-31 accepted;
- `length_days` 0 and 367;
- yearly, 366 days with no mark; yearly, 354 days with `eid_al_fitr`, `eid_al_adha`, and `ramadan`; and 365 and 353 accepted;
- `eid_al_fitr` as seasonal hours, and `ramadan` as a holiday;
- a name with a space in front, one of 101 characters, and one holding U+202E.

`erasure-columns` has its own walk over the real columns: it fails if a column is missing from the list or gone from the table.

**Mutations.**
- Drop the unique constraint: the second `ramadan` row is stored, and its test fails.
  Result: 1 of 25 failed: "lets a tenant have a built-in entry once, and another tenant too".
- Drop `calendar_days_yearly_length`: its two refused rows fail.
  Result: 2 of 25 failed: the yearly entry of 366 days and the yearly Eid al-Fitr of 354 days.
- Leave the `kind` out of step 1's condition: the holiday labelled `ramadan` is lost, and the test fails.
  Result: 1 of 25 failed: "puts the five yearly entries in place of the built-in rows and keeps its own days once".
- Drop `calendar_days_start_date`: its two refused rows and its two stopped migrations fail.
  Result: 4 of 25 failed: the starts on 1969-12-31 and 2201-01-01, and both "stops on calendar_days_start_date" cases.

The three rows added after the review were each proved in a scratch copy of the repo with one constraint altered in its copy of 0049, run against throwaway test databases; the migration on disk was not edited.
- Take `eid_al_adha` out of the 353-day list of `calendar_days_yearly_length`.
  Result: 1 of 28 failed: "refuses a yearly Eid al-Adha of 354 days".
- Take `ramadan` out of that list.
  Result: 1 of 28 failed: "refuses a yearly Ramadan of 354 days".
- Let `calendar_days_built_in_kind` accept `ramadan` as a holiday.
  Result: 1 of 28 failed: "refuses a Ramadan as a holiday".

## Edge cases

- A tenant that has its own holiday on a built-in date keeps it: two holidays on one day are one day off.
- A one-time own season may share days with the new Ramadan; Ramadan wins.
- Two own seasons cannot share a day after the migration, since two Ramadan ranges could not before it.

## Checks

```
pnpm infra:up
pnpm db:migrate && pnpm db:types
pnpm vitest run --project integration test/calendar-entries-migration.test.ts src/platform/db
```
The whole of `pnpm check` passes only with T4 and T5 in place.

## Commit

With T4 and T5, in one commit; see T5.

## Out of scope

- The table of changed years (0050, T7).
- The commands and the default entries (T4 and T5).
