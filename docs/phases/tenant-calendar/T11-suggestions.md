# T11 Suggestions

Plan: [tenant-calendar.md](../tenant-calendar.md), pull request 1c-1.
Needs: [T5](T5-default-entries.md).
Status: built.

## Goal

The IT-Admin sees every known holiday and Ramadan that the company's calendar does not have, with its next expected date, and adds one with a single call.
A suggestion counts in no deadline until it is picked.
The contract becomes 0.27.0, an addition.

## Read first

- The plan: "Suggestions" and "Record of changes".
- `src/organization/commands/add-calendar-day.ts`: the permission check, the calendar lock, and the event this command copies.
- `src/organization/core/default-calendar.ts`: `BUILT_IN_ENTRIES`, which moves.
- `src/organization/settings.ts`: `listCalendarDays`, `currentYear`, and `getCalendarDay`.
- `src/platform/contract/register-operation.ts`: a bad path parameter is `not_found`, before the handler runs.
- `docs/codebase.md` section 5: the order of refusals.

## Files

Source:
- change `contracts/openapi.yaml`.
- add `src/organization/core/built-in-days.ts`: the five definitions and their next expected date.
- change `src/organization/core/default-calendar.ts`: import the definitions; its result does not change in this task.
- change `src/core/calendar/time-zone.ts`: the date in a zone.
- add `src/organization/commands/accept-calendar-suggestion.ts`.
- change `src/organization/settings.ts`: `listCalendarSuggestions`.
- change `src/organization/queries.ts`: `insertCalendarDay` takes the mark.
- change `src/organization/commands/add-calendar-day.ts`: pass a null mark.
- change `src/organization/routes.ts`: the two operations.

Tests:
- add `src/organization/core/built-in-days.test.ts` and `src/organization/commands/accept-calendar-suggestion.test.ts`.
- change `src/core/calendar/time-zone.test.ts`, `src/organization/routes.test.ts`, `test/calendar-edits.test.ts`, `test/support/calendar-days.ts`.
- change the walks: `test/tenant-isolation.test.ts`, `test/tenant-read-only.test.ts`, `test/outgoing-gc-read-only.test.ts`, `test/internal-note-guard.test.ts`.

No migration: the mark, its unique rule, and its kind rule are in the table since 0049.

## Behaviour

### Contract

`info.version` is `0.27.0`.

New paths, after `/calendar/days/{id}`:

```yaml
  /calendar/suggestions:
    get:
      tags: [organization]
      operationId: listCalendarSuggestions
      summary: Known holidays and Ramadan the calendar does not have (FR-1.13)
      description: |
        Needs `org.manage`.
        A suggestion counts in no deadline until it is accepted.
        Every built-in entry the company does not have is listed, one it removed included, ordered by `startDate`, then `builtIn`; the list is empty when it has all of them.
        `startDate` is the first day of the first expected period whose last day is today or later in the company's time zone, so a Ramadan already running is listed from its first day.
        Hijri dates come from the Umm al-Qura calendar; the official date can differ by a day.
      responses:
        '200':
          description: Suggestions.
          content:
            application/json:
              schema:
                type: object
                required: [items]
                properties:
                  items:
                    type: array
                    items: { $ref: '#/components/schemas/CalendarSuggestion' }
              example:
                items:
                  - builtIn: ramadan
                    kind: seasonal_hours
                    nameAr: رمضان
                    nameEn: Ramadan
                    startDate: '2027-02-08'
                    lengthDays: 30
                    repeats: yearly
                    hours: { start: '10:00', end: '16:00' }
                  - builtIn: eid_al_fitr
                    kind: holiday
                    nameAr: عيد الفطر
                    nameEn: Eid al-Fitr
                    startDate: '2027-03-09'
                    lengthDays: 4
                    repeats: yearly
                    hours: null
        '400': { $ref: '#/components/responses/BadRequest' }
        '401': { $ref: '#/components/responses/Unauthenticated' }
        '403': { $ref: '#/components/responses/Forbidden' }
        '500': { $ref: '#/components/responses/InternalError' }
  /calendar/suggestions/{builtIn}/accept:
    parameters:
      - name: builtIn
        in: path
        required: true
        schema: { $ref: '#/components/schemas/BuiltInDay' }
    post:
      tags: [organization]
      operationId: acceptCalendarSuggestion
      summary: Add a suggested holiday or Ramadan to the calendar (FR-1.13)
      description: |
        Needs `org.manage`.
        Takes no body and adds the entry as `listCalendarSuggestions` shows it, yearly and with both names; change it afterwards with `updateCalendarDay`.
        `startDate` is worked out again at this moment, so read it from the reply.
        Every running clock recomputes, and an alert already sent stays sent.
        404 when the company already has the entry, and for a `builtIn` that is not known: read the list again.
        Writes `calendar_day.added` to the record of changes, without the names.
      responses:
        '201':
          description: Added.
          content:
            application/json:
              schema: { $ref: '#/components/schemas/CalendarDay' }
        '400': { $ref: '#/components/responses/BadRequest' }
        '401': { $ref: '#/components/responses/Unauthenticated' }
        '403': { $ref: '#/components/responses/Forbidden' }
        '404': { $ref: '#/components/responses/NotFound' }
        '409': { $ref: '#/components/responses/TenantReadOnly' }
        '500': { $ref: '#/components/responses/InternalError' }
```

