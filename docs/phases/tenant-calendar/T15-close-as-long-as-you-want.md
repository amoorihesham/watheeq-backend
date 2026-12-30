# T15 A company may close for as long as it wants

Plan: [tenant-calendar.md](../tenant-calendar.md), pull request 1e, question Q10.
Needs: [T10](T10-no-work-left.md), which it replaces, and [T12](T12-pause-across-a-season.md).
Status: built.

## Goal

A company may close for as long as it wants, once or every year, and its request pages keep working.
No calendar is refused for how little work it leaves.
The bug that started this stays fixed, because every clock now comes to an end.
The contract stays 0.31.0, since nothing of 1e was pushed.

## Read first

- The plan: Q10, "Closing for long", "Refusals".
- [T10](T10-no-work-left.md): the reproduction and what was seen on the profile before it.
- `src/core/calendar/working-calendar.ts`: `workingWindows`, `hoursOn`, and what 1e added.
- `src/core/calendar/calendar-day.ts`: `periodsTouching`, `lastDayOf`.
- `src/organization/core/calendar-rules.ts`: `checkCalendarDay`, `staysInOrder`, `shareADay`.
- `migrations/0049_calendar_entries.sql` and `migrations/0050_calendar_day_changes.sql`: the constraints to replace; both files are frozen.
- `docs/test-profile.md`: starting the profile, and "Shared settings".

## Files

**Back to how they are at `cd39ecd`,** because everything 1e changed in them exists for the check:
- in `src/organization/commands/`: `add-calendar-day.ts`, `update-calendar-day.ts`, `accept-calendar-suggestion.ts`, `change-calendar-day-year.ts`, `reset-calendar-day-year.ts`, `update-calendar.ts`, and the test beside each.

Changed or added, source:
- `contracts/openapi.yaml`.
- add `migrations/0051_calendar_lengths.sql`.
- `src/core/calendar/calendar-day.ts`: `LAST_DATE` moves here from the rules.
- `src/core/calendar/working-calendar.ts`: the walk; `hasWorkLeft` goes.
- `src/organization/core/calendar-rules.ts`: the last day of a one-time entry; `leavesNoWork` and `NO_WORK_LEFT` go.

Changed, tests:
- `src/core/calendar/calendar-day.test.ts`, `src/core/calendar/working-calendar.test.ts`, `src/core/clock-engine/deadline.test.ts`, `src/core/clock-engine/nfr7-cases.ts`, `src/organization/core/calendar-rules.test.ts`, `src/organization/routes.test.ts`.
- `test/calendar-edits.test.ts`, `test/calendar-day-changes-schema.test.ts`, `test/calendar-entries-migration.test.ts`, `test/profile/check-profile.ts`.

Docs: `docs/prd.md`, `docs/codebase.md`, `docs/test-profile.md`, the plan, this spec, and one line in T10.

**The whole of 1e, `cd39ecd..`, is then 25 files,** under the 40 of the rule and the 30 where it says to cut:
the contract, the migration, 3 source files, the 10 tests above, `src/platform/contract/register-operation.test.ts` and `test/nfr7-real-requests.test.ts` as 1e left them, the 3 docs, the plan, and the specs T8, T10, T12, and T15.
It is 29 today.

## Behaviour

### What is still refused

| Entry | Longest | Refusal |
|---|---|---|
| once, holiday or seasonal hours | its last day is 2200-12-31 | 422 `invalid_value` on `lengthDays` |
| yearly | 365 days, or 353 for Ramadan and the Eids, as today | 422 `invalid_value` on `lengthDays` |
| one changed year | it ends before the entry's next year starts, as today | 422 `overlaps` on `startDate` |
| any | 1 to 84,371 days, which is 1970-01-01 to 2200-12-31 | 422 `too_small` or `too_large` on `lengthDays`, from the schema |

- **The first and the last bound are technical only.**
  2200-12-31 is already the last date an entry can start on, the year list goes no further, and a number in a request must have a limit.
  From 1 January 2027 they allow 63,552 days, 174 years.
- **A yearly entry cannot be longer than its own year,** because its years would overlap.
  A yearly holiday of 365 days is accepted: the company then works on at most one day in four years, and its deadlines lie that far apart.
- **Seasonal hours lose the 366 days too.**
  Why: the limit was never asked for there either, and one rule for both kinds is simpler.
