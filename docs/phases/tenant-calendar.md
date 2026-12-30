# Tenant calendar: named holidays, seasonal hours, and yearly repeats (backend)

Inputs: issue [#112](https://github.com/amoorihesham/watheeq-backend/issues/112) as the owner widened it, [prd.md](../prd.md) FR-1.2, FR-1.3, FR-1.6, FR-1.7, and FR-1.11, [ADR 0005](../decisions/0005-audit-ids-only.md), contract [openapi.yaml](../../contracts/openapi.yaml) v0.25.0.
Status: done, merged 2026-12-30 as #117 to #121 and #123 to #126.
No `handoff` issues: the owner chose one comment on #112 for all contract versions up to 0.32.0 (2026-12-30).
The reminder of FR-1.14 is not built and has no issue; the comment on #112 says so.
Specs: [T1](tenant-calendar/T1-hijri-dates.md), [T2](tenant-calendar/T2-periods-and-clock.md), [T13](tenant-calendar/T13-calendar-test-helper.md), [T3](tenant-calendar/T3-entry-table.md), [T4](tenant-calendar/T4-entry-commands.md), [T5](tenant-calendar/T5-default-entries.md), [T6](tenant-calendar/T6-profile-and-design.md), [T11](tenant-calendar/T11-suggestions.md), [T14](tenant-calendar/T14-empty-start.md), [T7](tenant-calendar/T7-changed-years.md), [T9](tenant-calendar/T9-edit-keeps-changed-years.md), [T8](tenant-calendar/T8-change-one-year.md), [T10](tenant-calendar/T10-no-work-left.md), [T12](tenant-calendar/T12-pause-across-a-season.md), [T15](tenant-calendar/T15-close-as-long-as-you-want.md), [T16](tenant-calendar/T16-shortest-working-day.md).
Needs: branch `feat/user-timezone` (contract 0.25.0, migration 0048), which is stacked on `docs/tenant-admin-submit`.

## Goal

A company keeps its own calendar of holidays and seasonal working hours, each with an Arabic and an English name, a start date, a length in days, and "once" or "every year".
Ramadan and the two Eids find their own date each year, and every running deadline follows the calendar.

## Decided by the owner

2026-12-30, verbatim, in order:
- "we must solve that from the root the pre-defined list (2 Eid, National days, etc) with the ability for each tenant to defined the custom off days"
- "the server generates a random codes for each holiday and the client send the arabic and english name for the custom holiday ?"
  Answered: the two names yes; no random code, because `id` already is one.
- "also we want the calender to support the seasonal working hours"
- "no also the tenant choose how the dates work say a holiday at 20 feb tenant-annivarsary he choose is that one time holiday or reapeat each year at the same time"
- "Write the plan", said to an earlier design.
- "let's simplify that the admin provide the holiday name in both locles, repeat one time or yearly, and the holliday length in days, that's also apply for the pre-defined list and seasonal hours."
- "Ramadan is a seasonal working hours, eids is a yearly holidays."

- "built-ins are offered as suggestions to every tenant who didn't pick them", on how a tenant gets a built-in entry back after deleting it.
- "b", on the calendars that already exist, put to the owner as: replace the built-in rows with the new yearly ones; the company's own days stay; edits to built-in days are lost.
  It is right because the roadmap says nothing is deployed, so only development and test data is affected, and it would switch if any real customer had a calendar.
- "b", on what a brand-new company's calendar starts with, put to the owner as: it starts empty, and the five built-in entries are suggestions to pick.
  Every day off is then the company's own choice, and until someone picks them, deadlines count Eid as working days.

Also decided, on the question how a yearly Ramadan or Eid repeats: (b), it follows the Hijri (Umm al-Qura) calendar, and the server works out each year's date.

The design, settled:

1. There are two kinds: a holiday (days off), and seasonal hours (a period with its own hours; the work days do not change).
   Ramadan is a seasonal-hours entry.
2. Every entry has `nameAr`, `nameEn`, a start date, a length in calendar days (weekends included), and `repeats`: once or yearly.
   Seasonal hours also have hours.
   The client sends no label and no end date.
3. Five entries are built in: Ramadan, Eid al-Fitr, Eid al-Adha, Founding Day, and National Day.
   They arrive with both names filled in, the tenant may edit them, and the server marks them itself.
4. Yearly means the same Hijri day and month for Ramadan and the two Eids, and the same Gregorian day and month for everything else.
5. One year of a yearly entry can be moved or given another length without touching the other years.
   This is needed because the official Eid follows the moon sighting and can move by a day.
6. One winner per day: holiday, then Ramadan, then other seasonal hours, then normal hours.
   Two seasons may not share a day in any year, but Ramadan may overlap a season, since it moves through the year.
7. An edit or a delete covers every year, and a yearly entry starts at its first date, never earlier.
   A period may cross New Year, and a yearly 29 February falls on 28 February in other years.
8. Each tenant has its own calendar; there is no shared Watheeq list.
9. FR-1.7 stays: one SLA working day is the normal day's length, so a season never cuts real working time.
   A calendar change moves open and waiting requests only, because closed and rejected ones have no clock.
10. Names stay out of the record of changes.
11. A built-in entry the tenant does not have is offered as a suggestion, and picking it adds the yearly entry with the server's mark.
    A tenant has each built-in entry at most once.
12. A new tenant starts with its zone, work days, and working hours, and with no holiday and no Ramadan hours: all five built-in entries are suggestions.
    An existing tenant gets the five yearly entries in place of its old built-in rows, and keeps its own days.

## In scope

- The new entry in the contract, the database, the commands, and the clock.
- The Hijri repeat, and the change of one year.
- Replacing the stored built-in rows of existing tenants, keeping their own days, and the empty start of a new tenant.
- Built-in entries as suggestions.
- The wording of `prd.md`, `design.md`, and `test-profile.md`.

## Out of scope

- Skipping a year; see "Deferred".
- The reminder to check the expected dates (FR-1.14 below), which is its own task.
- Half days, other work days in a season, and holidays for one section or one person.
- Issues #113 and #114, and every screen.

## Exit criteria

1. The IT-Admin adds "ذكرى التأسيس" / "Company anniversary", 20 February, 1 day, yearly, and sees it in the lists of 2027, 2028, and 2040, but not of 2026.
2. The same entry added as once shows in its own year only.
3. A new tenant has no entry and five suggestions, and a deadline crossing Eid counts it as working days.
   Once the IT-Admin picks Eid al-Fitr, the lists show it on 9 March 2027 and on 26 February 2028 without anyone adding a year, and the deadline moves.
4. The IT-Admin moves the Eid al-Fitr of 2027 by one day: deadlines crossing it move, and the Eid of 2028 stays on 26 February.
5. The list of 2030 shows two Ramadans and the list of 2033 two Eid al-Fitrs, and either one can be changed alone.
6. The IT-Admin adds summer hours of 07:00 to 14:00 from 1 July for 62 days, and a request crossing 1 July gets the hand-counted deadline.
7. A second season sharing a day with the first in any year is refused, and one that meets only Ramadan is accepted.
8. An entry without one of its names, or a label or end date sent by a client, is refused with an error on the right field.
9. After the upgrade an existing tenant has the five built-in entries, yearly, and every day of its own with the same first day, last day, and hours.
   What it had changed or removed among the built-in days is lost on purpose.
10. The record of changes shows who added, changed, or removed an entry or one of its years, and never shows a name.
11. The IT-Admin deletes Eid al-Adha, sees it among the suggestions, picks it, and it is back with its Hijri dates; until it is picked, no deadline counts it.
12. The IT-Admin closes the company for all of 2028: it is accepted, the request pages open, and a deadline that crosses it lands after 2028.

## Root cause

`label` does two jobs: a translation key for the built-in days, and a makeshift name for a company's own day.
Its pattern takes any lowercase code, so the server cannot tell the two apart.
Reproduced earlier on the e2e profile: `POST /calendar/days` with `name` is 422 `unknown_field`, and Arabic text in `label` is 422 `invalid_format`.

## What exists today

- `calendar_days` (`migrations/0001_tenancy.sql`) holds a kind (`holiday` or `ramadan`), a free `label`, a date range, and optional hours.
- `src/core/calendar/working-calendar.ts` walks the calendar day by day and compares each date with every stored range.
  The walk has no end date, and throws after 366 days with no working day.
- `getWorkingCalendar` loads every stored day on each clock read; no deadline is stored.
- `src/organization/core/default-calendar.ts` works out Umm al-Qura dates through `Intl`, for the two Hijri years around the tenant's creation, by converting every day of both years.
- Every calendar write locks the tenant's `working_calendars` row before it reads or writes a day.
- Section names are the precedent for short text: trimmed, 1 to 100 characters, no control or text-direction override characters, checked in the contract, in code, and in the database (migration 0025).
- Nothing is deployed yet: the roadmap puts the first deployment after the build, so the rows to move are in development and test databases.

Found while reading: a holiday that leaves more than 366 days in a row without work is accepted, and every clock read of that tenant then throws.
The limit of 366 days on one entry does not stop it, because the weekends beside a holiday count too: 365 days once from a Sunday is already too long.
T10 refused such a calendar; T15 fixes the walk instead, so that every closure can be accepted.

### What Node's Hijri calendar covers

Checked by running Node 26.14 (ICU 78.3), the version this repo uses:
- `Intl` has its own Umm al-Qura table for the Hijri years 1300 to 1600, that is up to 25 November 2174.
  Outside it, `Intl` silently answers with the arithmetic Hijri calendar.
- From 1965 to 2205 every month it gives has 29 or 30 days, with no gap.
- Finding one Hijri date takes about 7 microseconds: an arithmetic estimate was never more than 2 days off.
- 2030 holds two Ramadans (5 January and 26 December), 2033 two Eid al-Fitrs (3 January and 23 December), and 2039 two Eid al-Adhas (5 January and 26 December).
  No year from 1970 to 2200 is without one of the three.
- Ramadan has 29 days in 1448, 1449, and 1450, and 30 in 1451.

## Approach

### One entry, one rule

One row holds the start date, the length, and `repeats`.
One pure function in `src/core/calendar/` answers "which periods of this entry touch Gregorian year Y", and both the clock and the year list call it, so a list and a deadline cannot disagree.
- **Once:** the one period.
- **Yearly, Gregorian:** the start date's day and month in each year from the first.
- **Yearly, Hijri:** the start date turned into its Hijri day and month, then turned back in each Hijri year from the first.
  A 30th falls on the 29th in a month that has only 29 days.
- A changed year replaces the period the rule gives for that year.

A company that starts its Eid on 29 Ramadan therefore moves the entry's start date once, and gets that every year.

**Cost.**
Each walk keeps the periods of the calendar year it is in, and works them out again only when it enters another year.
A Hijri date never changes, so each one is worked out once per process and kept; all three days over 230 years took 5 ms.

**The years covered.**
Dates stay limited to 1970 to 2200, the years the list already takes.
After November 2174 the Hijri dates are arithmetic and may be a day or two off the official calendar, which the contract says; no running deadline reaches that far.

Rejected: one row per future year, which needs a job to add years and makes one edit change many rows.

### Naming one year

Each period of a yearly entry has a `repeatYear`: the Hijri year for Ramadan and the Eids, and the Gregorian year in which it normally starts for everything else.
Why not the Gregorian year for all: 2033 holds two Eid al-Fitrs, but 1454 and 1455 name one each.
The client never works it out; it sends back the number the list gave.

One mechanism serves every yearly entry.
It costs no more than a Hijri-only one, since only the number's meaning differs, and limiting it would add a refusal.

### Changing one year

- `PUT /calendar/days/{id}/years/{repeatYear}` with `startDate` and `lengthDays`: 200 with that year's period.
- `DELETE` on the same path: 204, and the year follows the rule again; 204 too when it was not changed.
  409 `invalid_transition` when its expected dates were taken meanwhile, by another season or by a changed neighbour.
  Why it can be refused: letting it through would put two seasons on one day, or two years of one entry out of order; changing the other one first always helps.
- Both need `org.manage`, like the other calendar writes, and are refused in a read-only tenant.
- 404 when the entry is not the tenant's, is one-time, or has no such year.
- The new period must start after the year before it ends, and end before the year after it starts, so two years can neither overlap nor change places; and a season's year may not share a day with another season: 422 `overlaps` on `startDate`.
  For the entry's first year, the year before is the one it would have had.
  The first year may therefore start before the entry's own first date, since the moon can be seen a day early.
- Names and hours are the entry's and cannot differ in one year.

The changes live in a new table, `calendar_day_changes`: tenant, entry, repeat year, start date, and length, with the first three as its key.

**When the whole entry is edited later:**
- A changed year keeps its own start date and length, because the tenant decided that year on its own.
- A change is dropped when its year no longer exists: the entry became one-time, now starts later, or would now expect that year after 2200.
  The event lists the dropped years.
- When the edit would move the expected start of a changed year by more than 183 days, it is refused with `overlaps` on `startDate`: the change would go with another period.
- When the new rule would run into or past a year the tenant changed, the edit is refused with `overlaps` on `startDate`, so a correction never disappears silently.
- Deleting the entry deletes its changes.

### What the year list returns

This is where the two sides are most likely to disagree, so it is settled here.

```json
{
  "id": "01933b71-0000-7000-8000-0000000000c2",
  "kind": "holiday",
  "builtIn": "eid_al_fitr",
  "nameAr": "عيد الفطر",
  "nameEn": "Eid al-Fitr",
  "repeats": "yearly",
  "startDate": "2027-03-09",
  "lengthDays": 4,
  "hours": null,
  "occurrences": [
    { "repeatYear": 1454, "startDate": "2033-01-03", "endDate": "2033-01-06", "lengthDays": 4, "changed": false },
    { "repeatYear": 1455, "startDate": "2033-12-24", "endDate": "2033-12-27", "lengthDays": 4, "changed": true }
  ]
}
```

- `startDate` and `lengthDays` of the entry are the rule, the same in every year; `PUT /calendar/days/{id}` takes them back.
- `occurrences` are the periods touching the year asked for, whole and not cut at New Year; the client shows these, and changes one through its `repeatYear`.
- `endDate` is there to read only.
- `changed` says that the year was moved or given another length.
- A one-time entry has one occurrence with `repeatYear` null.
- An entry is listed once, ordered by its first occurrence's start, then its ID.
- The replies of `POST` and `PUT` on an entry have no `occurrences`, because no year was asked for.

**The built-in mark** is readable as `builtIn`: one of `ramadan`, `eid_al_fitr`, `eid_al_adha`, `founding_day`, `national_day`, or null.
Why: a client must know which entries repeat by the Hijri calendar and which one is Ramadan, and a name the tenant may edit cannot tell it.
Sent by a client it is 422 `unknown_field`.

### Ramadan's length

The built-in Ramadan is 30 days from 1 Ramadan.
In a 29-day year the 30th day is the first day of Eid, and a holiday wins, so nothing changes.
Why 30 and not 29: with 29, the last day of a 30-day Ramadan would count 9 hours instead of 6, and the deadline would come too early.
It also means that when the moon sighting makes Ramadan a day longer, moving the Eid alone is enough.
If the tenant removed Eid al-Fitr or moved it later, 1 Shawwal has Ramadan hours in a 29-day year; the IT-Admin can give that year 29 days.

### Refusals

All are 422 `validation_failed`, with codes the contract already has.

| Case | Field | Code |
|---|---|---|
| `label`, `endDate`, or `builtIn` sent | that field | `unknown_field` |
| A name missing or only spaces | the name | `required` |
| A name empty, over 100 characters, or with a control or text-direction override character | the name | `too_short`, `too_long`, `invalid_format` |
| A length under 1, or over 84,371 (1970-01-01 to 2200-12-31) | `lengthDays` | `too_small`, `too_large` |
| A one-time entry that ends after 2200-12-31 | `lengthDays` | `invalid_value` |
| A yearly length that can reach the entry's own next year: over 365, or over 353 for Ramadan and the Eids | `lengthDays` | `invalid_value` |
| Hours on a holiday, none on seasonal hours, or shorter than 60 minutes (T16) | `hours` | `invalid_value` |
| Working hours shorter than 60 minutes, on `PUT /calendar` (T16) | `workingHours` | `invalid_value` |
| Another kind for a built-in entry | `kind` | `invalid_value` |
| A date outside 1970 to 2200 | `startDate` | `invalid_value` |
| Two seasons on one day in any year, Ramadan excepted | `startDate` | `overlaps` |
| A changed year that is not between the years before and after it | `startDate` | `overlaps` |

Every key is required in `POST` and `PUT`, with `hours` null for a holiday.
Why: `PUT` replaces the entry, so a forgotten `repeats` would silently turn a yearly holiday into a one-time one.

**Why 365 and 353.**
The clock looks back only one repeat year (T2), so a yearly period must end before the next one starts.
Two starts are at least 365 days apart in the Gregorian calendar, 29 February included, and at least 353 in Node's Hijri calendar.
That was checked for every Hijri day from 1389 to 1625; the 353 comes from a 30th that falls on the 29th.
The database holds the same limit.

**Seasons in any year.**
Both seasons repeat by the Gregorian calendar, so nine years from the later of the two first years are compared when no year was changed.
With changed years the range starts at the earliest change if that is earlier, and its nine years are counted from after the last change.
Why: nine years that were all changed would hide a clash in the tenth.
Any nine years hold a leap and a common year, even around 2100, and a clash can depend on 29 February.
On 6,000 random pairs this gave the same answer as comparing every year to 2199.

**Closing for long (Q10, T15).**
A company may close for as long as it wants, once or every year, and no calendar is refused for how little work it leaves.
After 2200-12-31, the last date the calendar holds, no entry counts and the normal week applies, so every clock ends and none can fail.
The walk skips a holiday whole: a clock across 50 closed years takes 0.5 ms and not 14.

### Record of changes

Names never enter an event (ADR 0005).

| Event | Keys |
|---|---|
| `calendar_day.added`, `calendar_day.removed` | `kind`, `builtIn`, `repeats`, `startDate`, `lengthDays`, `startTime`, `endTime` |
| `calendar_day.updated` | `builtIn`, the from and to pair of each other key above, `namesChanged` (true or false), and from 1d-1 on `droppedYears` |
| `calendar_day.year_changed`, `calendar_day.year_reset` (new) | `builtIn`, `repeatYear`, and the from and to pairs of the start date and the length |

Older events keep `label`, `endDate`, and the kind `ramadan`, because the table is append-only; the contract says so.

### Locks

There is no new lock order.
Every write, the two new ones included, takes the calendar row first, then reads the entry and its changes again under it.
Two writes on one entry, or two seasons added at once, therefore run one after the other, and a change to a deleted entry is 404.

### Suggestions

A suggestion is worked out, never stored: it is a built-in entry of the server's list that the tenant has no entry for.
So a deleted built-in entry is a suggestion again at once, and one added to the product later is a suggestion for every tenant.
The clock reads stored entries only, so a suggestion can never count.

- `GET /calendar/suggestions` lists them by next expected date, then by `builtIn`.
  Each has `builtIn`, `kind`, `nameAr`, `nameEn`, `repeats` (`yearly`), `startDate`, `lengthDays`, and `hours`.
- `startDate` is the first expected period whose last day is today or later in the tenant's time zone, so a Ramadan already running is offered from its first day.
- `POST /calendar/suggestions/{builtIn}/accept`, with no body, adds exactly that entry: 201 with the entry.
  To change its names, length, or hours, the tenant edits it afterwards.
- Both need `org.manage`.
  In a read-only tenant the list answers and the pick is refused.
- 403 without the permission, and 404 when the tenant already has the entry, because it is then no longer a suggestion.
  A code that is not on the server's list is 404 too: the contract answers every malformed path parameter that way, before the permission is judged.
  Why 404 and not a new 409 code: a second delete of one entry also answers 404, and the client does the same thing in both cases, which is to read the list again.
- The event is `calendar_day.added` with its `builtIn`.
- Two picks at once wait on the calendar row: the first gets 201, the second 404.
  A unique rule on tenant and mark in the database backs this up.

An entry deleted by mistake after this year's date comes back from next year on.
An open request that crossed this year's date then lost that day off; the IT-Admin gets it back by setting the entry's start date to this year's.

### Starting state

A new tenant gets its time zone, work days, working hours, and SLA table as today, and no entry.
All five built-in entries are therefore suggestions from its first minute, with nothing extra to build.
Until the IT-Admin picks them, Eid counts as working days, and Ramadan has normal hours.

**The empty start ships in the same release as the suggestions, and after them: 1c-2 is stacked on 1c-1.**
Before that, a new tenant gets the five entries as yearly ones, which is what it gets today without the end after two years.
So no commit has an empty tenant that cannot pick, and 1b-2 is right on its own.
Rejected: the empty start in 1b-2, which would need a promise about the order of releases instead of a property of the code.

**A tenant is ready without any entry (FR-1.10 does not change).**
Ready means a domain and an active GC; an empty calendar still has work days and hours, so every deadline can be worked out.
The screens can tell that nothing was picked, because the suggestions list has five rows.

**What relied on the default entries:**

| Where | After 1c-2 |
|---|---|
| `buildTenant`, so `provisionTenant` and `createTenant` | writes the calendar row and no entry |
| `src/organization/core/default-calendar.ts` | keeps the zone, the week, and the hours, and no longer needs the date; the five definitions and their next expected date move to a new `core/built-in-days.ts` |
| T1's Hijri dates | used by the suggestions for the next expected date, and by the clock |
| The demo seed, which is also the e2e profile | the IT-Admin of Acme picks all five through the real command, one missing entry at a time, so a second run changes nothing |
| `docs/test-profile.md` | every promised deadline stays: the first day off is 8 February 2027, and the last deadline in the table is 6 December 2026 |
| Phase demos and most tests | no change: they run in November 2026, when no built-in day falls |
| `test/nfr7-real-requests.test.ts` | picks the five at the case's start, so Ramadan 1447 and both Eids of 2026 are there |
| `request-clock.test.ts` and `escalation-rule.test.ts` | write their calendar by hand (T13) |
| `src/organization/commands/delete-tenant-data.test.ts` | its "a row in every table" proof writes its own day (T13), or it would find `calendar_days` empty |
| Provisioning tests | expect no entry |
| `test/support/oversight-seed.ts` | no change: it only needs a November without holidays |

**What the seed's pick changes on the profile.**
Acme picks on 8 November 2026, so its National Day starts on 23 September 2027: the list of 2026 is empty, and the list of 2027 has all five.
Acme's record of changes starts with five `calendar_day.added` events.
Both go on the page and under "Changes".
Why the seed picks at all: Acme stands for a company at work, and a tenant that the suite creates itself shows the empty start.

### Existing rows

**The condition:** no real tenant exists.
If any does before this is released, stop and ask the owner; what follows would lose its edits.
No column needs the two-release removal rule, for the same reason.

**0049, one file for the new shape and the replacement.**
- Every row whose label is a built-in code of its own kind is deleted: `ramadan` on a Ramadan range, and the four holiday codes on a holiday.
- Every other row is the tenant's own and becomes a one-time entry with the same first day, last day, and hours.
  A Ramadan range with another code becomes seasonal hours.
- Its English name comes from its old code: `year_end` becomes "Year end", and `company_day` becomes "Company holiday".
  Its Arabic name is "إجازة الشركة" for a holiday and "ساعات عمل موسمية" for seasonal hours.
- Each tenant that has a working calendar gets the five yearly entries, written in the file as literal values: National Day 2026-09-23, Ramadan 2027-02-08 (30 days, 10:00 to 16:00), Founding Day 2027-02-22, Eid al-Fitr 2027-03-09 (4 days), and Eid al-Adha 2027-05-16 (4 days).
  These are the dates a tenant created in 1448 has today.
- A row of the tenant's own longer than 366 days stops the migration with nothing changed.
  Why: that tenant's clocks already fail, and only development data can hold one.
- The migration writes no event, because no person changed a setting.

**Lost on purpose:** a moved or longer Eid, other Ramadan hours, a removed built-in day (it comes back), and any built-in day before the first dates above.
A deadline of an open request in development data may therefore move.

**0050** adds the table of changed years.

### What does not need work

- **Tenant export:** it holds no settings (FR-8.12b); only the new event keys appear in it.
- **Erasure:** the two name columns are `never_personal`, like section names, and `calendar_days.label` leaves the list.
  The table of changed years has no text column.
- **Tenant deletion** needs one line: the new table goes on the list before `calendar_days`.

## Requirement changes for the owner to see

These change `prd.md`; the first two change what was promised.

- **FR-1.11 is replaced.**
  Adding years on 1 Muharram is no longer needed, because every year's date is worked out.
  > **FR-1.11.** The system must work out the expected Umm al-Qura dates of Ramadan, Eid al-Fitr, and Eid al-Adha for every year, without anyone adding a year, and must let the IT-Admin change one year without changing the others.
  > *Check:* a tenant created in 1448 shows the Eid al-Fitr of 1450 on 14 February 2029; moving it by one day leaves the Eid of 1451 on 4 February 2030.
- **FR-1.14, new, not built here:** the reminder that was part of FR-1.11.
  It moves from 1 Muharram, about eight months before Ramadan, to a week before each date, when the IT-Admin can act on it.
  > **FR-1.14.** The system must remind the IT-Admin 7 days before the expected first day of Ramadan, Eid al-Fitr, and Eid al-Adha to check it against the official announcement.
  > *Check:* 7 days before 9 March 2027 the IT-Admin is notified once, and a tenant that removed Eid al-Fitr is not.
- **FR-1.2, three lines replaced by one, in 1c-2.**
  The lines on Ramadan hours, on Founding Day and National Day, and on the two Eids become:
  > - no holidays and no Ramadan hours; the known ones are offered as suggestions (FR-1.13).
  >
  > *Check:* a new tenant shows exactly these values, its list of holidays and seasonal hours is empty, and the IT-Admin can change each value.

  Journey J1 step 3 becomes "The IT-Admin registers the company's email domains, adjusts the working calendar from its defaults, and picks the holidays the company keeps."
  Until 1c-2 the old lines stay true, because a new tenant still gets those days.
- **FR-1.13, new, in 1c-2.**
  > **FR-1.13.** The system must offer the IT-Admin every known holiday and Ramadan that the tenant's calendar does not have as a suggestion with its next expected date, all of them for a new tenant, and must count each one only once it is picked.
  > *Check:* a new tenant is offered Ramadan, both Eids, Founding Day, and National Day, and no deadline counts one before it is picked; after Eid al-Adha is removed it is offered as a suggestion and moves no deadline; picking it brings back its date in every year from the next one on.
- **FR-1.3, widened.**
  > **FR-1.3.** The system must let the IT-Admin add, change, and remove holidays and seasonal hours, Ramadan included, each with an Arabic and an English name, a first date, a length in days, and whether it happens once or every year.
  > *Check:* moving Eid by one day shifts the affected deadlines accordingly; a company holiday on 20 February 2027 added as yearly moves a deadline that crosses 20 February 2028, a Sunday, and the same one added as once does not.
- **FR-1.12, new.**
  > **FR-1.12.** The system must count seasonal hours on the same work days, where a holiday wins over Ramadan hours, Ramadan hours win over other seasonal hours, and no two other seasons share a day.
  > *Check:* with summer hours of 07:00 to 14:00 from 1 July, a request accepted at 14:00 on Wednesday 30 June 2027 with one working day (9 hours) is due at 13:00 on Thursday 1 July.

- **FR-1.15, new in 1e, rewritten by T15 (Q10).**
  > **FR-1.15.** The system must let a company close for as long as it wants, once or every year, and its request pages must keep working.
  > *Check:* with a one-time holiday for all of 2028, the request lists open, and a request accepted at 10:00 on Thursday 30 December 2027 with three working days is due at 10:00 on Wednesday 3 January 2029; a yearly holiday of 365 days is accepted too, and the lists still open.
- **FR-1.16, new, in 1f (Q11).**
  > **FR-1.16.** The system must refuse working hours and seasonal hours shorter than one hour.
  > *Check:* hours of 08:00 to 08:59 are refused with an error on the hours, for the normal week and for Ramadan, and 08:00 to 09:00 are accepted.
- **FR-1.10 does not change.**
  A tenant with a domain and an active GC is ready, picked holidays or not.

FR-1.3, FR-1.11, FR-1.12, and FR-1.14 go into `prd.md` with 1b-1, ahead of the code; FR-1.2, FR-1.13, J1, and the reworded check of FR-1.11 (T14) go in with 1c-2.

## Open questions

- **Q1. How a tenant gets a built-in entry back after removing it.**
  Resolution (owner, 2026-12-30): "built-ins are offered as suggestions to every tenant who didn't pick them".
  See "Suggestions".

- **Q2. What a brand-new company's calendar starts with.**
  Resolution (owner, 2026-12-30): "b", it starts empty.
  See "Starting state".

- **Q10 (2026-12-30). How long may a company close?**
  Owner: no limit; any correctly typed number of days is accepted.
  The 366-day limit was set by the plan and never asked as a question.
  It also refused ordinary requests: a one-time holiday for all of 2028 is 367 days without work with the Friday before it.
  See "Closing for long" and T15.

- **Q11 (2026-12-30). What is the shortest working day?**
  Owner: 1 hour everywhere, for normal and seasonal hours.
  They first asked for 8 hours and changed it, because the built-in Ramadan is 6 hours.
  Why it matters: a request keeps its working time when the hours change, so with a day of one minute a week one clock takes seconds and holds up every company's requests.
  See T16.

None is open.

## Defaults taken

- **The kinds are written `holiday` and `seasonal_hours`, and `repeats` is `once` or `yearly`.**
  Why: the owner's words.
- **A pick has no body.**
  Why: the server knows the entry, and one way to edit an entry is enough.
- **A one-time entry ends by 2200-12-31, holidays and seasons alike.**
  Why: technical only; it is the last date the calendar holds, and a number in a request needs a limit.
- **A built-in entry may be set to once.**
  Why: the owner gave the choice to the pre-defined list too.
- **Both names take any language.**
  Why: a brand name may be Latin in both, and a script check would refuse it.
- **Two holidays may share a day,** and season hours may be longer than the normal day.
  Why: both are allowed today, and a day off twice is one day off.
- **Changing a year to the date it already had is stored as a change.**
  Why: it keeps that year in place if the entry is edited later.
- **Putting back a year that was not changed is 204 and writes nothing.**
  Why: the year already is as asked, and a repeated click is no error.
- **A refused put-back is 409, not 422.**
  Why: the call has no body, so no field can be named; the state of the calendar stops it.
- **The two year operations are not in the contract before they are built.**
  Why: a planned operation already has to be classified in the permission walks, which would push 1b-2 further over 30 files.
- **The demo company picks all five.**
  Why: the e2e profile keeps a company at work, with its deadlines as promised.
- **No decision record.**
  Why: nothing is deployed, and yearly entries can be turned back into dated rows by one migration.

## The answer key

`src/core/clock-engine/nfr7-cases.ts` is the hand-counted key of NFR-7, so it changes before the engine does.
Q1 to Q26 keep their deadlines.
The new deadlines were counted by hand, and all but Q37 were also checked with throwaway scripts that share no code with the engine.
The builder counts each one again on paper and writes the working beside it.
The normal day is 08:00 to 17:00, one working day is 9 hours, and each case holds only the entries named in it.

| Case | Entry | Start and duration | Expected |
|---|---|---|---|
| Q27 the second year counts | 23 Sep, 1 day, yearly from 2026 | Wed 2027-09-22 14:00, 1 day | Sun 2027-09-26 14:00 |
| Q28 the year before the first does not | 22 Feb, 1 day, yearly from 2027 | Thu 2026-02-19 14:00, 1 day | Sun 2026-02-22 14:00 |
| Q29 across New Year | 30 Dec, 4 days, yearly from 2026 | Wed 2027-12-29 14:00, 1 day | Mon 2028-01-03 14:00 |
| Q30 29 February in a common year | 29 Feb, 1 day, yearly from 2028 | Tue 2029-02-27 14:00, 1 day | Thu 2029-03-01 14:00 |
| Q31 29 February in the next leap year | the same | Thu 2032-02-26 14:00, 1 day | Mon 2032-03-01 14:00 |
| Q32 an Eid follows the Hijri year | Eid al-Fitr, 4 days, yearly from 2027-03-09 | Thu 2028-02-24 14:00, 1 day | Wed 2028-03-01 14:00 |
| Q33 the second Ramadan of 2030 | Ramadan, 30 days, yearly from 2027-02-08 | Wed 2030-12-25 14:00, 1 day | Thu 2030-12-26 16:00 |
| Q34 a 29-day Ramadan, then Eid | Ramadan and Eid al-Fitr as above | Mon 2027-03-08 14:00, 1 day | Sun 2027-03-14 15:00 |
| Q35 the same without Eid | Ramadan as above | Mon 2027-03-08 14:00, 1 day | Wed 2027-03-10 09:00 |
| Q36 one year moved by a day | as Q34, with the Eid of 1448 on 2027-03-10 | Mon 2027-03-08 14:00, 1 day | Sun 2027-03-14 09:00 |
| Q37 the year after it is not moved | as Q36 without Ramadan | Thu 2028-02-24 14:00, 1 day | Wed 2028-03-01 14:00 |
| Q38 entering a season | summer, 1 Jul 2027, 62 days, 07:00 to 14:00 | Wed 2027-06-30 14:00, 1 day | Thu 2027-07-01 13:00 |
| Q39 wholly inside, FR-1.7 | summer | Sun 2027-07-04 07:00, 2 days | Tue 2027-07-06 11:00 |
| Q40 leaving a season | summer | Tue 2027-08-31 10:00, 1 day | Wed 2027-09-01 13:00 |
| Q41 holiday over Ramadan over season | winter, 1 Nov, 120 days, 09:00 to 15:00, yearly from 2026; Ramadan; Founding Day | Mon 2028-02-21 13:00, 1 day | Wed 2028-02-23 16:00 |
| Q42 a season's second year, past New Year | winter | Thu 2027-12-30 14:00, 1 day | Mon 2028-01-03 11:00 |
| Q44 a holiday early in the next year | 3 Jan, 1 day, yearly from 2026 | Thu 2027-12-30 14:00, 2 days | Tue 2028-01-04 14:00 |
| Q43 a pause across the season's start | summer; pause from Wed 30 Jun 15:00 to Thu 1 Jul 07:30 | Wed 2027-06-30 10:00, 1 day | Thu 2027-07-01 11:30 |
| Q45 closed for all of 2027 | 1 Jan 2027, 365 days, once | Wed 2026-12-30 10:00, 3 days | Mon 2028-01-03 10:00 |
| Q46 closed for all of 2028 | 1 Jan 2028, 366 days, once | Thu 2027-12-30 10:00, 3 days | Wed 2029-01-03 10:00 |
| Q47 closed for three years | 1 Jan 2027, 1,096 days, once | Wed 2026-12-30 10:00, 3 days | Wed 2030-01-02 10:00 |

`test/nfr7-real-requests.test.ts` replays every case with a pause through the real commands, so Q43 waits for T12, after a season can be added by a command.
Its pause ends at 07:30 and not at 09:00: with 09:00 the deadline is the same when the summer hours are ignored.

## Tasks

Each task is done only when `pnpm check` passes, run outside VS Code's process tree as AGENTS.md says.

### 1a - the engine, no contract change

- [x] T1 Hijri dates ([spec](tenant-calendar/T1-hijri-dates.md))
  - What: a pure module in `src/core/calendar/` that turns a date into its Hijri date and back, keeping what it worked out; the default calendar uses it instead of its own copy.
  - Done when: the default calendar's stored rows are unchanged.
  - Test: the first day of Ramadan and both Eids for 1447 to 1450, typed from a published Umm al-Qura calendar and not from Node; and a 30th in a 29-day month.
  - Needs: nothing.
- [x] T2 Periods of a year, and the clock ([spec](tenant-calendar/T2-periods-and-clock.md))
  - What: add Q27 to Q42 and Q44 to the key and see them fail, then build the function described in "One entry, one rule", changed years included, and use it in the walk with the order of winners.
    Stored rows load as one-time entries for now.
  - Done when: Q1 to Q42 and Q44 match to the minute.
  - Test: the key, and a unit table: before the first year, twice in one year, 29 February in 2029, 2032, and 2100, a changed year, and a changed year that crosses New Year.
    Mutations that must turn a test red: repeat an Eid by its Gregorian date, drop the first-year limit, ignore a changed year, swap Ramadan and season, and keep the first year's periods for the whole walk.
  - Needs: T1.

Tasks keep their first numbers, so the order here is by pull request and not by number.

### 1b-1 - make room (no contract change)

- [x] T13 Tests write calendar days through one helper ([spec](tenant-calendar/T13-calendar-test-helper.md))
  - What: one test helper builds and inserts a company holiday, and the tests that only need "some day off" use it; two clock tests write their calendar by hand; FR-1.3, FR-1.11, FR-1.12, and FR-1.14 go into `prd.md`.
  - Done when: `pnpm check` passes with no change under `src/` except tests, and no test outside the helper and the calendar's own tests names `label` or `end_date` of a day.
  - Needs: T2.

### 1b-2 - the new entry (contract 0.26.0, breaking)

- [x] T3 The new shape ([spec](tenant-calendar/T3-entry-table.md))
  - What: migration 0049, the generated types, the erasure list, and the rule of one entry per tenant and mark.
  - Done when: a database filled at 0048 with a moved Eid, a Ramadan, a `company_day`, a `year_end`, a Ramadan range labelled `summer_hours`, and a holiday labelled `ramadan` holds after it the five yearly entries and the last four as one-time entries, and nothing else.
  - Test: a new migration test with hand-written rows before and after, for that tenant, for one that had removed every built-in day, and for a deleted tenant, which gets nothing.
    Each new check refuses one bad row written directly.
  - Needs: T13.
  - Commit: T3, T4, and T5 go in one commit, because the old commands and the old default calendar cannot write the new shape.
- [x] T4 Add, change, list, and remove ([spec](tenant-calendar/T4-entry-commands.md))
  - What: the contract, the commands, the refusals except the 366-day one, `occurrences` with `startDate`, `endDate`, and `lengthDays`, and the event keys.
    This task adds two guards, the season overlap and the yearly length limit, to the add and update commands: for each, take the call out, see its test fail, and put it back.
  - Done when: exit criteria 1, 2, 6, 7, and 8 hold over HTTP, and an entry sent back as the 2028 list returned it changes nothing.
  - Test: one case per row of the refusal table, the season pairs asked in both orders, a name-only edit, two races, and a yearly holiday that moves a deadline in its second year.
  - Needs: T3.
- [x] T5 The default entries, yearly ([spec](tenant-calendar/T5-default-entries.md))
  - What: a new tenant gets the five yearly entries, each first falling in the Hijri year of its creation or right after that year's first day, as today.
    This holds until T14.
  - Done when: a new tenant's lists show Eid al-Fitr on 9 March 2027 and 26 February 2028, and exit criterion 9 holds for a database upgraded by T3.
  - Test: the five entries at the pinned instant, typed by hand: National Day 2026-09-23, Ramadan 2027-02-08, Founding Day 2027-02-22, Eid al-Fitr 2027-03-09, Eid al-Adha 2027-05-16.
  - Needs: T4.
- [x] T6 Profile and design for the new entry ([spec](tenant-calendar/T6-profile-and-design.md))
  - What: the new shape and the yearly National Day in `test/profile/check-profile.ts` and `docs/test-profile.md`, with a "Changes" entry; the data model line in `design.md`; the amendment of Q9 in `operator-prd.md`.
  - Done when: `node test/profile/check-profile.ts before-restart` passes on a clean profile, with no deadline of the page moved.
  - Needs: T5.

### 1c-1 - suggestions (contract 0.27.0, minor)

- [x] T11 Suggestions ([spec](tenant-calendar/T11-suggestions.md))
  - What: the two operations under "Suggestions"; the five definitions and their next expected date in `core/built-in-days.ts`.
    This task adds the calendar lock to the pick: take it out, see the race test fail, and put it back.
  - Done when: exit criterion 11 holds over HTTP.
  - Test: at the pinned instant (8 November 2026), a deleted National Day is offered on 2027-09-23 and a deleted Eid al-Adha on 2027-05-16; on 20 February 2027 a deleted Ramadan is offered from 2027-02-08; one case per refusal; a deadline that is the same with the entry suggested and moves once it is picked; the walks for permission, isolation, the read-only tenant, and the outgoing GC; and two picks at once, which leave one entry, one 201, and one 404.
  - Needs: T5.
### 1c-2 - the empty start (no contract change)

- [x] T14 The empty start ([spec](tenant-calendar/T14-empty-start.md))
  - What: `buildTenant` writes no entry; the demo seed picks the five as `it@acme.sa` through the real command, only those missing; the tests in the table under "Starting state"; FR-1.2, FR-1.13, and J1 in `prd.md`; the page and check of the profile, with a "Changes" entry.
    FR-1.11 is among the `prd.md` edits, because its check says a tenant created in 1448 shows the Eid al-Fitr of 1450, which an empty start makes untrue.
    Its check becomes: a tenant created in 1448 that picked Eid al-Fitr shows the Eid al-Fitr of 1450 on 14 February 2029; moving it by one day leaves the Eid of 1451 on 4 February 2030.
  - Done when: exit criterion 3 holds over HTTP for a tenant made by `provisionTenant` and one made by the operator's endpoint; a second run of the seed changes nothing, which a new test shows; `check-profile.ts` passes with no deadline of the page moved.
  - Test: a new tenant has no entry and five suggestions at the pinned instant, dates by hand: Ramadan 2027-02-08, Founding Day 2027-02-22, Eid al-Fitr 2027-03-09, Eid al-Adha 2027-05-16, National Day 2027-09-23; a tenant with no entry takes a request to a deadline.
  - Needs: T11.

### 1d-1 - room for a changed year (contract 0.29.0, minor)

- [x] T7 Store changed years ([spec](tenant-calendar/T7-changed-years.md))
  - What: migration 0050, the loader, the deletion list, and `repeatYear` and `changed` in the list.
  - Done when: a changed year written directly to the table moves the deadline and shows in the list as changed, and deleting the tenant removes it.
  - Test: the loader and list tests, with 2030 and 2033 written by hand.
  - Needs: T14.
- [x] T9 Edits of an entry that has changed years ([spec](tenant-calendar/T9-edit-keeps-changed-years.md))
  - What: the rules under "When the whole entry is edited later", for update and remove, with `droppedYears` in the event, the season check with changed years, and the data model line in `design.md`.
    This task adds the order of years to the update command, and extends the season check of the add and update commands.
  - Done when: a longer Eid keeps the length of the changed year, an entry made one-time lists the dropped years in its event, and an edit that would run into a changed year is refused.
  - Test: those cases, with changed years written directly to the table.
  - Needs: T7.

### 1d-2 - change one year (contract 0.30.0, minor)

- [x] T8 The two operations ([spec](tenant-calendar/T8-change-one-year.md))
  - What: change a year and put it back, with their events, and whole numbers in a path, which the server cannot read yet.
    This task adds a guard, the neighbour and season check, to both new commands, and the calendar lock to both.
  - Done when: exit criteria 4 and 5 hold over HTTP, and putting a year back gives the expected date.
  - Test: one case per refusal and each 404; the walks for tenant isolation, the read-only tenant, and the outgoing GC; five races, among them a year changed while its entry is deleted (one success and one 404, or two successes with no row left, never a 500) and while the entry's start is moved.
  - Needs: T9.

### 1e - closing for long (contract 0.31.0, minor)

- [x] T10 The 366-day check, superseded by T15
  - What: reproduce the 500 on the running profile, then the check in six commands: add, update, pick, change a year, put a year back, and `PUT /calendar`; its sentences in the contract, and FR-1.15 in `prd.md`.
    This is a guard: take the call out of each of the six in turn and see its test fail.
  - Done when: the reproduction is refused and the request lists answer 200; a yearly holiday of 365 days, two that fill the year together, and work days cut to one that is always off are each refused; the five built-in entries together pass.
  - Test: those, and two races, each write fine alone: a holiday added while `PUT /calendar` cuts the work days, and a year put back while a holiday is added.
  - Needs: T8, T11.
- [x] T12 The last case
  - What: Q43 through the real commands, in the key and the replay test.
  - Done when: Q43 matches both on the engine and in the replay.
  - Needs: T14.
- [x] T15 A company may close for as long as it wants
  - What: it replaces T10. The walk skips a holiday whole and counts no entry after 2200, so every clock ends; then the check goes from the six commands, and the limits of 366 days from the contract and the database (migration 0051).
  - Done when: closing for all of 2028, refused today on the running profile, is accepted there, the request pages answer 200, and the deadline that crosses it is the hand-counted one.
  - Test: six closures over HTTP, each with a deadline counted by hand, two of them in January 2201; Q45 to Q47; the triage cursor and the sweep with a deadline in 2201.
  - Needs: T10, T12.

### 1f - the shortest working day (contract 0.32.0, breaking)

- [x] T16 The shortest working day is one hour
  - What: working hours and seasonal hours under 60 minutes are refused in the rules, the contract, and the database (migration 0052); FR-1.16 in `prd.md`.
  - Done when: a week of one minute, which makes the request pages take 2 seconds and more on the running profile once Ramadan is removed, is refused there; 60 minutes are accepted and 59 refused on every write that takes hours.
  - Test: the edges by hand, each command and constraint, and a request with the largest SLA on a week of one hour.
  - Needs: T15.

## Pull requests

| Pull request | Branch | Tasks | Shown to someone | Files | Right on its own because |
|---|---|---|---|---|---|
| 1a. Engine | `feat/tenant-calendar` | T1, T2 | Seventeen new hand-counted deadlines pass | 19, built | nothing creates a yearly entry |
| 1b-1. Room | `test/calendar-day-helper` | T13 | Nothing: tests and requirements only | 18 | no product code changes |
| 1b-2. Entries | `feat/calendar-entries` | T3 to T6 | The IT-Admin adds a named yearly holiday and a season | 36, built | a new tenant still gets the five days, now every year |
| 1c-1. Suggestions | `feat/calendar-suggestions` | T11 | A deleted Eid is offered again and comes back | 21 | a new tenant still gets the five days, and a removed one can be picked |
| 1c-2. Empty start | `feat/calendar-empty-start` | T14 | A new company starts empty and picks Eid | 23 | the way to pick is already below it |
| 1d-1. Room for a changed year | `feat/calendar-years` | T7, T9 | Nothing yet: each period in the list names its year | 30 | nothing can change a year yet, and no date or deadline moves |
| 1d-2. Change one year | `feat/calendar-change-year` | T8 | This year's Eid moves by a day and next year's stays | 24, built | the edits below it already treat a changed year right |
| 1e. Closing for long | `fix/calendar-without-work` | T10, T12, T15 | The company closes for all of 2028 and the request pages keep working | 25, built | a clock can no longer fail, whatever is stored |
| 1f. Shortest day | `fix/shortest-working-day` | T16 | A week of one minute is refused | 14, built | it only adds a refusal |

The specs, one per task, are counted; the generated `src/platform/db/schema.ts` is not.
- **1b-1:** the helper, 10 changed tests, `prd.md`, this plan, and the five specs of 1b.
- **1b-2:** the contract, the migration, 11 source files, 14 tests and test helpers, the profile check, 4 docs (`test-profile.md`, `design.md`, `operator-prd.md`, this plan), and the 4 specs, whose result lines are filled in.
- **1c-1:** the contract, 8 source files, 10 tests and test helpers, this plan, and the spec of T11.
- **1c-2:** 4 source files, 14 tests and test helpers, the profile check, 3 docs (`prd.md`, `test-profile.md`, this plan), and the spec of T14.
  Both are listed file by file in their specs; the first estimate of 28 for the two together missed the permission walks and the tests that lean on the default entries.
- **1d-1:** the contract, the migration, 9 source files, 13 tests and test helpers, 3 docs (`test-profile.md`, `design.md`, this plan), and the 3 specs of 1d.
- **1d-2:** the contract, 8 source files, 12 tests, 2 docs (`test-profile.md`, this plan), and the spec of T8.
- **1e:** the contract, the migration, 3 source files, 12 tests and answer-key files, `prd.md`, `codebase.md`, `test-profile.md`, this plan, and the specs T8, T10, T12, and T15: 25.
  It was 29 with T10 alone; T15 takes the check out of the six commands and their tests, so those 12 files leave the diff.
- **1f:** the contract, the migration, 1 source file, 6 tests, `prd.md`, `test-profile.md`, this plan, and the specs T15 (one line) and T16: 14.

**Why 1b was cut in two.**
Counted again with its specs, it came to 41.
The table, the contract, and the commands change shape together, and half of that would not pass `pnpm check`.
What can go first is every test that only happens to write a calendar day, so 1b-1 moves those behind one helper, and 1b-2 changes the helper alone.
1b-2 is still over the 30 where the rule says to cut; stop at 38 and report before going on.

**Why 1c was cut in two.**
At 36 files it was over the 30 where the rule says to cut, so it is cut between its two tasks: 1c-1 is T11 and 1c-2 is T14, stacked on it.
Eight files are in both.
No commit has an empty tenant that cannot pick, because 1c-2 builds on 1c-1.

**Why 1d was cut in two, and why T9 comes before T8.**
Counted again from its specs, the whole of 1d is 42 files, over the limit of 40.
The plan first said to cut at T9, after the operations.
Then the first half would let the IT-Admin change a year that the next edit of the entry overlaps, hides, or leaves behind, so the edits go first and the operations last.
Each half changes the contract, so each has its own version: 0.29.0 and 0.30.0, and 1e becomes 0.31.0.

## Commits

Every commit passes `pnpm check`, and the plan's ticks go in with the task.
1. 1a: built.
2. 1b-1: `docs(plan): start tenants empty and spec the calendar entries` (this file and the five specs), `docs(prd): describe named, yearly, and seasonal calendar entries`, `test(calendar): write calendar days through one helper`.
3. 1b-2: `feat(calendar)!: name, length, and repeats per entry (contract 0.26.0)` with T3, T4, and T5, `docs: describe calendar entries and the yearly profile days`.
4. 1c-1: `docs(plan): spec the calendar suggestions and the empty start` (this file and the two specs), `feat(calendar): suggest missing built-in entries (contract 0.27.0)`.
5. 1c-2: `feat(calendar): start a new tenant with no holidays`.
6. 1d-1: `docs(plan): spec the change of one year` (this file and the three specs), `feat(calendar): store changed years (contract 0.29.0)`, `feat(calendar): keep changed years when an entry is edited`.
7. 1d-2: `feat(calendar): change one year of an entry (contract 0.30.0)`.
8. 1e: `fix(calendar): refuse a calendar with no work left (contract 0.31.0)`, `test(calendar): replay a pause across a season's start`.
   Then, for T15: `docs(plan): let a company close for as long as it wants`, `fix(calendar): give every clock an end`, `feat(calendar): accept a closure of any length`.
9. 1f: `docs(plan): spec the shortest working day`, `fix(calendar)!: refuse hours under one hour (contract 0.32.0)`.

Each branch is stacked on the one before it, and 1a on `feat/user-timezone`.
`feat/calendar-empty-start` is stacked on `feat/calendar-suggestions`.
One other branch sits in between: `feat/resend-invitation` (issue #113, contract 0.28.0) is stacked on `feat/calendar-empty-start`, `feat/calendar-years` is stacked on `feat/resend-invitation`, and `feat/calendar-change-year` on `feat/calendar-years`.
1b-1's branch starts at the tip of 1a, and `feat/calendar-entries` will be created from the tip of 1b-1.
Each pull request opens against the branch below it and moves to `dev` when that one is merged.
If a migration number is taken by then, use the next free one.
1b-2 to 1f ship in one release: before 1c-1 a deleted built-in entry cannot come back, and before 1d-2 one year of an Eid cannot be corrected.

## What the frontend is told, and when

Each of these waits for the owner's explicit ask, as do every push, pull request, and issue comment.
- **Before 1b-2 is built, a comment on #112:** the entry's new shape, the year list above, the suggestion and year operations to come, and that a new company will start with an empty calendar.
  Why early: the holiday form waits on this issue, and a disagreement is cheapest now.
- **After the review of 1b-2, a `handoff` for 0.26.0, breaking:** no `label` and no `endDate` in a request, the new keys, the kind `ramadan` gone, `builtIn` to read, the refusals, and the event keys, old events included.
  It says in bold: show `occurrences`, send back the entry's own `startDate`.
  It also says that National Day is yearly in the test profile, and that no deadline there moved.
  The name of a built-in day now comes from the API, not from the frontend's translations.
- **After the review of 1c-2, a `handoff` for 0.27.0:** the two suggestion operations, that a suggestion counts nowhere until it is picked, and that a new company has no day off until someone picks, so the calendar screen needs an empty state that leads to the suggestions.
  It also says that Acme's list of 2026 is now empty, that its list of 2027 has all five, and that its record of changes starts with five more events.
- **After the review of 1d-2, one `handoff` for 0.29.0 and 0.30.0:** the two operations, `repeatYear`, `changed`, `droppedYears`, two new events, and the 409 of a year that cannot be put back.
  Both are additions; 0.29.0 alone gives the client nothing to build.
- **After the review of 1f, one `handoff` for 0.31.0 and 0.32.0:** a one-time entry may have any length up to 2200-12-31, and a deadline can be many years away; hours last at least 60 minutes, which is breaking for a form that sends less.
  Why one: both change the same calendar form, and 1f follows 1e at once.
- **After each merge that changed the contract, once CI is green:** `contract_sha` in `.product-sync`.
- #112 is closed after 1f is merged, with a comment that says what differs from the proposal.

## Risks

- **The IT-Admin moves the whole Eid instead of this year's.**
  Every later Eid then moves by a day too, and the server cannot tell this from a real wish.
  The list and the handoff keep the two actions apart, and the frontend should ask "this year or every year".
- **A client sends an occurrence's date back as the entry's start date.**
  The entry then loses its earlier years.
  The contract says which date to send, and T4 tests the round trip.
- **The expected date is not the official one.**
  Deadlines around an Eid are a day off until the IT-Admin changes that year; FR-1.14 is the reminder, and it is not built here.
- **A Node upgrade changes its Hijri table.**
  Deadlines would move without a code change; T1's dates fail first, but only for the years they cover.
- **Hijri years after 1450 were not checked against a published calendar.**
  The one found, R.H. van Gent's at Utrecht University, covers 1447 to 1450 of the years needed here, and all twelve of its dates match Node's.
  Every later year rests on Node's own table, the two Ramadans of 2030 and the two Eid al-Fitrs of 2033 included.
  A wrong date there would show as a deadline a day off, years from now; check again when the next years are published.
- **A real tenant exists when 0049 runs.**
  Its edits to built-in days would be lost and could move its deadlines.
  Check before the release, and stop and ask the owner if there is one.
- **Nobody picks the holidays.**
  A new company's deadlines then run through Eid, and handlers are told they are late on a day off.
  The owner chose this knowingly; the handoff for 0.27.0 asks for an empty state that leads to the suggestions, and picking late moves the open deadlines at once.
- **Editing or deleting a yearly entry changes its past years too,** so an open request that crossed one gets another deadline at once.
  That is the settled rule and follows FR-1.6.
- **A long stack:** the later pull requests wait on three that are not merged yet.
  Merging the two below first keeps the later moves small.

## Deferred

- **Skip one year:** when a tenant asks.
  It is not free: a skipped year has no date, so the list would need a way to show it and undo it.
- **End a yearly entry from some year on, keeping its past years:** when a tenant drops a yearly holiday while open requests have already crossed it.
- **The reminder of FR-1.14:** before the first customer's first Ramadan.
  Whether it also reminds a tenant that has not picked a day is decided with it.
- **Other hours in one year, or other work days in a season:** when a tenant asks.
- **Hijri repeats for a company's own entry:** when a tenant asks; the engine can already do it, and the entry would need one more field.
- **A limit on the number of entries:** when a tenant has more than about 100, or a calendar write takes over 100 ms.
  The clocks of a list are what gets slower.
- **Faster clocks for a calendar with work on only a few days a year:** when a tenant's lists get slow because of one.
  With 364 days off every year and an SLA of 260 days, one clock takes 8 ms when the normal hours are five days of 9 hours, and 93 ms on a week of one hour.
- **Faster clocks for a week of one hour:** when a tenant's lists get slow because of one, or a sweep pass takes longer than 1 second.
  The worst left after T16 is about 0.1 s for one clock: 260 days accepted at 24 hours a day, then one hour a week.
  The sweep runs on the thread that answers everyone, so while such a pass computes, the requests of every company wait, not only that tenant's (T16, "What can still make a clock slow").

## Before #112 is closed

1. T15 reviewed, and T16 built and reviewed.
2. Every exit criterion seen once more on the profile built from the last commit; the tests below are the standing evidence.
3. The pushes, pull requests, handoffs, and merges, in the order above and each on the owner's ask.
4. An issue for the reminder of FR-1.14, which is in `prd.md` and not built, so that it does not close with #112.
5. The closing comment on #112.

| Exit criterion | Test |
|---|---|
| 1, 2 | `src/organization/routes.test.ts`: the anniversary as yearly and as once |
| 3 | `src/organization/routes.test.ts`: "starts a new tenant with no entry and five suggestions"; `test/calendar-edits.test.ts`: "a new tenant counts Eid as working days until Eid al-Fitr is picked" |
| 4 | `src/organization/routes.test.ts`: "moves the Eid of 2027 by one day and leaves the Eid of 2028"; `test/calendar-edits.test.ts`: "a change of one year of Eid moves the deadline" |
| 5 | `src/organization/routes.test.ts`: "changes either Ramadan of 2030 and either Eid al-Fitr of 2033 alone" |
| 6 | `test/calendar-edits.test.ts`: "a season added across a running clock"; Q38 to Q44 of the answer key |
| 7 | `src/organization/core/calendar-rules.test.ts`: the pairs of two seasons, and Ramadan |
| 8 | `src/organization/routes.test.ts`: the missing keys, and `label` |
| 9 | `test/calendar-entries-migration.test.ts` |
| 10 | `src/audit/list-audit-events.test.ts`; the "names" cases of the command tests |
| 11 | `src/organization/routes.test.ts`: "offers the Eid al-Adha the IT-Admin deleted"; `test/calendar-edits.test.ts`: "a suggested Eid moves no deadline until it is picked" |
| 12 | from T15 on: Q46 of the answer key, `src/organization/routes.test.ts`, and `test/calendar-edits.test.ts` |

No lasting document still describes the old calendar.
The old phase files do, as history, and stay as they are.
