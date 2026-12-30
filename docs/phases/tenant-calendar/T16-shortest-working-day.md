# T16 The shortest working day is one hour

Plan: [tenant-calendar.md](../tenant-calendar.md), pull request 1f, question Q11.
Needs: [T15](T15-close-as-long-as-you-want.md).
Status: built.

## Goal

Working hours and seasonal hours last at least one hour, so no company can make a clock slow by setting a day of a minute.
The contract becomes 0.32.0.

## Root cause

A request copies its working time when it is accepted, and the walk of the clock visits every working day until that time is used up.
The only rule on hours today is that they end after they start, so cutting the hours to one minute a week makes one clock walk hundreds of thousands of days, on the thread that answers everyone.

## Read first

- The plan: Q11.
- `src/organization/core/calendar-rules.ts`: `checkCalendar`, and the `hoursOk` part of `checkCalendarDay`.
- `src/core/calendar/working-calendar.ts`: `minuteOfDay`.
- `src/attachments/core/file-types.ts` and its test: how `x-max-file-bytes` and the code share one number.
- `migrations/0001_tenancy.sql`: the domain `time_of_day`, which is text, and the two checks "end after start".
- `docs/test-profile.md`: starting the profile, and "Shared settings".

## Files

14 in all.
- change `contracts/openapi.yaml`.
- add `migrations/0052_shortest_working_day.sql`.
- change `src/organization/core/calendar-rules.ts`.
- change `src/organization/core/calendar-rules.test.ts`, `src/organization/routes.test.ts`, and in `src/organization/commands/`: `update-calendar.test.ts`, `add-calendar-day.test.ts`, `update-calendar-day.test.ts`.
- change `test/calendar-entries-migration.test.ts`.
- change `docs/prd.md`, `docs/test-profile.md`, the plan, this spec, and the last line of T15, which points at "Deferred".

The commands do not change: they already ask `checkCalendar` and `checkCalendarDay`.

## Behaviour

### The rule

From start to end is 60 minutes or more: 08:00 to 09:00 is accepted, 08:00 to 08:59 is refused.
It is one rule for normal and seasonal hours, and it takes the place of "end after start", since a time that ends earlier is also shorter than an hour.

| Write | Field | Answer |
|---|---|---|
| `PUT /calendar` | `workingHours` | 422 `invalid_value` |
| `POST /calendar/days`, seasonal hours | `hours` | 422 `invalid_value` |
| `PUT /calendar/days/{id}`, seasonal hours, Ramadan included | `hours` | 422 `invalid_value` |
| a pick of Ramadan | - | never refused: the server's own hours are 10:00 to 16:00 |
| a changed year | - | it has no hours of its own |

- Field and code are those of "end after start" today, so the client needs no new message key.
  Why not `too_small`: it is for a number out of range, and `hours` is an object.
- The number of work days stays one or more.
- Hours cannot pass midnight, as today.
- **Each write is judged on its own hours only.**
  `PUT /calendar` does not look at the seasons, and a season does not look at the normal hours, so neither reads the other and no pair of writes at once can break the rule.
  This is enough: one set of hours counts on a work day, and every set has at least an hour on the wall clock.
  A day the clocks change can give less: in Europe/Berlin, hours of 02:00 to 03:00 on Sunday give nothing on the spring Sunday.
  It is harmless, since it is one day in a year and the clock goes on to the next.
  A long Ramadan day never makes up for a normal day under an hour: 08:00 to 08:01 is refused beside a Ramadan of 6 hours too.
- Only what is sent is judged: a company whose stored hours are fine is never refused for something else.

In `calendar-rules.ts`: `SHORTEST_DAY_MINUTES = 60`, exported, and one function that both checks ask, on `minuteOfDay(end) - minuteOfDay(start)`.
The order of the errors stays.

### Contract, 0.32.0

- `updateCalendar`, `addCalendarDay`, and `updateCalendarDay` each carry `x-shortest-day-minutes: 60`, beside their `operationId`.
  Why there and not on `HoursRange`: `x-max-file-bytes` sits on its operation too, and the validators refuse a keyword they do not know inside a schema.
