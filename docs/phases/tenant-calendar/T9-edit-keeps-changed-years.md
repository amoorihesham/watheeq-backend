# T9 Edits of an entry that has changed years

Plan: [tenant-calendar.md](../tenant-calendar.md), pull request 1d-1.
Needs: [T7](T7-changed-years.md).
Status: built.
Built before T8, although its number is higher: no changed year can be made until every edit treats one right.

## Goal

When the IT-Admin edits a whole entry, each year changed on its own keeps its start date and length, or the edit is refused.
A changed year is dropped only when it no longer exists, and the record of changes then names it.
Removing an entry removes its changed years.
No two seasons share a day, changed years included.

## Read first

- The plan: "Changing one year", "Seasons in any year", "Record of changes", "Locks".
- `src/core/calendar/calendar-day.ts`: `yearlyPeriodsNear` and the two rules.
- `src/organization/core/calendar-rules.ts`: `checkCalendarDay` and `shareADay`.
- `src/organization/commands/update-calendar-day.ts` and `remove-calendar-day.ts`.
- `src/organization/core/settings-events.ts`: `calendarDayUpdated`.

## Files

Source:
- change `contracts/openapi.yaml`: text only; the version is already 0.29.0.
- change `src/core/calendar/calendar-day.ts`: one named year of an entry.
- change `src/organization/core/calendar-rules.ts`: the order of years, the split, and the season check.
- change `src/organization/core/settings-events.ts` and the `data` type in `src/audit/commands/record-audit-event.ts`: a list of numbers.
- change `src/organization/queries.ts`: delete changed years.
- change `src/organization/commands/update-calendar-day.ts`.

Tests: change `src/core/calendar/calendar-day.test.ts`, `src/organization/core/calendar-rules.test.ts`, `src/organization/core/settings-events.test.ts`, `src/audit/list-audit-events.test.ts`, and in `src/organization/commands/`: `add-calendar-day.test.ts`, `update-calendar-day.test.ts`, `remove-calendar-day.test.ts`.

Docs: change `docs/design.md`.

## Behaviour

### One named year, in `calendar-day.ts`

- `expectedPeriod(day: Recurrence, repeatYear: number): CalendarPeriod`: what the rule alone gives for that year.
  It ignores changes and does not care whether the entry had started; `changed` is false.
  It may only be asked about a yearly entry.
- `periodInYear(day: Recurrence, repeatYear: number): CalendarPeriod | null`: the changed period when there is one, else the expected one; null for a one-time entry and for a year before the first.
- `yearlyPeriodsNear` uses the two, so the clock, the list, and the checks share one answer.

### The order of years

A changed year must start after the year before it has ended, and end before the year after it starts.
Both neighbours are taken as they are: their own change when they have one, else the rule.

`staysInOrder(day: Recurrence, period: CalendarPeriod): boolean`, in `calendar-rules.ts`:
- the year before is `periodInYear(day, repeatYear - 1)`, and for the entry's first year `expectedPeriod(day, repeatYear - 1)`;
- the year after is `periodInYear(day, repeatYear + 1)`;
- true when `before.endDate < period.startDate` and `period.endDate < after.startDate`.

Why order and not only "no shared day": a year moved past its neighbour shares no day with it, but the two would then be swapped.
Why the first year has a neighbour too: without one, a typing mistake could move it back to 1970, out of every list the IT-Admin looks at.
It may still start before the entry's own first date, because the moon can be seen a day early.
Two periods may stand next to each other with no day between them.

This is all the engine needs.
A changed year is looked at wherever it lands, and every other year follows the rule, whose periods end before the next one starts (T4), so the look back of one repeat year stays right.
Checked with random entries: no two years of one entry ever shared a day or changed places.

### Splitting the changes, in `calendar-rules.ts`

`splitChangedYears(day: Recurrence): { kept: ChangedYear[]; dropped: number[] }`, asked with the new values and the stored changes:
- a one-time entry keeps none;
- a yearly one drops each change of a year that does not exist (`yearExists`): before its new first year, or expected to start after 2200-12-31; it keeps the rest;
- `dropped` is in ascending order.

`yearExists(day: Recurrence, repeatYear: number): boolean`, beside it, answers this for T9 and T8, so no edit keeps a year that could never be put back.