New schemas, after `CalendarDay`:

```yaml
    BuiltInDay:
      type: string
      enum: [ramadan, eid_al_fitr, eid_al_adha, founding_day, national_day]
      description: An entry the server knows. A company has each at most once.
    CalendarSuggestion:
      allOf:
        - type: object
          required: [builtIn]
          properties:
            builtIn: { $ref: '#/components/schemas/BuiltInDay' }
        - $ref: '#/components/schemas/CalendarDayInput'
```

Other text:
- The `organization` tag: "(FR-1.1 to FR-1.3, FR-1.6, FR-1.13)", and a table row: "`listCalendarSuggestions`, `acceptCalendarSuggestion` | IT-Admin, Tenant-Admin".
- `removeCalendarDay` gains one line: "A built-in entry that is removed is offered again by `listCalendarSuggestions`."
- `CalendarDay.builtIn` and the event lines do not change.

### The definitions, in `built-in-days.ts`

- `BUILT_IN_ENTRIES` and its types move here as they are.
  `defaultCalendar` imports them until T14.
- `builtInEntry(builtIn: BuiltInDay)` gives one definition, and the type system must guarantee that each of the five has one.
- `suggestedEntry(builtIn: BuiltInDay, today: string): CalendarDayInput & { builtIn: BuiltInDay }` gives the entry as it is listed and stored: both names, kind, length, `hours` (null for a holiday), `repeats` `yearly`, and the next expected `startDate`.
- **The next expected date.**
  Take the entry's date in the year of `today` and in the year after it, by its own calendar: the Hijri year for Ramadan and the Eids, the Gregorian year for the other two.
  The answer is the first of the two whose last day, `lastDayOf(start, lengthDays)`, is `today` or later.
  Two years are enough, because no built-in period runs over the end of its own year.

### The date of today

`dateIn(timeZone: string, at: Date): string` in `time-zone.ts` gives `YYYY-MM-DD` in that zone.
`currentYear` in `settings.ts` uses it, so there is one way to ask.
Both the list and the pick use the tenant's stored `time_zone`, never a fixed Riyadh.

### List

`listCalendarSuggestions(deps, actor)` in `settings.ts`: 403 without `canManageOrg`; read the calendar row and the tenant's entries; keep the built-in days for which no entry has that mark; sort by `startDate`, then `builtIn`.
An entry of the company's own on the same day, or with the same name, hides nothing: only the mark counts.

### Pick

