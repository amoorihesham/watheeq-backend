# T10 Refuse a calendar with no work left

Plan: [tenant-calendar.md](../tenant-calendar.md), pull request 1e.
Needs: [T8](T8-change-one-year.md), [T11](T11-suggestions.md).
Status: built.

Superseded by [T15](T15-close-as-long-as-you-want.md) (Q10, 2026-12-30): the owner wants no limit on a closure, so the walk was fixed and this check was taken out; the reproduction below still proves the bug.

## Goal

No change of the calendar can leave more than 366 days in a row without a working day.
Today such a calendar is stored, and then every request list of that company answers 500 and its alerts stop.
The contract becomes 0.31.0: a new reason for a refusal, with no new operation, key, or code.

## Root cause

The walk in `src/core/calendar/working-calendar.ts` throws at the 367th day in a row without work, and no write looks at what the calendar has left as a whole.
Each write judges one entry's length (at most 366 once, 365 yearly, 353 for Ramadan and the Eids), and that does not stop the simple case: the weekends beside a holiday count too.
This was read in the code and seen in the engine alone; it was never reproduced on a running API, so step 1 does that first.

## Read first

- The plan: "The 366-day check", "Refusals", "Locks".
- `src/core/calendar/working-calendar.ts`: `MAX_DAYS_WITHOUT_WORK`, `workingWindows`, `hoursOn`.
- `src/core/calendar/calendar-day.ts`: `periodsBetween`, which gives an entry's periods of many years in one call, changed years included.
- `src/organization/core/calendar-rules.ts`: `checkCalendarDay`, `splitChangedYears`, `checkChangedYear`, `yearCollides`.
- The six commands named below, and `judgeReset` in `src/organization/commands/reset-calendar-day-year.ts`.
- `docs/codebase.md` section 5: the order of refusals.
- `docs/test-profile.md`: starting the profile and "Shared settings".

## Files

Source:
- change `contracts/openapi.yaml`.
- change `src/core/calendar/working-calendar.ts`: `hasWorkLeft`, beside the walk and its limit.
- change `src/organization/core/calendar-rules.ts`: `leavesNoWork`.
- change in `src/organization/commands/`: `add-calendar-day.ts`, `update-calendar-day.ts`, `accept-calendar-suggestion.ts`, `change-calendar-day-year.ts`, `reset-calendar-day-year.ts`, `update-calendar.ts`.

Tests:
- change `src/core/calendar/working-calendar.test.ts`, `src/organization/core/calendar-rules.test.ts`, `src/organization/routes.test.ts`.
- change in `src/organization/commands/`: `add-calendar-day.test.ts`, `update-calendar-day.test.ts`, `accept-calendar-suggestion.test.ts`, `change-calendar-day-year.test.ts`, `reset-calendar-day-year.test.ts`, `update-calendar.test.ts`.
- change `test/profile/check-profile.ts`.

Docs: change `docs/prd.md`, `docs/codebase.md`, `docs/test-profile.md`.

## Behaviour

### The rule

A day has work when its weekday is a work day and no holiday covers it, exactly as `hoursOn` decides.
A calendar is refused when some run of days without work is longer than 366 days.
- 366 days in a row pass and 367 do not, which is where the walk gives up, so what is stored can always be walked.
- Weekends inside a run and on both sides of it count.
- Seasonal hours and Ramadan never take a day away, so they play no part.
- Working hours and the time zone play no part either.

**The dates looked at:** from 1 January of the year of the earliest holiday, or of its earliest changed year when that comes first, to 31 December 2202.
- The end is two years on from 2200, the last year an entry can start in: a run from 2200-12-31 reaches its 367th day on 2202-01-01.
  The review of 1e found that the first horizon, 2201, was a day short.
- Nothing shorter is safe.
  A Hijri holiday moves about 11 days a year against a Gregorian one, so two harmless entries can meet decades later, and a year can be changed as late as 2200.
- Past years are judged like the others.
  Why: a request may have crossed them, and a rule that depends on today would give another answer tomorrow.

### `hasWorkLeft`, in `working-calendar.ts`