The entry's calendar never changes, because `builtIn` never does, so a repeat year always counts the same kind of year.
It does not always name the same period: a start moved across New Year, or by many months, puts the same number about a year away.
From 2028-01-01 to 2027-12-30, the year 2028 moves from January 2028 to December 2028.
The check therefore refuses a kept year whose expected start moves by more than 183 days.
Why refuse and not drop: the owner's rule is that a correction never disappears silently, and the IT-Admin can put that year back first.

### The check

`checkCalendarDay(input, builtIn, others, stored?)`: the last parameter is the entry as stored, with its old values and its changes, which only `updateCalendarDay` passes.
The check keeps the changes that `splitChangedYears` keeps under the new values.
After the start date and the length are found good, `overlaps` on `startDate` is given once when any holds:
- one of the kept changes does not stay in order under the new values;
- the expected start of a kept change's year differs by more than 183 days between the old values and the new ones, for Hijri entries too;
- the entry is a season other than Ramadan, and it shares a day with another such season, changed years on both sides included.

Name in the function's comment that an added entry has no changed years.

**The years compared.**
Nine years from the later of the two first years are not enough once years can be changed: when the entries clash every year and all nine were changed, the clash of the tenth is missed.
`shareADay` therefore compares every year in one range:
- from the earlier of: the later first year, and the year in which the earliest change of either entry starts;
- to 8 years after the later of: the later first year, and the year after the last changed one.
  A change counts up to its `repeatYear` or the year of its last day, whichever is later.

On 12,000 random pairs this agreed with comparing every year to 2199.
The plan's earlier wording, nine years plus the changed ones, missed the clash in 205 of the 4,000 pairs that were built with long runs of changed years.
Both seasons repeat by the Gregorian calendar, so a `repeatYear` is a calendar year here.

### Update

`updateCalendarDay`, after the lock and the second read:
1. Split the stored changes under the new values.
2. `checkCalendarDay` with the kept ones; an error writes nothing and drops nothing.
3. Write the entry, then `deleteChangedYears(tx, tenantId, dayId, dropped)` when `dropped` is not empty.
4. Record `calendarDayUpdated(before, after, dropped)`.

| Edit | A changed year |
|---|---|
| names, hours | stays |
| another length | keeps its own length |
| another start date, moving that year's expected start by 183 days or less | keeps its own start date |
| another start date, moving it by more | the edit is refused, 422 `overlaps` on `startDate` |
| to once | dropped, and it does not come back when the entry is made yearly again |
| a start date in a later repeat year | the years before it are dropped |
| a start date that puts that year's expected start after 2200-12-31 | dropped |
| any that puts a neighbour over it | the edit is refused, 422 `overlaps` on `startDate` |

A longer entry that runs into a changed year is refused on `startDate` too, although the length was edited.
Why: the plan gives this rule one field, and the client shows one message for it.

### Remove

`deleteCalendarDay` in `queries.ts` deletes the entry's changes, then the entry.
`removeCalendarDay` is its only caller and does not change.
`calendar_day.removed` keeps its keys; the changed years are not listed in it.

### Event

`calendar_day.updated` gets `droppedYears`, always there, an array of repeat years, empty when none was dropped.

### Contract, still 0.29.0

`updateCalendarDay`, after its second line:

```
        A year that has its own start date and length keeps them; every other year follows the new values.
        422 `overlaps` on `startDate` when such a year would no longer start after the year before it ends and end before the year after it starts.
        Such a year is dropped when the entry becomes one-time or now starts in a later year; `droppedYears` in the record of changes lists the years.
```

`removeCalendarDay`: "Removes the entry from every year, past years and years with their own dates included; ..."

`overlaps` in `FieldErrorCode`: "(on a calendar entry's `startDate`: seasonal hours that share a day, in any year, with other seasonal hours that are not the built-in Ramadan, or a year with its own dates that would no longer lie between the years before and after it)".

`AuditEvent`, at the end of the `calendar_day.updated` line: "and `droppedYears` (the `repeatYear` of each year whose own dates the edit dropped, empty when none; events written before 0.29.0 do not have it)."

### `docs/design.md`, section 3

The calendar line becomes `WorkingCalendar ─< CalendarDay (...) ─< CalendarDayChange (one year of a yearly entry: repeat year, start date, length)`.