- **A changed year has no limit of its own.**
  A yearly holiday of 1 January may have its 2028 run from 2 January 2027 to 31 December 2028, 730 days, because its neighbours are free until then.
- The last day of a one-time entry is judged only when its start date is good, and a length that fails stops the overlap check, as a yearly length does today.

### What goes away

- `hasWorkLeft`, `leavesNoWork`, `NO_WORK_LEFT`, and the check in the six commands.
- The entries read in `updateCalendar`, and the work days read in `resetCalendarDayYear`.
- The 422 on `workDays` for lack of work, the 409 of a pick, and that reason for the 409 of a put-back.
- The races between an added holiday and a cut of the work days or a put-back: no pair of writes can break a rule there any more.

### The walk

`workingWindows` in `src/core/calendar/working-calendar.ts` keeps its signature.
1. **After 2200-12-31 no entry counts:** every day has the normal week and hours.
   A stored week always has a work day, so every walk comes to an end, whatever the entries are.
   A period of 2200 that runs into 2201 stops counting at New Year.
2. **A holiday is skipped whole:** on a day that a holiday covers, the walk goes on at the day after that holiday's last day, and at the latest on 2201-01-01.
   If another holiday covers that day, it skips again.
3. `MAX_DAYS_WITHOUT_WORK`, `LAST_YEAR_LOOKED_AT`, the counter, and the error "no working day for 366 days" go.
   The error for a week with no work days stays.

**Measured with a rough version,** on Node 26, for one clock of 20 working days beside the five built-in entries:

| Closure | Day by day, as today | Skipped whole |
|---|---|---|
| none | - | 0.5 ms |
| 10 years | 3.6 ms | 0.5 ms |
| 50 years | 14 ms | 0.5 ms |

For a list of 1,000 requests that is 14 seconds against half a second, on the thread that answers everyone, so the skip is needed.
The rough version gave all 44 deadlines of the answer key, and the same deadline as today's walk on 4,000 random calendars and clocks.
An SLA of 260 days took 3 to 5 ms with the whole range closed or 365 days off every year, and 8 ms with 364 days off every year, the slowest found.
The builder writes the times of the real code for the 50-year row, for one clock and for 1,000.
Time: one clock 0.33 to 0.46 ms, and 1,000 clocks 339 ms (none closed 315 ms, 10 years 365 ms); an SLA of 260 days 3 to 4 ms with the whole range closed or 364 or 365 days off every year (Node 26, 12 cores, load average about 4).
The real walk gave the same deadline as the walk before it on 3,989 random calendars and clocks, with no difference; the old one gave up on 11 others.

### A deadline in 2201

Read for a deadline that far away, and nothing needs a change:
- **The contract:** `deadlineAt` is a `date-time`, and the year has four digits.
- **Sorting:** the triage queue compares instants as numbers.
- **Cursors:** `decodeTimeCursor` takes any year of four digits; only the triage cursor holds a deadline, and it is compared in the app, not in Postgres.
- **The sweep:** it compares the instant of each level with now and sets no timer for it; `nextDueAt` is used nowhere outside the rule.
- **Reports:** `GET /oversight` counts by `clock.status`, never by the deadline.
- **The export and the emails** hold no deadline; none is stored.

### What else was built on "at most a year"

Read and found right as it is, each with a test below:
- `periodsBetween` looks one repeat year back for yearly entries only; a one-time entry and every changed year are always compared.
- `shareADay` compares nine years from the later start; a one-time entry that goes on after them covers whole years, so it has met any yearly season by then.
  6,000 random pairs with one-time seasons of up to 20,000 days gave the same answer as comparing every year to 2200.
- `staysInOrder` compares a changed year with its two neighbours, whatever its length.
- `GET /calendar/days` shows a long entry in each year it touches, whole, with its real first and last day.

### Contract, still 0.31.0