`hasWorkLeft({ workDays, days }: Pick<WorkingCalendar, 'workDays' | 'days'>): boolean`, pure, with the same `MAX_DAYS_WITHOUT_WORK` as the walk.

It compares whole periods and does not visit every day:
1. Take `periodsBetween` of each holiday over the years above, all in one list, in order of start.
2. Go through the list, joining periods that overlap or touch.
3. Between two joined blocks, look for the first and the last working weekday; at most seven days each way, and none means that the run goes on.
4. A run goes from the day after the last working day before it to the day before the next working day.
5. False at the first run over 366.

With no holiday the answer is true, because a week always has a work day.

**Cost, while the calendar row is locked and on the event loop.**
Measured with a rough version of this function: 2 ms for the four built-in holidays, 9 ms for 20 yearly entries, 22 ms for 55 yearly entries starting in 1970, and 219 ms for 505 of them.
Visiting every day with `workingWindows` took 652 ms for five entries, so the walk itself must not be reused here.
The builder writes the time of the real function for the 20 and the 55 entries here.
Time: 9 to 17 ms for 20 yearly entries of 3 days from 1970, and 24 to 35 ms for 55 (six calls in one process, two processes each, Node 26, 12 cores, load average about 2; the first call is the slowest).

### `leavesNoWork`, in `calendar-rules.ts`

`leavesNoWork(workDays: readonly Weekday[], next: Recurrence & Pick<CalendarDay, 'kind'>, others: readonly CalendarDay[]): boolean`: true when `next` is a holiday and `hasWorkLeft` is false for `next` together with the others.
`next` is the entry as it would be stored, with the changed years it keeps.
An entry that ends up as seasonal hours is never refused by it.

### Every write

| Write | Can it leave no work | Judged with | Refusal |
|---|---|---|---|
| `addCalendarDay`, a holiday | yes | the new entry | 422 `invalid_value` on `lengthDays` |
| `updateCalendarDay` to a holiday: length, start date, once to yearly, season to holiday | yes | the new values and the kept changed years | 422 `invalid_value` on `lengthDays` |
| `changeCalendarDayYear` of a holiday | yes | the entry with this year changed | 422 `invalid_value` on `lengthDays` |
| `resetCalendarDayYear` of a holiday | yes | the entry without this change | 409 `invalid_transition` |
| `acceptCalendarSuggestion` of a holiday | yes | the suggested entry | 409 `invalid_transition` |
| `updateCalendar` that takes a work day away | yes | the new work days and all entries | 422 `invalid_value` on `workDays` |
| `updateCalendar` of the hours, the time zone, or with added work days only | no | - | - |
| any write that ends in seasonal hours, a pick of Ramadan included | no | - | - |
| `removeCalendarDay` | no | - | never refused |

- Each is judged under the calendar lock, on rows read after it.
- In add, update, and change it is asked only when the other checks found nothing, so one field never carries two codes.
- `lengthDays` also when the start date or the kind was edited: the holiday is too long for what is around it, and the client shows one message.
- `updateCalendar` judges the shape first, as today, and then reads the entries under its lock; it reads none today.
- **The put-back** gets the check in `judgeReset`, before the lock and again under it, with the work days of the calendar row: read without a lock the first time, from the locked row the second.
  Its order stays 404, 409, 403.
- **The pick** answers 403, then 404 when the entry is already there, then 409.
  Its `409` in the contract becomes the `InvalidTransition` response.
- **Why 409 for the two calls with no body:** there is no field to name.
  The plan said 422 on the field `""` for the pick, but that field means "the body as a whole"; T8 settled 409 for the same case.

### A stored calendar that already breaks the rule

Nothing is deployed, so only a development database can hold one, and no migration looks for it.
Whoever has one can always repair it:
- Delete a holiday, or make it seasonal hours: never refused.
- Edit a holiday, or change one of its years: accepted when the result is good.
- Add work days, or change the hours or the time zone: never refused.

Any other holiday edit is refused until the calendar is good again, also one that only makes it less bad.
Why: judging the result alone is one rule, and deleting is always there.
The calendar page keeps working meanwhile, because no calendar read walks the clock.