- `updateCalendar`: "`workDays` has no duplicates and is not empty, and `workingHours` lasts at least 60 minutes (`x-shortest-day-minutes`); otherwise 422 `invalid_value` on the field."
- `addCalendarDay`: "Seasonal hours last at least 60 minutes (`x-shortest-day-minutes`): 422 `invalid_value` on `hours`."
  `updateCalendarDay` already says "the same rules as `addCalendarDay`".
- `HoursRange`: "From `start` to `end` on the same day, 60 minutes or more."

It is a new number because 1e is its own pull request with 0.31.0.
It counts as **breaking**: hours of 1 to 59 minutes were accepted before.
In practice no form offers them, and nothing is deployed.

### Migration `0052_shortest_working_day.sql`

The rule is also a constraint, as `.claude/rules/database.md` asks:
- `working_calendars_shortest_day` on `working_start` and `working_end`.
- `calendar_days_shortest_hours` on `hours_start` and `hours_end`; a holiday has neither and passes.

Both count minutes from the text: hours from characters 1 and 2 times 60, plus characters 4 and 5.
The two older checks "end after start" stay.

**A stored row that breaks it stops the file with nothing changed.**
Nothing is deployed, so only a development row can, and the error names the constraint.
Its owner sets longer hours and runs it again.
Why not make such hours longer in the file: it would move that company's deadlines without anyone choosing it.

### What can still make a clock slow

Measured on the walk at 186c816, one clock, Node 26, the clock starting 2026-11-08 10:00, with no Ramadan, which would hide the problem.
The longest working time a request can have is 260 days accepted while the day was 00:00 to 23:59, which is 6,236 hours.

| Working time | Hours afterwards | One clock | Due |
|---|---|---|---|
| 2,340 h (260 days of 9 h) | five days of 9 h | 4 ms | 2027 |
| 2,340 h | one hour, five days a week | 26 ms | 2035 |
| 2,340 h | one hour a week | 36 ms | 2071 |
| 6,236 h | one hour a week | 94 ms | 2146 |
| 6,236 h | one hour a week, and a yearly holiday of 364 days | 93 ms | 2319 |
| 6,236 h | the same with 100 more yearly entries | 178 ms | 2319 |
| 2,340 h | **one minute a week, refused from now on** | 2,029 ms | 4717 |
| 6,236 h | **one minute a week, refused from now on** | 5,485 ms | 9197 |

- The worst case left is about 0.1 s for one clock, 58 times less than today, and about 0.2 s with 100 entries.
- It adds up over a list: 100 such requests would hold the API for about 10 s, but every one of them must have been accepted with 260 days of 24 hours before the company cut its week to one hour.
  That is not a company that works, so nothing more is built; the trigger is in the plan under "Deferred".
- The sweep pays more than a list: on every pass, 60 seconds by default, `dueEscalations` walks up to three times for each open request.
  For one request of 6,236 hours on a one-hour week the review measured 93 ms for one clock and 242 ms for one sweep check.
  So 100 such requests would block the thread for about 24 s of every minute, which the review extrapolated and did not measure.
- The largest SLA is 260 days and the largest notice time 240 hours, in the contract already.
- Nothing extends a request's working time: no operation does, a changed policy counts for new requests only, and a pause moves the deadline without adding work.
- A long closure is skipped whole (T15), so it adds nothing.

### `docs/prd.md`, after FR-1.15

> **FR-1.16.** The system must refuse working hours and seasonal hours shorter than one hour.
> *Check:* hours of 08:00 to 08:59 are refused with an error on the hours, for the normal week and for Ramadan, and 08:00 to 09:00 are accepted.

`docs/test-profile.md`, "Changes": "2026-12-30: working hours and seasonal hours last at least 60 minutes; no seeded value and no deadline moved."

## Steps