Compared with 0.30.0 it only accepts more, so it is a minor version, and the frontend gets one `handoff` for it.
- `CalendarDayInput.lengthDays`: `maximum: 84371`, "Calendar days, weekends included. A one-time entry may have any length whose last day is not after 2200-12-31. At most 365 for a yearly entry, and 353 for a yearly Ramadan or Eid, so that it ends before its next year. A length from 1 to 84,371 that breaks these limits is 422 `invalid_value`."
- `CalendarDayYearInput.lengthDays`: `maximum: 84371`, "Calendar days, weekends included. The entry's next year sets the limit, see `changeCalendarDayYear`."
- `addCalendarDay`, in place of the sentences on 366 days: "A company may close for as long as it wants, every year too; deadlines then fall after the closure. After 2200-12-31 no entry counts."
- Remove the 366-day sentences of `updateCalendar`, `updateCalendarDay`, `changeCalendarDayYear`, and `acceptCalendarSuggestion`, and "Never refused for what it leaves" from `removeCalendarDay`.
- `acceptCalendarSuggestion`: its `409` is `TenantReadOnly` again.
- `resetCalendarDayYear`: "409 `invalid_transition` when the expected period would now share a day with, or change places with, another changed year of this entry, or, for seasonal hours other than the built-in Ramadan, share a day with other such seasonal hours; change that one first."
- `InvalidTransition`: without "a suggested holiday that would leave no working day in more than a year".

**Kept from 1e:** the split of the two `overlaps` refusals in `updateCalendarDay`, the wording about seasonal hours in `changeCalendarDayYear` and `resetCalendarDayYear`, and "or seasonal hours" in `InvalidTransition`.

### Migration `0051_calendar_lengths.sql`

- `calendar_days`: replace `calendar_days_length` with `length_days >= 1`, and add `calendar_days_last_day`: `repeats <> 'once' OR start_date > DATE '2200-12-31' OR start_date + length_days - 1 <= DATE '2200-12-31'`.
  The middle part leaves a start after 2200 to `calendar_days_start_date`: Postgres reports the first check by name, and the kept test of that start expects it.
  `calendar_days_yearly_length` stays.
- `calendar_day_changes`: replace `calendar_day_changes_length` with `length_days BETWEEN 1 AND 84371`.
  Its real limit depends on other rows, so the commands hold it, as 0050 says.
- No row is changed.
  A one-time row that ends after 2200 stops the file with nothing changed; only a hand-made development row can.

### Documents

`docs/prd.md`, in place of FR-1.15:

> **FR-1.15.** The system must let a company close for as long as it wants, once or every year, and its request pages must keep working.
> *Check:* with a one-time holiday for all of 2028, the request lists open, and a request accepted at 10:00 on Thursday 30 December 2027 with three working days is due at 10:00 on Wednesday 3 January 2029; a yearly holiday of 365 days is accepted too, and the lists still open.

`docs/codebase.md`:
- Section 5, the line of `acceptCalendarSuggestion`: "answers 403, then 404 when the tenant already holds the entry."
- Section 7, the calendar lock: remove "`updateCalendar` reads the entries only when a work day is taken away." and keep the rest, which stays true.

`docs/test-profile.md`, "Changes", in place of 1e's line: "2026-12-30: a holiday may close the company for any number of days up to 2200-12-31, or for 365 days every year; no seeded value and no deadline moved (issue #112)."

## Steps

1. **Reproduce it before any change,** on the e2e profile built from the branch as it is.
   As `it@acme.sa`, close for all of 2028:

   ```json
   { "kind": "holiday", "nameAr": "إغلاق عام 2028", "nameEn": "Closed in 2028", "startDate": "2028-01-01", "lengthDays": 366, "repeats": "once", "hours": null }
   ```

   Expected from the code, not yet seen: 422 `validation_failed`, `invalid_value` on `lengthDays`, since Friday 31 December 2027 to Sunday 31 December 2028 are 367 days without work.
   Seen (profile built from e477c44):
   the `POST` was 422 `validation_failed` with `invalid_value` on `lengthDays`, as expected.
2. The walk: its tests and Q45 to Q47 first; write the times.
3. Only then take the check away: the six commands and their tests back to `cd39ecd`, the rules, the contract, with the HTTP tests below first.
   Why in this order: without the new walk, taking the check away brings the 500 back.
4. The new limits: the rules, then the migration.
5. The documents and the mutations.
6. On the profile built from the new code, one closure of the table below at a time, each deleted before the next:
   the `POST` is 201; as `gc@acme.sa`, `GET /requests`, `GET /requests/{id}` of `2026-0001`, and `GET /oversight` are 200; `clock.deadlineAt` is the one in the table; the log has no "unhandled error" and no "firing escalations failed" over a minute of sweeps.
   The five seeded entries move none of the six deadlines, and the week goes back to Sunday to Thursday after the last row.
   After the last delete the deadline is `2026-11-22T07:00:00.000Z` again, and `check-profile.ts before-restart` passes.
   Seen (2026-12-30, profile built from the code of commit 3):
   for each of the six closures every `POST` was 201, the four reads (`/requests`, `?queue=open`, `2026-0001`, `/oversight`) were 200, the deadline was the one in the table, the log had neither line in 65 seconds, every `DELETE` was 204, and the deadline was `2026-11-22T07:00:00.000Z` again.
   The `PUT /calendar` of the last row and the one putting the week back were 200.
   `check-profile.ts before-restart` then passed, 129 `ok` lines.