### The walk stays strict

`workingWindows` keeps throwing at 367 days.
Why: once the writes refuse, only a defect can bring it there, and a defect must be a 500 and a log line.
An empty deadline instead would read as "paused" in the contract and hide it.
The sweep already keeps such a tenant from stopping the others: it catches the error for each request.

### Events

No new event, no new key, and nothing is recorded for a refused write.

### Contract, 0.31.0

Set `info.version` to `0.31.0`.
- `addCalendarDay`, after the line about a yearly entry:
  "No holiday may leave more than 366 days in a row without a working day, weekends and the other holidays counted, in any year up to 2200: 422 `invalid_value` on `lengthDays`. With a work week of Sunday to Thursday, a yearly holiday that leaves only a day or two of the year free is refused for this reason."
- `updateCalendarDay` and `changeCalendarDayYear`: "422 `invalid_value` on `lengthDays` when it would leave more than 366 days in a row without a working day, as in `addCalendarDay`."
- `removeCalendarDay`: "Never refused for what it leaves, so a calendar can always be repaired."
- `resetCalendarDayYear`, in its 409 line: "or when the expected period would leave more than 366 days in a row without a working day."
- `acceptCalendarSuggestion`: "409 `invalid_transition` when the entry would leave more than 366 days in a row without a working day." and its `409` becomes `InvalidTransition`.
- `updateCalendar`: "422 `invalid_value` on `workDays` when taking a work day away would leave more than 366 days in a row without a working day, holidays counted."
- `InvalidTransition`, in the list after `invalid_transition`: "a suggested holiday that would leave no working day in more than a year".
- `CalendarDayInput.lengthDays` keeps its bounds, which still hold for seasonal hours.

### `docs/prd.md`

After FR-1.14:

> **FR-1.15.** The system must refuse a change of the calendar that would leave more than 366 days in a row without a working day.
> *Check:* with a work week of Sunday to Thursday, a one-time holiday of 366 days from Sunday 15 November 2026 is refused, and the request lists still open.

### `docs/codebase.md`

- Section 5, the line of `acceptCalendarSuggestion`: "answers 403, then 404 when the tenant already holds the entry, then 409 when the entry would leave no working day in more than 366 days".
- Section 7, beside the other lock orders (reworded after the review of 1e):
  > Every write of the calendar (`addCalendarDay`, `updateCalendarDay`, `removeCalendarDay`, `changeCalendarDayYear`, `resetCalendarDayYear`, `acceptCalendarSuggestion`, `updateCalendar`) locks the tenant's `working_calendars` row `FOR NO KEY UPDATE` before it writes, and judges only on what it reads after that lock.
  > Update, remove, change a year and put back also read once before it, without a lock, only to refuse early, and read and judge again under it.
  > `updateCalendar` reads the entries only when a work day is taken away.
  > None locks another row explicitly, and the only other row locks are those its own writes and their foreign keys take.
  The rule is in the plan and in no lasting document today.

## Steps

1. **Reproduce it before any change of the code**, on the e2e profile built from the branch as it is.
   Start it as `docs/test-profile.md` says, sign in as `it@acme.sa`, and add this holiday; the profile has one open request, `2026-0001`, due after it starts:

   ```json
   { "kind": "holiday", "nameAr": "إجازة طويلة", "nameEn": "Long holiday", "startDate": "2026-11-15", "lengthDays": 366, "repeats": "once", "hours": null }
   ```

   Expected from the code, not yet seen:
   - the `POST` is 201;
   - as `gc@acme.sa`, `GET /requests` and `GET /requests/{id}` of the open request are 500 `internal_error`;
   - the API's log has "The working calendar has no working day for 366 days", from the request and from the sweep;
   - `GET /calendar/days?year=2026` is still 200, `DELETE` of the holiday is 204, and the list is 200 again.

   The days without work are Friday 13 November 2026 to Monday 15 November 2027, 368.
   Then once more with a yearly holiday of 365 days from the same date.
   Write what was seen here; if it is not this, stop and find out why before any fix.
   Seen (the owner, on the profile built from cd39ecd):
   before, `GET /requests` and `GET /requests/{id}` as the GC and `GET /requests` as the leaver were 200.
   With the one-time 366-day holiday from 2026-11-15 (201) all three were 500 while `GET /calendar/days` stayed 200.
   The log had "unhandled error" and "sweep: firing escalations failed", with "The working calendar has no working day for 366 days".
   `DELETE` was 204 and all three were 200 again.
   The yearly 365-day holiday from the same date gave exactly the same.