1. **The reproduction, done before any change** by the coordinator, on the e2e profile built from 186c816; the builder need not repeat it.
   Setup:
   1. As `gc@acme.sa`: `PUT /sla-policies/legal_opinion/normal` to 260 days, then submit a new legal opinion and accept it: 2,340 hours.
   2. As `it@acme.sa`: remove Ramadan with `DELETE /calendar/days/{id}`.
      Without this step the problem hides: the seeded Ramadan gives 6 hours on each of its Sundays, whatever the normal hours are.
   3. As `it@acme.sa`: `PUT /calendar` to Sunday only, with the hours of the row below; the body's field is `timezone`.

   Seen:

   | Calendar | Request detail | `deadlineAt` |
   |---|---|---|
   | Ramadan still there, one minute a week | 0.10 s | `2113-07-02T12:04Z` |
   | Ramadan removed, normal hours | 0.009 s | not noted |
   | Ramadan removed, one minute a week | 2.13, 7.76, and 2.05 s; the list 2.13 s | `4722-07-30T05:01Z` |
   | Ramadan removed, one hour a week | 0.041 s | `2072-12-18T06:00Z` |

   A `GET /me` without a session, sent 0.3 s after such a slow detail, took 1.77 s and not about 0.001 s: the thread is blocked for everyone.
   Why the second detail took 7.76 s was not looked into; a sweep pass doing the same work in between is a guess.
2. The unit cases, then the rule.
3. The refusals at each command and over HTTP, then the contract.
4. The migration and its tests.
5. The documents and the mutations.
6. The same setup on the profile built from the new code, with Ramadan removed first:
   - Sunday 08:00 to 08:01 is 422 `invalid_value` on `workingHours`, and the detail is as fast as before.
   - Sunday 08:00 to 09:00 is 200, and the detail is due `2072-12-18T06:00:00.000Z`; write its time.
   - Ramadan picked again and edited to 10:00 to 10:59 is 422 on `hours`.

   Restart the profile afterwards, because the setup changes the seeded policy and calendar.
   Seen (2026-12-30, profile built from the code of commit 2), the new opinion accepted and Ramadan removed, three reads each:

   | Write | Answer | Request detail | `deadlineAt` |
   |---|---|---|---|
   | none, normal hours | - | 8 to 10 ms | `2027-11-18T07:00:00.000Z` |
   | Sunday 08:00 to 08:01 | 422 `invalid_value` on `workingHours` | 7 to 8 ms | unchanged |
   | Sunday 08:00 to 09:00 | 200 | 44 to 46 ms | `2072-12-18T06:00:00.000Z` |
   | Ramadan picked, then edited to 10:00 to 10:59 | 201, then 422 `invalid_value` on `hours` | - | - |

   The log had no "unhandled error" and no "firing escalations failed".
   After a restart, `check-profile.ts before-restart` passed with 129 `ok` lines.

## Tests

### Unit, `calendar-rules.test.ts`, written by hand

| Hours | Minutes | `workingHours` and `hours` |
|---|---|---|
| 08:00 to 09:00 | 60 | accepted |
| 08:00 to 08:59 | 59 | refused |
| 09:59 to 10:59 | 60 | accepted |
| 09:59 to 10:58 | 59 | refused |
| 22:59 to 23:59 | 60 | accepted |
| 23:00 to 23:59 | 59 | refused |
| 00:00 to 23:59 | 1,439 | accepted |
| 08:00 to 08:00 | 0 | refused |
| 17:00 to 08:00 | less than 0 | refused |

Each row runs for the normal week, for a season, and for the built-in Ramadan.
One work day with one hour is accepted.

### Integration

- `update-calendar.test.ts`, `add-calendar-day.test.ts`, `update-calendar-day.test.ts`: 59 minutes refused on the field with nothing written and no event, and 60 accepted; the update for a season and for the built-in Ramadan.
- `routes.test.ts`:
  - the refusal of each of the three operations, valid to the contract;
  - `x-shortest-day-minutes` of each of the three equals `SHORTEST_DAY_MINUTES`;
  - a request accepted on Sunday 2026-11-08 10:00 with an SLA of 260 days, in a company without any entry, Ramadan included, whose week is then cut to Sunday 08:00 to 09:00, answers 200 and is due `2071-09-13T06:00:00.000Z`.
    By hand: 2,340 hours are 2,340 Sundays; the first is 15 November 2026, and 2,339 weeks later, 16,373 days, is Sunday 13 September 2071, 09:00 in Riyadh.