`acceptCalendarSuggestion(deps, actor, { builtIn }): Promise<string>` returns the new entry's ID, in this order:
1. 403 without `canManageOrg`, before any lock.
2. In one transaction: `findWorkingCalendarForUpdate`.
3. Read the tenant's entries under the lock; one with this mark is 404 `not_found`.
4. `insertCalendarDay(tx, tenantId, entry, builtIn)`, with `suggestedEntry` for today in the locked row's zone.
5. Record `calendarDayAdded` with the actor, in the same transaction.

The route answers 201 with `getCalendarDay`.

`insertCalendarDay` gets a fourth, required parameter, `builtIn: BuiltInDay | null`, so no caller can forget it; `addCalendarDay` passes null.
`checkCalendarDay` is not called: the five definitions are constants, and a unit test shows that each passes it.
If the unique rule `calendar_days_built_in_key` ever refuses, the answer stays 500, because it means the lock failed.

### Refusals

| Case | Answer |
|---|---|
| No session | 401 |
| Read-only tenant, list | 200 |
| Read-only tenant, pick | 409 `tenant_suspended` or `tenant_ended`, from the shared gate |
| `builtIn` not one of the five, whoever asks | 404 `not_found`, from the shared rule for path parameters |
| GC, handler, section manager, requester, outgoing GC | 403 `forbidden`, for a held and a free entry alike |
| The tenant already has the entry | 404 `not_found` |

### Event

`calendar_day.added`, with `targetId` the new entry's ID and exactly these seven keys; for Eid al-Adha picked at the pinned instant:
`kind` `holiday`, `builtIn` `eid_al_adha`, `repeats` `yearly`, `startDate` `2027-05-16`, `lengthDays` 4, `startTime` null, `endTime` null.
No name is in it.

## Steps

1. `dateIn`, then `built-in-days.ts`, each test first.
2. The contract, the list, the pick, and the routes.
3. The command tests and the race.
4. The four walks, the deadline case, and the mutations.

## Tests

Until T14 a new tenant still has all five entries, so these tests first remove them.
Add `removeBuiltIns(deps, tenant)` to `test/support/calendar-days.ts`, which removes every entry with a mark through `removeCalendarDay` as the Tenant-Admin.
T14 deletes it.

### Unit, `built-in-days.test.ts`

Next expected first day, typed by hand.
The dates of 2026 to 2028 are the published Umm al-Qura ones T1 lists; the two rows marked "Node's table" are in a test of their own that says so.

| Entry | Today | Start | Why |
|---|---|---|---|
| Ramadan | 2027-02-07 | 2027-02-08 | the day before |
| Ramadan | 2027-02-08 | 2027-02-08 | its first day |
| Ramadan | 2027-02-20 | 2027-02-08 | during it |
| Ramadan | 2027-03-09 | 2027-02-08 | the last of its 30 days |
| Ramadan | 2027-03-10 | 2028-01-28 | the day after |
| Eid al-Fitr | 2027-03-08 | 2027-03-09 | the day before |
| Eid al-Fitr | 2027-03-09 | 2027-03-09 | its first day |
| Eid al-Fitr | 2027-03-12 | 2027-03-09 | its last day |
| Eid al-Fitr | 2027-03-13 | 2028-02-26 | the day after |
| Eid al-Adha | 2027-05-15 | 2027-05-16 | the day before |
| Eid al-Adha | 2027-05-16 | 2027-05-16 | its first day |
| Eid al-Adha | 2027-05-19 | 2027-05-16 | its last day |
| Eid al-Adha | 2027-05-20 | 2028-05-05 | the day after |
| Founding Day | 2027-02-21 | 2027-02-22 | the day before |
| Founding Day | 2027-02-22 | 2027-02-22 | the day itself |
| Founding Day | 2027-02-23 | 2028-02-22 | the day after |
| National Day | 2027-09-22 | 2027-09-23 | the day before |
| National Day | 2027-09-23 | 2027-09-23 | the day itself |
| National Day | 2027-09-24 | 2028-09-23 | the day after |
| Ramadan | 2030-02-04 | 2030-12-26 | the second Ramadan of 2030; Node's table |
| Ramadan | 2031-01-10 | 2030-12-26 | running over New Year; Node's table |