2. The same case as a failing test over HTTP in `routes.test.ts`: an open request, the holiday, 422, and the list still 200.
3. `hasWorkLeft` and `leavesNoWork`, unit tests first; write the times above.
4. The six commands one at a time, each with its failing test first.
5. The contract, the profile check, the documents, and the mutations.
6. Repeat step 1 on the profile built from the fixed code: the `POST` is 422 `invalid_value` on `lengthDays`, both lists are 200, and the log has no such line.
   Seen (profile built from this task's code):
   the one-time 366-day and the yearly 365-day holiday were each 422 `validation_failed` with `invalid_value` on `lengthDays`.
   `GET /calendar/days` was 200, the GC's list and the open request and the leaver's list were 200.
   Over 73 sweeps the log had no "no working day", "unhandled error", or "firing escalations failed" line.
   `check-profile.ts before-restart` then passed, 128 checks.

## Tests

Weekdays, for counting by hand: 1 January 2027 is a Friday and 1 January 2028 a Saturday; the work week is Sunday to Thursday unless a row says otherwise.

### Unit, `working-calendar.test.ts`

| Holidays | Work left | Why |
|---|---|---|
| none | yes | |
| once 2026-11-09 (Mon), 366 days | yes | to Tue 2027-11-09; works the day before and the day after: 366 |
| once 2026-11-15 (Sun), 364 days | yes | to Sat 2027-11-13, with Fri and Sat before it: 366 |
| once 2026-11-15, 365 days | no | to Sun 2027-11-14: 367 |
| once 2026-11-15, 182 days, and once 2027-05-16, 182 days | yes | side by side, to 2027-11-13: 366 |
| the same, the second 183 days | no | 367 |
| once 2026-11-15, 182 days, and once 2027-05-17, 200 days | yes | Sunday 2027-05-16 works between them |
| once 2026-11-15, 300 days; once 2026-12-01, 10 days; once 2027-05-16, 183 days | no | the short one inside the first changes nothing: 367 |
| yearly 2027-01-01, 365 days | no | free only on 31 December of leap years |
| yearly 2027-01-01, 360 days | yes | five free days a year always hold a work day |
| the same, work days Monday only | no | works Mon 2027-12-27, then not before Mon 2029-12-31 |
| yearly 2027-01-01, 180 days, and yearly 2027-06-30, 185 days | no | the two fill a common year |
| Eid al-Fitr yearly 2027-03-09, 353 days | no | the longest the length rule allows |
| yearly 2027-01-01, 340 days | yes | |
| the same and Eid al-Fitr yearly 2027-03-09, 4 days | yes | |
| the same and Eid al-Fitr of 30 days | no | first in 2034: Tue 2034-12-12 to Sun 2035-12-30, 384 days; the Eid dates are from Node's table |
| yearly 2027-01-01, 100 days, 2050 changed to 2050-01-01, 365 days | no | a changed year far away meets the next year |
| yearly seasonal hours, 365 days | yes | they take no day away |
| Ramadan and the four built-in holidays | yes | |

- The two edges once more against the walk: from Sunday 2026-11-08 10:00 a clock of 5,400 minutes on the 364-day holiday has a deadline, and on the 365-day one throws; `hasWorkLeft` says yes and no.
- Two holidays given in the other order give the same answer.

`calendar-rules.test.ts`: `leavesNoWork` is false for seasonal hours of 366 days once beside a holiday that leaves no work, and true for that holiday.

### Integration, one test for each caller

Each refusal writes nothing: the rows, the changed years, the week, and the events are as before.

- **Add:** once 2026-11-15 for 366 days, `lengthDays`; beside a stored one of 182 days, the one from 2027-05-16 for 183 days, while 182 days is added.
  The same dates as seasonal hours are added.
- **Update**, four refusals: a yearly holiday of 300 days from 2027-03-01 given 365; the 182-day holiday from 2027-05-16 given 183 beside its neighbour; a yearly one of 364 days, stored by the test, renamed; seasonal hours of 366 days from 2026-11-15 made a holiday.
- **Change a year:** the yearly holiday of 300 days from 2027-03-01, the year 2027 on the same date: 365 days is accepted (to 28 February 2028, and Tuesday the 29th works), 366 is refused, because 2028 starts the next day.
- **Put a year back:** a yearly holiday of 200 days from 2027-01-01, with 2028 changed to 2028-01-03 for 10 days; then a once holiday from 2027-07-20 for 165 days is accepted, because 1 January 2027 to 1 January 2028 is 366 days and Sunday 2 January works.
  Putting 2028 back is 409 `invalid_transition`; once the second holiday is removed it works.
  The GC gets the same 409 and not 403.
- **Pick:** all seven days are work days, and a yearly holiday of 364 days from 2027-02-23 leaves 22 February free.
  Picking Founding Day is 409 `invalid_transition` and it stays a suggestion; picking National Day, which is inside the holiday, is accepted; the GC gets 403.
- **Work days:** a yearly holiday of 360 days from 2027-01-01.
  Monday only is 422 on `workDays`; new hours with the same five days are accepted, and so is an added Friday.
- **Repair:** two holidays that leave no work, written straight to the table: new hours, an added work day, and an edit of one of them to seasonal hours are each accepted; an edit that shortens one without solving it is refused; deleting one is accepted, and then an edit of the other is too.
  The accepted cases start from the same rows each time.

### Races

Each holds the calendar row, starts both real commands, waits for two lock waiters, and releases.
Alone, each call would succeed.

| Two at once | Ends with |
|---|---|
| a yearly holiday of 360 days added, and the work days cut to Monday (`update-calendar.test.ts`) | one success; the add loses with `lengthDays`, or the cut with `workDays` |
| the year 2028 of the 200-day holiday put back, and the once holiday from 2027-07-20 for 165 days added (`reset-calendar-day-year.test.ts`) | one success; the put-back loses with 409, or the add with 422 `lengthDays` |

### HTTP, `routes.test.ts`

- Step 2, with the request detail read too, every reply valid to the contract.
- The 422 on `workDays` and the two 409s, valid to the contract.

### Profile, `check-profile.ts`

As the IT-Admin, inside the calendar check: the holiday of step 1 is 422 with `invalid_value` on `lengthDays`; the lists of 2026 and 2027 are compared after it, so nothing was stored.
As the leaver, `GET /requests` is already checked to be 200.

`docs/test-profile.md`, "Changes": a holiday, a pick, a put-back, or a cut of the work days that would leave more than 366 days in a row without work is refused; no seeded value and no deadline moved (issue #112).

## Guards and mutations

| Guard | Caller | Test that must fail without it |
|---|---|---|
| `leavesNoWork` | each of add, update, change, pick | that caller's refusal |
| `leavesNoWork`, in `judgeReset` | the put-back | its 409 |
| the same, under the lock | the put-back | its race |
| `hasWorkLeft` | `updateCalendar` | the refusal on `workDays` |
| entries read after the lock | `updateCalendar` | the race with the add |

Write the count of each run here, only from runs that were made.
Each run below is one run of the same 967 tests (`src/organization`, `src/core/calendar`, `test/calendar-edits.test.ts`, `test/lock-order.test.ts`, `test/tenant-isolation.test.ts`, `test/tenant-read-only.test.ts`), with 0 failing unmutated.
- Take the check out of the add.
  Result: 5 failed: the two add refusals, the HTTP reproduction, and the two races in which the add comes second.
- Take it out of the update.
  Result: 5 failed: the four update refusals and the repair that shortens without solving.
- Take it out of the change of a year.
  Result: 1 failed: the 366-day year.
- Take it out of the put-back.
  Result: 3 failed: its 409 as a command and over HTTP, and its race with the add first.
- Judge the put-back before the lock only.
  Result: 1 failed: the put-back's race with the add first.
- Take it out of the pick.
  Result: 2 failed: the 409 as a command and over HTTP.
- Take it out of `updateCalendar`.
  Result: 3 failed: the 422 on `workDays` as a command and over HTTP, and its race with the add first.
- Read the entries in `updateCalendar` before the lock.
  Result: 1 failed: its race with the add first.
- Allow 367 days: the 365-day row fails.
  Result: 7 failed, the 365-day row among them.
- Allow 365 days: the 366-day rows fail.
  Result: 9 failed, the 366-day rows among them.
- Stop looking after ten years: the Eid of 2034 still fails the calendar, and the changed year 2050 does not.
  Result: 1 failed: the 2050 row; the Eid of 2034 row still passed.
- Leave the weekends on both sides out of a run: the 365-day row fails.
  Result: 11 failed, the 365-day row among them.
- Ignore changed years: the 2050 row and the change of a year fail.
  Result: 5 failed: the 2050 row, the change of a year, and three put-back tests.
- Judge `updateCalendar` on every change: the repair with new hours fails.
  Result: 2 failed: the repair with new hours and the repair with an added work day.

After the review of 1e, each run below over the same files, with two more unit rows (970 tests), none failing unmutated.
- Look to the end of 2201 only.
  Result: 1 failed: the run from 2200-12-31 into 2202.
  It also failed before the fix, so the horizon was a real defect.
- Look to the end of 2200 only.
  Result: 2 failed: that row and the run that begins in 2200.

Also after that review, what each command hands to the check (974 tests, one new test each, all passing on the code as it was).
- Give the put-back the work days read before the lock.
  Result: 1 failed: the put-back queued behind the cut of Friday.
- Judge an edit without the changed years it keeps (`changedYears: []`).
  Result: 1 failed: the edit beside the kept 350 days of 2028.
- Keep the year's old change beside the new one.
  Result: 1 failed: 366 days over an earlier change of the same year.
- Drop the entry's other changed years.
  Result: 1 failed: the 337 days that meet the moved 2028.

## Edge cases

- **Work on only a few days a year** is allowed, so a deadline can lie many years ahead.
  The clock then answers slowly but it answers: 260 working days with five free days a year end in 2085, and one such clock took 15 ms.
- **A clock that would run past 2200** is not covered; it needs a calendar with about one working day a year and the longest SLA.
- **A Node upgrade that changes a Hijri date** can in theory turn an accepted calendar into a refused one; deleting repairs it.
- **An entry refused for its length and its overlap:** the overlap is reported first, and the length after it is fixed.

## Acceptance criteria

- The reproduction of step 1 is refused on the running profile, and the request lists answer 200.
- Every write in the table is refused or allowed as it says, with the field it says.
- After any accepted write, `hasWorkLeft` is true, except for one that repairs a calendar only in part.
- The five built-in entries together are accepted, and no existing test of an accepted calendar changes.

## Checks

```
pnpm vitest run --project unit src/core/calendar src/organization/core
pnpm infra:up
pnpm vitest run --project integration src/organization src/core/calendar test/calendar-edits.test.ts test/lock-order.test.ts test/tenant-isolation.test.ts test/tenant-read-only.test.ts
node test/profile/check-profile.ts before-restart   # against compose.e2e.yaml
systemd-run --user --wait --pipe --quiet --same-dir -E PATH="$PATH" -E HOME="$HOME" pnpm check
```

Do not run `pnpm check` beside an image build ([notes](../tenant-calendar.notes.md)).

## Commit

`fix(calendar): refuse a calendar with no work left (contract 0.31.0)`

Body: holidays that left more than 366 days in a row without a working day made the clock give up, so the company's request lists answered 500 and its alerts stopped; every write that could store such a calendar now refuses it, and a delete never does.
Stage the files by name, with this spec, what was seen, its results, and the tick of T10.

## Out of scope

- A smaller limit for a holiday that is only unusually long: a long holiday is the company's choice.
- A limit on the number of entries: none exists, and the trigger is in the plan under "Deferred".