## Steps

1. The two functions of the engine, tests first; `yearlyPeriodsNear` uses them and its tests pass unedited.
2. Order, split, and season check, tests first.
3. The event, the command, and the removal.
4. The contract text, `design.md`, and the mutations.

## Tests

### Unit, `calendar-day.test.ts`

- `expectedPeriod` of the Eid from 2027-03-09, 4 days: 1447 is 2026-03-20 to 2026-03-23, 1448 is 2027-03-09 to 2027-03-12, 1449 is 2028-02-26 to 2028-02-29; the same with 1448 changed.
- `periodInYear`: 1448 changed to 2027-03-10; 1449 by the rule; 1447 null; a one-time entry null.

### Unit, `calendar-rules.test.ts`

Splitting, for the Eid with 1448 and 1455 changed: a new length keeps both; a start on 2028-02-26 keeps 1455 and drops 1448; once drops both, in that order.

Order, through `checkCalendarDay` with a changed year:

| New values, yearly holiday | Changed year | Answer |
|---|---|---|
| from 2027-05-02, 1 day | 2027 on 2028-05-01, 1 day | accepted: 2028 starts the day after |
| from 2027-05-01, 1 day | the same | `overlaps`: the same day |
| from 2027-04-20, 1 day | the same | `overlaps`: 2028 would come before 2027 |
| from 2027-05-10, 10 days | 2028 on 2027-05-20, 1 day | accepted: 2027 ends on 19 May |
| from 2027-05-10, 11 days | the same | `overlaps` |
| from 2027-05-10, 1 day | 2027 on 2026-05-11, 1 day | accepted: the day after 2026 would have ended |
| from 2027-05-11, 1 day | the same | `overlaps`: the day itself |

Two changed neighbours: from 2027-05-10, with 2027 on 2028-05-20 and 2028 on 2028-06-01, accepted; with 2028 on 2028-05-15, `overlaps`.

Seasons, each asked in both orders, the changed one once as the input with its changes and once as the stored other.
Summer is yearly from 2027-07-01 for 62 days, with 2028 moved to 2028-10-01 for 30 days, so to 30 October:

| The other season | Shared |
|---|---|
| once, 2028-10-30, 3 days | yes |
| once, 2028-10-31, 3 days | no |
| once, 2028-07-10, 3 days | no: July 2028 is free |
| once, 2029-07-10, 3 days | yes |

- Summer with 2028 moved to 2028-12-20 for 30 days: once on 2029-01-18 is shared, on 2029-01-19 is not.
- Summer with 2027 moved to 2026-12-20 for 10 days: once on 2026-12-25, 2 days, is shared.
- Summer with each year from 2027 to 2036 moved to 1 October for 30 days: a yearly season from 2027-07-10 for 3 days is shared, first in 2037.
- Ramadan with a changed year over a season: allowed.

### Integration

`update-calendar-day.test.ts`, with changes written by `insertChangedYear`; the Eid has 1448 on 2027-03-10, 4 days:
- **6 days instead of 4:** 2027 lists 10 to 13 March, changed; 2028 lists 2028-02-26 to 2028-03-02; `droppedYears` is `[]`.
- **Made once:** 2027 lists 9 to 12 March with `repeatYear` null and `changed` false; no row is left in the table; `droppedYears` is `[1448]`.
  Made yearly again, 1448 is 9 to 12 March and not changed.
- **From 2028-02-26, with 1455 changed too:** `droppedYears` is `[1448]`, and 1455 is still changed.
- **Refused:** a yearly holiday from 2027-05-10 with 2027 on 2028-05-01, moved to 2027-04-20, is 422 `overlaps` on `startDate`; the entry, the change, and the events are as before.
- **Refused and nothing dropped:** the same entry made once with an empty name leaves the change in the table.
- Another entry's changes stay when one entry drops its own.

`add-calendar-day.test.ts`: summer with 2028 moved to 2028-10-01, 30 days; a once season on 2028-10-30 is refused, and one on 2028-07-10 is added.

`remove-calendar-day.test.ts`: an entry with two changed years is removed with both, its event has the same seven keys, and another entry's change stays.