## Tests

The work week is Sunday to Thursday, 08:00 to 17:00, unless a row says otherwise.
1 January is a Friday in 2027, a Saturday in 2028, a Monday in 2029, a Tuesday in 2030, and a Thursday in 2201.

### The proof that no closure breaks a page

This replaces the check as the guard of the bug, so it runs over HTTP in `routes.test.ts`, and on the profile in step 6.
The request is accepted at the pinned Sunday 2026-11-08 10:00 with ten working days, 90 hours: Sunday 7 h and Monday to Thursday 36 h, so 47 hours are left when it closes on the 15th.

| Closed | By hand | `deadlineAt` |
|---|---|---|
| **The reproduction:** once, 2026-11-15, 366 days, to Mon 2027-11-15 | Tue 16 to Thu 18 27 h (20), Sun 21 9 h (11), Mon 22 9 h (2), Tue 23 2 h | `2027-11-23T07:00:00.000Z` |
| **Two side by side:** once 2026-11-15, 412 days, and all of 2028 | Mon 1 to Thu 4 Jan 2029 36 h (11), Sun 7 9 h (2), Mon 8 2 h | `2029-01-08T07:00:00.000Z` |
| **Every year:** yearly 2026-11-15, 365 days | only 14 November after a leap day is free: Tue 2028 9 h (38), Sun 2032 9 h (29), Fri 2036 none, Wed 2040 9 h (20), Mon 2044 9 h (11), Sat 2048 none, Thu 2052 9 h (2), Tue 2056 2 h | `2056-11-14T07:00:00.000Z` |
| **The whole range:** once 2026-11-15, 63,599 days, to 2200-12-31 | Thu 1 Jan 2201 9 h (38), Sun 4 to Wed 7 36 h (2), Thu 8 2 h | `2201-01-08T07:00:00.000Z` |
| **Every day of every year:** yearly 2026-11-15, 365 days, and yearly 2026-11-14, 1 day | the same: the first free day is Thu 1 Jan 2201 | `2201-01-08T07:00:00.000Z` |
| **A week a yearly holiday nearly always covers:** Thursday only, and yearly 2027-01-01, 360 days | from 10:00 on Sun 8 Nov: Thu 12, 19, 26 Nov, 3, 10, 17, 24, 31 Dec 2026 72 h (18), Thu 30 Dec 2027 9 h (9), Thu 28 Dec 2028 9 h | `2028-12-28T14:00:00.000Z` |

For each row: every write is 2xx; the GC's list in `open`, the detail, the handler's list, and `GET /oversight` are 200 and valid to the contract; the detail shows the deadline.

More with a deadline in 2201, in `test/calendar-edits.test.ts`:
- **The triage queue and its cursor:** closed once from 2026-11-09 for 63,605 days, to 2200-12-31.
  Two requests submitted at the pinned Sunday 10:00 have a notice time of 8 hours: 7 h on Sunday, 1 h on Thursday 1 January 2201, so both are due `2201-01-01T06:00:00.000Z`.
  `queue=triage&limit=1` gives one and a cursor, and the next page gives the other and no cursor.
- **The sweep:** with the whole range closed, a pass on Sunday 2027-06-06 10:00 records no level for the open request; after the closure is deleted, the next pass records `sla_at_risk`, `sla_breached`, and `sla_breached_escalated` once each.
- **A handover** of that request to another handler while it is closed works and alerts nobody.

### The answer key, `nfr7-cases.ts`

Three working days are 27 hours; each holiday is once, in `entries`, with the normal hours on the day of the deadline.