- `update-calendar.test.ts`: 59 minutes are refused beside a picked Ramadan of 6 hours, and 60 accepted beside a season of 60.
- `calendar-entries-migration.test.ts`, on the finished schema: 59 minutes refused by name and 60 accepted, for both tables; a holiday without hours is stored.
- The same file, from a database at 0051: a stored week of 59 minutes, and a stored season of 59, each stop 0052 by its constraint name, with the row unchanged and neither constraint left behind; rows of 60 let it apply.

### Existing tests with shorter hours

Searched in every test, fixture, and answer key:
- `calendar-rules.test.ts`, "a short day": 09:00 to 09:01 is accepted today.
  The requirement changed (Q11), so it becomes the 60-minute row.
- The others with less than an hour are refused already and stay: 17:00 to 08:00 twice, 08:00 to 08:00, 10:00 to 09:00, and 10:00 to 10:00.

## Guards and mutations

Write the count of each run here, only from runs that were made.
Each run was `src/organization`, `test/calendar-entries-migration.test.ts`, and `test/calendar-edits.test.ts`: 819 tests, all passing without a mutation, and no test timed out.
- Allow 59 minutes: the 59 rows fail.
  Result: 8 failed: the three 59 rows of the rule, the four command refusals of 59 minutes, and the HTTP refusals.
- Ask for 61: the 60 rows fail.
  Result: 11 failed, among them the three 60 rows, "a short day", and the four command cases of 60.
- Compare hours only, not minutes: 09:59 to 10:58 fails.
  Result: 1 failed: 09:59 to 10:58.
- Put "end after start" back in `checkCalendar` alone, then in `checkCalendarDay` alone: that side's rows and its commands fail.
  Result: in `checkCalendar` 5 failed (three rows, the update of the week, HTTP); in `checkCalendarDay` 7 failed (three rows, the add and both edits, HTTP).
- Take the `checkCalendar` call out of `update-calendar.ts`, and the `checkCalendarDay` call out of the add and of the update, each in turn: that command's refusal fails.
  Result: week 7 failed, add 12, edit 15; each includes that command's refusals of 59 minutes.
- Leave each constraint out of the migration in turn: its schema test fails.
  Result: 1 failed each: the test of that constraint.
- Add `NOT VALID` to each constraint in turn: its stored-row test fails.
  Result: 1 failed each, of the 36 tests of `test/calendar-entries-migration.test.ts`.
- Change the number in the contract: the test of `x-shortest-day-minutes` fails.
  Result: 1 failed, with `addCalendarDay` at 61.

## Edge cases

- **A half day in Ramadan of 45 minutes:** refused, as the owner decided.
- **An open request when the hours change:** it keeps its working time, as today.
- **A holiday sent with hours:** still 422 on `hours`, whatever their length.

## Acceptance criteria

- With Ramadan removed, the minute-long week of step 1 is refused on the running profile, on `workingHours`.
- 60 minutes are accepted and 59 refused on `PUT /calendar`, on adding a season, and on editing a season or Ramadan.
- Picking Ramadan still works.
- Every existing test but "a short day" passes unchanged.

## Checks

```
pnpm vitest run --project unit src/organization/core
pnpm infra:up
pnpm vitest run --project integration src/organization test/calendar-entries-migration.test.ts test/calendar-edits.test.ts
node test/profile/check-profile.ts before-restart   # against compose.e2e.yaml
systemd-run --user --wait --pipe --quiet --same-dir -E PATH="$PATH" -E HOME="$HOME" pnpm check
```

Do not run `pnpm check` beside an image build ([notes](../tenant-calendar.notes.md)).

## Commits

On `fix/shortest-working-day`, from the reviewed tip of `fix/calendar-without-work`:
1. `docs(plan): spec the shortest working day`: this spec, the plan, and the line in T15.
2. `fix(calendar)!: refuse hours under one hour (contract 0.32.0)`: the rest.
   Body: a week of one minute made one clock take seconds and held up every company's requests; the owner set one hour as the shortest day, for normal and seasonal hours.
   Breaking: hours of 1 to 59 minutes were accepted before.

Stage the files by name, with this spec's results and the tick of T16.

## Out of scope

- A faster walk: the owner chose a rule on the input.
- A larger shortest day, or a smallest number of work days.