`settings-events.test.ts`: `droppedYears` in the table row; the value walk accepts a list of whole numbers for that key only, and still refuses a list of names.
`list-audit-events.test.ts`: the new key in `calendar_day.updated`.

The races of an edit with a change of a year need the operation, so they are in [T8](T8-change-one-year.md).

## Guards and mutations

| Guard | Caller | Test that must fail without it |
|---|---|---|
| order of years, in `checkCalendarDay` | `updateCalendarDay` | the refused edit |
| season check with changed years, in `checkCalendarDay` | `addCalendarDay`, by `others` | the added season on 2028-10-30 |
| the same | `updateCalendarDay`, by its own changes | the unit pairs with changes on the input side |

Each run was over `src/core/calendar`, `src/organization`, `src/audit`, `test/calendar-edits.test.ts`, and `test/nfr7-real-requests.test.ts`, 765 tests.
- Pass no changes from `updateCalendarDay` to the check.
  Result: 2 failed: the refused edit, and a holiday with a changed year made into a season, a test added so the season check is proven at this caller too.
- Compare only for a shared day, not for order: the 2027-04-20 row fails.
  Result: 3 failed: that row, the refused edit, and "two changed neighbours" on 2028-05-15.
- Take the expected period of a neighbour that was changed: "two changed neighbours" fails.
  Result: 1 failed: "two changed neighbours" on 2028-06-01.
- Give the first year no year before it.
  Result: 1 failed: the row from 2027-05-11 with 2027 on 2026-05-11.
- Compare nine years only: the 2026 and the 2037 cases fail.
  Result: 2 failed: those two.
- Compare nine years and the changed ones: the 2037 case fails.
  Result: 2 failed: the 2037 case, and the 2026 case too, because the year added is the change's `repeatYear`, 2027.
- Do not delete the dropped rows: "made yearly again" fails.
  Result: 3 failed: "made yearly again", the later start, and "another entry's changes stay".
- Delete the changes of every entry in the update: "another entry's changes stay" fails.
  Result: 1 failed: that one.
- Delete only the entry on removal: the foreign key fails the removal.
  Result: 1 failed: the removal of an entry with two changed years.

Added after the review of 1d-1, over the same files, 781 tests:
- Remove the 183-day rule.
  Result: 7 failed: both refused moves through the command, the two New Year rows, the moves to 2027-10-10 and 2027-08-12, and the Eid moved 242 days.
- Leave the upper limit out of `yearExists`.
  Result: 3 failed: 1628, the split that drops 1627, and the command that drops and names it.

The season check also has its two `others` sides proven: with the other entry's changes ignored, 5 failed (the added season on 2028-10-30 among them); with the entry's own changes ignored, 5 failed (the unit pairs and the holiday made into a season).

## Edge cases

- **An edit that changes nothing:** no year is dropped, and the event is written as today.
- **The edited start date is the changed one** (the whole Eid moved to 10 March after 1448 was): 1448 stays marked as changed, and keeps its date in later edits.
- **A first year moved far back:** it is judged against the year before it as if the entry had already run, so an edit can be refused for a year that is in no list.
  It takes a first year changed by months; the way out is to put that year back first.
- **A yearly 29 February:** the neighbours are the 28th in common years, by the same rule as the list.

## Acceptance criteria

- No edit leaves two years of one entry on one day, swapped, or two seasons on one day.
- A change is lost only with an event that names its year, or with its entry.
- Every existing refusal, its field, and its order are as before for an entry without changes.

## Checks

```
pnpm vitest run --project unit src/core/calendar src/organization/core
pnpm infra:up
pnpm vitest run --project integration src/organization src/audit test/calendar-edits.test.ts test/nfr7-real-requests.test.ts
systemd-run --user --wait --pipe --quiet --same-dir -E PATH="$PATH" -E HOME="$HOME" pnpm check
```

## Commit

`feat(calendar): keep changed years when an entry is edited`

Body: an edit of a whole entry leaves the years changed on their own as they are, is refused when it would run into one, and names in the record of changes each one it drops; removing an entry removes them.
Stage the files by name, with this spec, its results, and the tick of T9.

## Out of scope

- The two operations, their events, and the races with an edit (T8).
- The 366-day check (T10).
- A warning before an edit drops a changed year: the client can compare with `changed` in its lists.