| Case | Closed | Start | By hand | Expected |
|---|---|---|---|---|
| Q45 all of 2027 | 2027-01-01, 365 days | Wed 2026-12-30 10:00 | Wed 7 h (20), Thu 9 h (11), Sun 2 Jan 2028 9 h (2), Mon 2 h | Mon `2028-01-03T10:00+03:00` |
| Q46 all of 2028 | 2028-01-01, 366 days | Thu 2027-12-30 10:00 | Thu 7 h (20), Mon 1 Jan 2029 9 h (11), Tue 9 h (2), Wed 2 h | Wed `2029-01-03T10:00+03:00` |
| Q47 three years | 2027-01-01, 1,096 days | Wed 2026-12-30 10:00 | Wed 7 h (20), Thu 9 h (11), Tue 1 Jan 2030 9 h (2), Wed 2 h | Wed `2030-01-02T10:00+03:00` |

None has a pause, so the list of IDs in `test/nfr7-real-requests.test.ts` does not change.

### The walk, `working-calendar.test.ts` and `deadline.test.ts`

- Closed from 2027-01-01 for 63,551 days, one day short of the end, started Wed 2026-12-30 10:00 with three days: Wed 7 h, Thu 9 h, Wed 31 December 2200 9 h, Thu 2 h: `2201-01-01T10:00+03:00`.
- Two closures that overlap, 2027-01-01 for 400 days and 2027-06-01 for 580 days (to 2028-12-31), the same start: Mon 1 January 2029 9 h (2), Tue: `2029-01-02T10:00+03:00`.
- A yearly holiday from 2026-12-30 for 4 days stops counting at the end of 2200: started Wed 2200-12-31 10:00, two hours are due Thu `2201-01-01T10:00+03:00`.
- Every day of every year closed, as in the table above, on the engine alone.

### Rules, `calendar-rules.test.ts` and `calendar-day.test.ts`

- Accepted, as a holiday and as seasonal hours: once 1970-01-01, 84,371 days; once 2200-12-31, 1 day.
- `lengthDays` `invalid_value`: once 2200-12-31, 2 days; once 1970-01-02, 84,371 days.
- A start in 2201 with a long length gives `startDate` alone.
- A yearly season first in 2030 meets a one-time season from 2020-01-01 of 20 years, and not one that ends on the day before its first.
- A yearly holiday of 1 January from 2027, its 2028 from 2027-01-02: 730 days are accepted, 731 are `overlaps`.
- A one-time entry from 2027-01-01 of 1,096 days gives one period, whole, for 2027, 2028, and 2029, and none for 2026 and 2030.

The schema tests: lengths and last days as in "What is still refused", each with its constraint; a yearly entry of 4 days from 2200-12-30 is stored.

### Existing tests that change with the requirement

The owner's answer to Q10 took the requirement away, so these go with it; none is made weaker.

| Test | Now |
|---|---|
| the tests 1e added for the check in the six command test files, its three races, and the repairs among them | go, with the files back at `cd39ecd` |
| `working-calendar.test.ts`: the `hasWorkLeft` table and its order test | go |
| the same: the 364-day clock | stays, without `hasWorkLeft` |
| the same: "refuses the calendar the walk gives up on, 365 days once" | the clock has a deadline, Mon `2027-11-22T07:00:00.000Z` |
| `deadline.test.ts`: "a calendar whose every day is a holiday" throws | 60 minutes are due Wed `2031-01-01T09:00+03:00`, after its 1,826 days |
| `calendar-rules.test.ts`: `leavesNoWork` | goes |
| `routes.test.ts`, "a calendar with no work left": the 366 days once are 422 | 201, the first row of the proof |
| the same: 422 on `workDays`, 409 of a pick, 409 of a put-back | go; the cut of the week is the last row of the proof, and is 200 |
| the same: `lengthDays` 367 is `too_large`, twice | 84,372 |
| `test/calendar-day-changes-schema.test.ts`: 367 refused, 366 accepted | 84,372 and 84,371 |
| `test/calendar-entries-migration.test.ts`: 367 refused by the finished schema | accepted; a last day after 2200 is refused by `calendar_days_last_day` |
| `test/profile/check-profile.ts`: 366 days once is 422 | 201, and its `DELETE` 204, before the lists are compared |

**Kept from 1e, because they prove something else:**
- `calendar-rules.test.ts`: a season's year "past New Year".
- `routes.test.ts`: the New Year move that stays 422 until 2028 is put back.
- `register-operation.test.ts`: the malformed years.
- `test/nfr7-real-requests.test.ts` and Q43.

The 366-day stop of 0049 stays too: its test runs that file alone.