- All five at 2026-11-08, compared whole with names, kind, length, hours, and `yearly`: Ramadan 2027-02-08, Founding Day 2027-02-22, Eid al-Fitr 2027-03-09, Eid al-Adha 2027-05-16, National Day 2027-09-23.
- All five at 2026-01-01: their periods in 2026, through `periodsTouching`, are the Ramadan and holidays of `calendar2026` in the answer key.
- Each of the five passes `checkCalendarDay` with its own mark and the other four as `others`.

`time-zone.test.ts`: 2027-03-12T22:00Z is `2027-03-13` in `Asia/Riyadh` and `2027-03-12` in `Europe/London`.

### Integration, `accept-calendar-suggestion.test.ts`

- After `removeBuiltIns`, the list has five items in this order at the pinned instant: Ramadan, Founding Day, Eid al-Fitr, Eid al-Adha, National Day, with the dates above.
- A tenant that has all five gets an empty list; one that removed only Eid al-Adha gets only that one.
- Picking Eid al-Adha stores one row with the mark, both names, 2027-05-16, 4 days, `yearly`; writes the one event above; and takes it off the list.
  Neither name is anywhere in the event's data as text.
- Picking Ramadan stores its hours, 10:00 to 16:00, and the event has them.
- Removed after the pick, Eid al-Adha is offered again, and picked again it has a new ID.
- A pick at 2027-02-20 stores Ramadan from 2027-02-08.
- The zone: at 2027-03-12T22:00Z a tenant in `Asia/Riyadh` is offered Eid al-Fitr from 2028-02-26, and one set to `Europe/London` from 2027-03-09; each pick stores the date its list showed.
- A company holiday named "Eid al-Adha" on 2027-05-16 leaves the suggestion on the list, and the pick still works.
- A second pick of the same entry is `not_found`, with still one row and one event.
- 403 for the GC and a handler, on the list and on the pick, for a held and a free entry, with nothing written; the IT-Admin and the Tenant-Admin may do both.
- **Two picks at once.**
  Hold the calendar row, start two picks of Eid al-Fitr, wait for two lock waiters, release: one succeeds, one is `not_found`, and there is one row and one event.
  Without the lock the loser fails on the unique rule instead, which is not a refusal, so the test goes red.

### HTTP, `routes.test.ts`

Every reply is valid to the contract:
- list, pick (201, the whole `CalendarDay`), pick again (404), list without it;
- a pick of `eid`, of `Ramadan`, and of a UUID: 404 `not_found`, for the Tenant-Admin and for the GC;
- 403 for the GC and a handler, and 401 without a session, on both.

### Walks

- `tenant-isolation`:
  - List: A has no Founding Day and B has it; A's list shows it.
    Then A picks it and B removes it; A's list no longer shows it.
  - Pick: B has National Day and A does not; A's pick is 201, the row is A's, and B's rows and events are as before.
- `tenant-read-only`: `listCalendarSuggestions` in `READS` as `admin`; `acceptCalendarSuggestion` in `REFUSED`, with `builtIn: () => 'national_day'` in `PATH_PARAMS`.
- `outgoing-gc-read-only` and `internal-note-guard`: both operations beside the other calendar ones.

### Deadline, `test/calendar-edits.test.ts`

A normal legal_opinion (10 working days, 5,400 minutes), accepted Thursday 2027-05-13 08:00 in Riyadh, in a tenant whose built-ins were removed.
- **Suggested, not picked:** Thu 13 May (1), Sun 16 to Thu 20 (6), Sun 23 to Wed 26 (10): due Wednesday 26 May 17:00, `2027-05-26T14:00:00.000Z`.
- **Picked:** Eid al-Adha takes Sun 16 to Wed 19 May.
  Thu 13 (1), Thu 20 (2), Sun 23 to Thu 27 (7), Sun 30, Mon 31, Tue 1 June (10): due Tuesday 1 June 17:00, `2027-06-01T14:00:00.000Z`.