## Guards and mutations

The guard of the bug is the walk, and its callers are every clock: the lists, the detail, oversight, the sweep, the reassignment, and the handover.
Write the count of each run here, only from runs that were made.
Each run was `src/core`, `src/organization`, `test/calendar-edits.test.ts`, the two schema files, and `test/nfr7-real-requests.test.ts`: 1,230 tests, all passing without a mutation.
- Let entries count after 2200: "every day of every year" fails, over HTTP and on the engine.
  This takes both halves of the rule out: the condition on the covering entries, and the stop of the skip at 2201-01-01.
  The walk then does not throw: it answers a day in the year 9999, and the run ends.
  With only the condition out it never ends, because a holiday that runs past New Year 2200 sends the walk back to 1 January 2201 each time; no test timeout stops a synchronous loop, so that form was stopped by killing its two workers.
  Result: 3 failed, the two cases of every day of every year and the engine case of the 4 days from 30 December.
- Do not stop the skip at 2201-01-01: the yearly 4 days from 30 December fail.
  Result: 3 failed: the 4 days from 30 December, and every day of every year on the engine and over HTTP.
- End the range a year early, after 2199-12-31: the 63,551 days and the whole range fail.
  Result: 6 failed: the 63,551 days, the triage cursor, the two cases of every day of every year, the engine case of the 4 days from 30 December, and the HTTP row to the end of 2200.
- Skip one day too many: Q45 to Q47 and the older holiday cases fail.
  Result: 56 failed, among them Q45 to Q47.
- Put the limit of 366 days back into the walk: every row of the proof but the last fails with a 500.
  Result: 16 failed; the first five rows of the proof answer 500 on all four pages, and the last passes.
- Drop the last-day rule in `checkCalendarDay`: its rows fail.
  Result: 2 failed: once from 2200-12-31 for 2 days, and from 1970-01-02 for 84,371 days.
- Drop `calendar_days_last_day`: its schema test fails.
  Result: 2 failed: the same two entries in `test/calendar-entries-migration.test.ts`.

Walking day by day instead of skipping changes no deadline, so no test fails for it; the times above are its proof.

## Edge cases

- **A typing mistake, 3,660 for 366:** accepted, as the owner chose; the list shows the last day, and deleting puts every deadline back.
- **A request accepted during the closure:** its time starts on the first working day after it.
- **A long closure over Ramadan and the Eids:** they may share days, as today.

## Acceptance criteria

- On the running profile, closing for all of 2028, refused in step 1, is accepted, the request pages answer 200, and beside the closure before it the deadline is Monday 8 January 2029 at 10:00.
- Every row of the proof gives its deadline and only 200s, on the profile and in the tests.
- All of 2027, all of 2028, and three years give the deadlines in their table, and the other 44 cases of the key keep theirs.
- What is refused is exactly the table of "What is still refused".
- `git diff cd39ecd --stat` shows none of the six commands and none of their tests, and 25 files in all.

## Checks

```
pnpm vitest run --project unit src/core src/organization/core
pnpm infra:up
pnpm vitest run --project integration src/organization test/calendar-edits.test.ts test/calendar-day-changes-schema.test.ts test/calendar-entries-migration.test.ts test/nfr7-real-requests.test.ts
node test/profile/check-profile.ts before-restart   # against compose.e2e.yaml
systemd-run --user --wait --pipe --quiet --same-dir -E PATH="$PATH" -E HOME="$HOME" pnpm check
```

Do not run `pnpm check` beside an image build ([notes](../tenant-calendar.notes.md)).

## Commits

New commits on `fix/calendar-without-work`:
1. `docs(plan): let a company close for as long as it wants`: this spec, the plan, and the line in T10.
2. `fix(calendar): give every clock an end`: the walk, its tests, and Q45 to Q47; the check is still there.
3. `feat(calendar): accept a closure of any length`: the check goes, the new limits, migration 0051, the contract, and the documents.
   Body: the 366-day limit was set by the plan and never asked for, and it refused ordinary closures such as all of 2028; since every clock now ends, nothing needs to be refused.

Stage the files by name, with this spec's results and the tick of T15.

## Out of scope

- A warning before a very long closure: it belongs to the form; the server only knows that the number is valid.
- A working day of a minute or so, which makes a clock slow with or without a closure; see [T16](T16-shortest-working-day.md).