- **Removed again:** 26 May once more, with the entry back on the list.

## Guards and mutations

| Guard | Where | Test that must fail without it |
|---|---|---|
| calendar row lock | `findWorkingCalendarForUpdate` in `accept-calendar-suggestion.ts` | two picks at once |
| already picked | the check of the mark in `accept-calendar-suggestion.ts` | a second pick, and two picks at once |
| permission | `canManageOrg` in `accept-calendar-suggestion.ts` | 403 on the pick |
| permission | `canManageOrg` in `listCalendarSuggestions` | 403 on the list |

Write the count of each run here, only from runs that were made.
Each run was `pnpm vitest run src/organization src/core/calendar test/calendar-edits.test.ts test/tenant-isolation.test.ts`, 755 tests in 42 files.
- Take out the lock in the pick (read the row without it).
  Result: 1 failed, 754 passed: two picks at once.
- Take out the check of the mark.
  Result: 3 failed, 752 passed: the second pick, two picks at once, and the HTTP list and pick.
- Take out the permission check of the pick.
  Result: 3 failed, 752 passed: the GC, the handler, and the HTTP 403.
- Take out the permission check of the list.
  Result: 3 failed, 752 passed: the GC, the handler, and the HTTP 403.
- Compare the first day, not the last, with today: the "during it" and "last day" rows fail.
  Result: 7 failed, 748 passed: "during it", the last day of Ramadan, Eid al-Fitr, and Eid al-Adha, the Ramadan over New Year, the pick of a running Ramadan, and the London zone case.
- Use Riyadh instead of the tenant's zone in the pick, then in the list: the zone case fails each time.
  Result: in the pick 1 failed, 754 passed, and in the list 1 failed, 754 passed: the London zone case both times.
- Insert a null mark: the pick and the second pick fail.
  Result: 10 failed, 745 passed, the pick and the second pick among them.
- Drop the tenant filter of `findCalendarDays`: the isolation case of the list fails.
  Result: 30 failed, 725 passed, the isolation case of the list among them.
- Added after the review of 1c-1: use Riyadh instead of the tenant's zone for the default year of `GET /calendar/days` (`settings.ts`): the London case of `settings.test.ts` fails.
  Result: 1 failed, 756 passed, of 757 tests in 42 files: the London case.

## Edge cases

- **Midnight between the list and the pick:** the pick works out its own date, and the reply shows it.
- **1 Shawwal of a year with a 29-day Ramadan** (9 March 2027): Ramadan is still offered from this year, because the entry has 30 days; the next day it is next year's.
- **Entries kept once or moved:** a built-in entry the tenant made one-time, renamed, or moved still has its mark, so it is not suggested.
- **Removed after this year's date:** the entry comes back from next year; the plan says how the IT-Admin gets this year's back.
- **A pick while the same entry is being removed:** both wait on the calendar row, so the pick is 201 after the removal and 404 before it.

## Acceptance criteria

- Exit criterion 11 holds over HTTP.
- `defaultCalendar` gives the same result as before; its test passes unedited.
- A tenant that never calls the two operations sees no change.

## Checks

```
pnpm vitest run --project unit src/organization/core src/core/calendar
pnpm infra:up
pnpm vitest run --project integration src/organization test/calendar-edits.test.ts test/tenant-isolation.test.ts test/tenant-read-only.test.ts test/outgoing-gc-read-only.test.ts test/internal-note-guard.test.ts
systemd-run --user --wait --pipe --quiet --same-dir -E PATH="$PATH" -E HOME="$HOME" pnpm check
```

## Commit

`feat(calendar): suggest missing built-in entries (contract 0.27.0)`

Body: a built-in holiday or Ramadan the company does not have is offered with its next expected date, and one call adds it; a suggestion moves no deadline.
Stage the files by name, with this spec, its results, and the tick of T11.

## Out of scope

- The empty start, the demo seed, `prd.md`, and the test profile (T14).
- The 366-day check on the pick (T10).
- Hiding a suggestion for good: nobody asked for it.
