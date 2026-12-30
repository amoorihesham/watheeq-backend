# T8 Change one year, and put it back

Plan: [tenant-calendar.md](../tenant-calendar.md), pull request 1d-2.
Needs: [T9](T9-edit-keeps-changed-years.md).
Status: built.

## Goal

The IT-Admin moves the Eid of one year, or gives it another length, and every other year stays where it was.
One more call puts that year back on the entry's rule.
The contract becomes 0.30.0, an addition.

## Read first

- The plan: "Changing one year", "Record of changes", "Locks".
- `src/organization/core/calendar-rules.ts`: `staysInOrder` and `shareADay` (T9).
- `src/organization/commands/update-calendar-day.ts`: the look without a lock, the lock, and the second read.
- `src/platform/contract/register-operation.ts`: `queryCoercion`.
- `docs/codebase.md` section 5: 404, 409, 403, then 422.
- `src/organization/commands/update-calendar-day.test.ts`: the race with `heldOpen` and `waitForLockWaiters`.

## Files

Source:
- change `contracts/openapi.yaml`.
- change `src/platform/contract/register-operation.ts`: whole numbers in a path.
- add `src/organization/commands/change-calendar-day-year.ts` and `src/organization/commands/reset-calendar-day-year.ts`.
- change `src/organization/core/calendar-rules.ts`, `src/organization/core/settings-events.ts`, `src/organization/queries.ts`, `src/organization/settings.ts`, `src/organization/routes.ts`.

Tests:
- add `src/organization/commands/change-calendar-day-year.test.ts` and `src/organization/commands/reset-calendar-day-year.test.ts`.
- change `src/platform/contract/register-operation.test.ts`, `src/organization/core/calendar-rules.test.ts`, `src/organization/core/settings-events.test.ts`, `src/organization/routes.test.ts`, `src/audit/list-audit-events.test.ts`, `test/calendar-edits.test.ts`.
- change the four walks: `test/tenant-isolation.test.ts`, `test/tenant-read-only.test.ts`, `test/outgoing-gc-read-only.test.ts`, `test/internal-note-guard.test.ts`.

Docs: change `docs/test-profile.md`.

## Behaviour

### Contract, 0.30.0

Set `info.version` to `0.30.0`.
New path, after `/calendar/days/{id}`:

```yaml
  /calendar/days/{id}/years/{repeatYear}:
    parameters:
      - name: id
        in: path
        required: true
        schema: { $ref: '#/components/schemas/Id' }
      - name: repeatYear
        in: path
        required: true
        description: The `repeatYear` of an occurrence in `listCalendarDays`; never worked out by the client.
        schema: { type: integer, minimum: 1389, maximum: 2200 }
    put:
      tags: [organization]
      operationId: changeCalendarDayYear
      summary: Change one year of a yearly entry (FR-1.11)
      description: |
        Needs `org.manage`.
        Gives this year its own start date and length, and leaves every other year as it is; use it when the official Eid differs from the expected date.
        A second call replaces the first, and dates equal to the expected ones are kept as a change too, so a later edit of the entry does not move them.
        The names and hours are the entry's and cannot differ in one year.
        The year must start after the year before it ends, and end before the year after it starts; for the entry's first year, the year before is the one it would have had. It may start before the entry's own `startDate`.
        422 `overlaps` on `startDate` when it does not, or when a year of seasonal hours shares a day with other seasonal hours that are not the built-in Ramadan.
        404 for a one-time entry, and for a year before the entry's first or one that would start after 2200-12-31.
        Every running clock recomputes, and an alert already sent stays sent.
        Writes `calendar_day.year_changed` to the record of changes.
      requestBody:
        required: true
        content:
          application/json:
            schema: { $ref: '#/components/schemas/CalendarDayYearInput' }
            example: { startDate: '2027-03-10', lengthDays: 4 }
      responses:
        '200':
          description: Changed; this year's period, with `changed` true.
          content:
            application/json:
              schema: { $ref: '#/components/schemas/CalendarDayOccurrence' }
              example: { repeatYear: 1448, startDate: '2027-03-10', endDate: '2027-03-13', lengthDays: 4, changed: true }
        '400': { $ref: '#/components/responses/BadRequest' }
        '401': { $ref: '#/components/responses/Unauthenticated' }
        '403': { $ref: '#/components/responses/Forbidden' }
        '404': { $ref: '#/components/responses/NotFound' }
        '409': { $ref: '#/components/responses/TenantReadOnly' }
        '422': { $ref: '#/components/responses/ValidationFailed' }
        '500': { $ref: '#/components/responses/InternalError' }
    delete:
      tags: [organization]
      operationId: resetCalendarDayYear
      summary: Put one year of a yearly entry back on its rule (FR-1.11)
      description: |
        Needs `org.manage`.
        The year follows the entry's own start date and length again; read the list to see where it falls.
        204 also when the year was not changed; then nothing is written.
        409 `invalid_transition` when the expected period would now share a day with, or change places with, another changed year of this entry, or share a day with other seasonal hours; change that one first.
        404 as for `changeCalendarDayYear`.
        Every running clock recomputes, and an alert already sent stays sent.
        Writes `calendar_day.year_reset` to the record of changes.
      responses:
        '204': { description: Put back. }
        '400': { $ref: '#/components/responses/BadRequest' }
        '401': { $ref: '#/components/responses/Unauthenticated' }
        '403': { $ref: '#/components/responses/Forbidden' }
        '404': { $ref: '#/components/responses/NotFound' }
        '409': { $ref: '#/components/responses/InvalidTransition' }
        '500': { $ref: '#/components/responses/InternalError' }
```

New schema, before `CalendarDayOccurrence`:

```yaml
    CalendarDayYearInput:
      type: object
      required: [startDate, lengthDays]
      properties:
        startDate: { type: string, format: date, description: 'The first day of this year''s period, from 1970-01-01 to 2200-12-31; a date outside is 422 `invalid_value`.' }
        lengthDays: { type: integer, minimum: 1, maximum: 366, description: 'Calendar days, weekends included.' }
```

Other text:
- The `organization` tag's table: "`changeCalendarDayYear`, `resetCalendarDayYear` | IT-Admin, Tenant-Admin", and FR-1.11 beside the FR numbers above it.
- `updateCalendarDay`: "A year that has its own start date and length (`changeCalendarDayYear`) keeps them"; "put that year back or change it first" after the refusal about the years before and after it, and "put that year back first" after the refusal of a move of more than 183 days.
- `CalendarDayInput.startDate`: "A yearly entry never falls before it, except a first year changed with `changeCalendarDayYear`."
- `InvalidTransition`: add "a year of a holiday that cannot go back to its expected date" to the list after `invalid_transition`.
- `AuditEvent`, after `calendar_day.updated`: "`calendar_day.year_changed`, `calendar_day.year_reset`: `builtIn`, `repeatYear`, `fromStartDate`, `toStartDate`, `fromLengthDays`, `toLengthDays`. `targetType` `calendar_day`, `targetId` the day's ID."

### A whole number in a path

Path values arrive as text, and `registerOperation` turns only query values into numbers, so `repeatYear` would be 404 on every call.
Make `queryCoercion` serve `operation.input.params` as well, with the same parsers and the same comment about JSON bodies; rename it to say so.
No other operation has a path parameter that is not text, so nothing else changes.
A value that is not a whole number stays text and is 404 by the shared rule.

### The rules, in `calendar-rules.ts`

- `yearExists(day: Recurrence, repeatYear: number): boolean` exists since T9: the entry is yearly, the year is not before its first, and its expected start is not after 2200-12-31.
  Both commands use it, and so does the split of an edit, so an edit never keeps a year they would answer 404 for.
- `yearCollides(day: CalendarDay, period: CalendarPeriod, others: readonly CalendarDay[]): boolean`: true when the period does not `staysInOrder`, or when the entry is a season other than Ramadan and the period shares a day with a period of another such season.
  The other seasons are asked for the calendar years the period touches.
- `checkChangedYear(day, period, others): FieldError[]`: `invalid_value` on `startDate` outside 1970-01-01 to 2200-12-31, else `overlaps` on `startDate` when `yearCollides`.

The two commands and the edit of an entry (T9) share `staysInOrder`, so none can store what another would refuse.

### Change, `changeCalendarDayYear(deps, actor, { dayId, repeatYear, startDate, lengthDays }): Promise<void>`

One transaction:
1. Read the entry without a lock: 404 when it is not the tenant's or `yearExists` is false.
2. 403 without `canManageOrg`.
3. `findWorkingCalendarForUpdate`, then read all entries again and judge 404 again.
4. `checkChangedYear` against the other entries: 422.
5. `upsertChangedYear`: insert, or replace the start date and length of that year.
6. Record `calendarDayYearChanged`.

The route answers 200 with `getCalendarDayYear(deps, actor, { dayId, repeatYear })` in `settings.ts`, a read like `getCalendarDay`, through `periodInYear` and the same mapping as the list.

### Put back, `resetCalendarDayYear(deps, actor, { dayId, repeatYear }): Promise<void>`

One transaction:
1. Read all entries without a lock: 404 as above, then 409 `invalid_transition` when the year is changed and its expected period collides.
2. 403 without `canManageOrg`.
3. The calendar lock, then read and judge 404 and 409 again.
4. A year that is not changed: nothing is written.
5. `deleteChangedYears(tx, tenantId, dayId, [repeatYear])` (T9), then record `calendarDayYearReset`.

**Why putting back can be refused.**
The dates it frees may be taken by then: another season was added in July after this year's summer was moved to October, or the year before was moved to the days just before this one's expected date.
Letting it through would put two seasons on one day.
**Why 409 and not 422:** the call has no body, so there is no field to point at, and what stops it is the state of the calendar.
There is always a way out: change or put back the other one first.

### Refusals

| Case | Change | Put back |
|---|---|---|
| no session | 401 | 401 |
| read-only tenant | 409 `tenant_suspended` or `tenant_ended` | the same |
| a year that is not a whole number from 1389 to 2200, whoever asks | 404 | 404 |
| another tenant's entry, an unknown one, a one-time one, a year before the first, a start after 2200-12-31 | 404 | 404 |
| GC, handler, section manager, requester, outgoing GC | 403 | 403 |
| a missing key; `endDate`, `hours`, or a name sent | 422 `required`; `unknown_field` | no body |
| a length of 0 or 367 | 422 `too_small`, `too_large` on `lengthDays` | - |
| a start outside 1970 to 2200 | 422 `invalid_value` on `startDate` | - |
| not between its neighbours, or on another season | 422 `overlaps` on `startDate` | 409 `invalid_transition` |

### Events

Both have `targetId` the entry's ID and exactly six keys; no name is in them.

| | from | to |
|---|---|---|
| `calendar_day.year_changed` | the period this year had, changed before or not | the new one |
| `calendar_day.year_reset` | the changed period | the expected one |

A change to the values the year already has writes the event with equal pairs, as `calendar_day.updated` does today.

### Locks

Both commands take the calendar row first, like every other calendar write, and no other lock, so there is no new order.

## Steps

1. The path parameter, test first.
2. The contract, the rules, the events.
3. The two commands with their refusals, then the routes.
4. The races, the walks, the deadline, and the mutations.

## Tests

### `register-operation.test.ts`

A stand-in for `resetCalendarDayYear`: `/calendar/days/<uuid>/years/1448` reaches the handler with the number 1448; `abc`, `14.5`, `1388`, and `2201` are 404 `not_found`, valid to the contract.

### Unit, `calendar-rules.test.ts`

`checkChangedYear` for the Eid from 2027-03-09, 4 days.
The expected periods are 1447 on 2026-03-20 to 23, 1449 on 2028-02-26 to 29, 1454 on 2033-01-03 to 06, and 1455 on 2033-12-23 to 26; the last two from Node's table.

| Year | Start, days | Answer |
|---|---|---|
| 1448 | 2027-03-10, 4 | accepted |
| 1448 | 2027-03-08, 5 | accepted: before the entry's own first date |
| 1448 | 2026-03-24, 1 | accepted: the day after 1447 would have ended |
| 1448 | 2026-03-23, 1 | `overlaps` |
| 1448 | 2028-02-24, 2 | accepted: it ends the day before 1449 |
| 1448 | 2028-02-24, 3 | `overlaps` |
| 1448 | 2028-03-05, 1 | `overlaps`: past 1449, with no shared day |
| 1454 | 2033-12-22, 1 | accepted |
| 1454 | 2033-12-23, 1 | `overlaps` |
| 1455 | 2033-01-07, 1 | accepted |
| 1455 | 2033-01-06, 1 | `overlaps` |
| 1448 | 1969-12-31, 1 and 2201-01-01, 1 | `invalid_value` only |

- With 1449 changed to 2028-02-20, 1448 on 2028-02-20 is refused and on 2028-02-19 accepted.
- Summer from 2027-07-01, 62 days, beside a once season on 2028-10-10 for 5 days: 2028 on 2028-09-15 for 25 days (to 9 October) is accepted, for 30 days (to 14 October) refused.
- Ramadan 1448 moved by a day over a season, and a holiday moved onto a season, are accepted.
- `yearExists` is tested since T9.

### Integration, `change-calendar-day-year.test.ts`

- 1448 to 2027-03-10, 4 days: the row, the list of 2027, the list of 2028 still 2028-02-26 to 2028-02-29, and one event with `builtIn` `eid_al_fitr`, `repeatYear` 1448, from 2027-03-09 and 4, to 2027-03-10 and 4.
- A second change of the same year replaces the first; its event starts from 2027-03-10; there is one row.
- The expected dates sent as a change are `changed: true`, and stay when the entry is then moved.
- 404 for another tenant's entry, an unknown ID, a one-time entry, 1447, and 1628; 403 for the GC and a handler, at once while another writer holds the calendar row; each writes nothing.
- One case per 422 of the table, with nothing written.

### Integration, `reset-calendar-day-year.test.ts`

- Put back: 1448 is 9 to 12 March and not changed, the row is gone, and the event goes from 2027-03-10 and 4 to 2027-03-09 and 4.
- A year that was not changed, and a second reset: no error, no event.
- **Refused by a season:** summer with 2028 on 2028-10-01, 30 days; a once season is added on 2028-07-10, 3 days; putting 2028 back is `invalid_transition`; after that season is removed it works.
- **Refused by a neighbour:** a yearly holiday from 2027-05-10, 1 day, with 2028 on 2028-06-01 and 2027 on 2028-05-20; putting 2028 back is `invalid_transition`; 2027 first and then 2028 works.
- The 404s as above; 403 for the GC, also at once while the calendar row is held; 409 before 403 when both hold.

### Races

Each holds the calendar row, starts both real commands, waits for two lock waiters, and releases.
The second is started only once the first is waiting, so the row goes to them in a known order, and each order is run and judged on its own; the race of two changes of one year has one order.
The entry is a yearly holiday from 2027-05-10, 1 day; alone, each call would succeed.
The first three and the last are in `change-calendar-day-year.test.ts`, the fourth in `reset-calendar-day-year.test.ts`.

| Two at once | Ends with |
|---|---|
| 2027 changed to 2028-05-01, and the entry moved to 2027-04-20 | one success and one 422 `overlaps`, whichever is first; the years are in order |
| 2027 changed to 2028-05-05, and 2028 changed to 2028-05-02 | one success and one 422 `overlaps` |
| 2027 changed, and the entry removed | the removal succeeds; the change succeeds or is 404; no row of either is left |
| 2028, now on 2028-06-01, put back, and 2027 changed to 2028-05-20 | either 409 for the first or 422 for the second, and one success |
| 2027 changed twice, to 2027-05-11 and 2027-05-12 | two successes, one row; the later event starts where the earlier one ended |

### HTTP, `routes.test.ts`

Every reply valid to the contract:
- **Exit criterion 4:** Eid picked, 1448 changed to 2027-03-10: 200 with `{ repeatYear: 1448, startDate: '2027-03-10', endDate: '2027-03-13', lengthDays: 4, changed: true }`; 2028 stays; `DELETE` is 204 and 2027 is 9 March again.
- **Exit criterion 5:** Ramadan and Eid picked; 1452 changed to 2030-12-27, 29 days, leaves 1451 on 2030-01-05; 1455 changed to 2033-12-24, 4 days, leaves 1454 on 2033-01-03; then the same with 1451 on 2030-01-06 and 1454 on 2033-01-04, whose partners stay.
- `repeatYear` taken from the list and sent back works; `1447`, `1388`, `2201`, and `abc` are 404 for the Tenant-Admin and the last three for the GC.
- **A move over New Year:** a yearly holiday from 2028-01-01, 1 day, has 2028 changed to 2028-01-02.
  Editing its start to 2027-12-30 is 422 `overlaps` on `startDate`; `DELETE` of 2028 is 204; the same edit is then 200, and the list of 2028 gives 2028 as 2028-12-30, not changed.
- 422 for each schema row of the table; 409 on a refused `DELETE`; 403 for the GC and a handler and 401 without a session, on both.

### Walks

- `tenant-isolation`: B has a yearly entry with a changed year; A's change and A's reset of it are 404, and B's entry, its change, and its events are as before.
- `tenant-read-only`: both in `REFUSED`, with `repeatYear: () => '1448'` in `PATH_PARAMS`.
- `outgoing-gc-read-only` and `internal-note-guard`: both operations beside the other calendar ones.

### Record of changes

- `settings-events.test.ts`: both builders in the table and the value walk; nine builders in its title.
- `list-audit-events.test.ts`: the holiday of the setup is made yearly, one of its years is changed and put back before the update; both codes with their six keys.

### Deadline, `test/calendar-edits.test.ts`

A normal legal_opinion (5,400 minutes), accepted Sunday 2027-03-07 08:00 in Riyadh, in a tenant that picked only Eid al-Fitr:

| Eid of 1448 | Days counted | Due |
|---|---|---|
| expected, 9 to 12 March | 7, 8; 14 to 18; 21 to 23 | `2027-03-23T14:00:00.000Z` |
| changed to 10 March, 4 days | 7 to 9; 14 to 18; 21, 22 | `2027-03-22T14:00:00.000Z` |
| changed to 8 March, 4 days | 7; 14 to 18; 21 to 24 | `2027-03-24T14:00:00.000Z` |
| put back | as expected | `2027-03-23T14:00:00.000Z` |

## Guards and mutations

| Guard | Where | Test that must fail without it |
|---|---|---|
| calendar row lock | `change-calendar-day-year.ts` | the races with the update and with the second change |
| calendar row lock | `reset-calendar-day-year.ts` | the race of a reset with a change |
| `staysInOrder`, by `checkChangedYear` | `change-calendar-day-year.ts` | the 422 of a neighbour |
| the season check | `change-calendar-day-year.ts` | the 422 of a season |
| `yearCollides` | `reset-calendar-day-year.ts` | both refused resets |
| permission, before the lock | each command | its 403, and its 403 while the row is held |
| `yearExists` | each command | its 404s |
| the tenant in each query | `queries.ts` | `tenant-isolation` |

Write the count of each run here, only from runs that were made.
Each run was over `src/organization`, `src/audit`, `src/platform/contract`, `src/core/calendar`, `test/calendar-edits.test.ts`, the four walks, and `test/lock-order.test.ts`: 1104 tests, one of them a todo, none failing before a mutation.
- Take out the lock in the change (read the row without it).
  Result: 9 failed: the seven races of the change and the two of a reset with a change; all but one by the 5 second time limit, since the command never waits on the row.
- Take out the lock in the reset.
  Result: 2 failed: the two races of a reset with a change, both by the 5 second time limit.
- Take out the call of `checkChangedYear`.
  Result: 13 failed: among them the 422s of a neighbour, a season, and a date outside 1970 to 2200.
- Skip the season part for the change only.
  Result: 2 failed: the 422 of a season, through the command and over HTTP.
- Skip `yearCollides` in the reset.
  Result: 5 failed: both refused resets, 409 before 403, the race with the change first, and the 409 over HTTP.
- Judge the reset's 409 only before the lock: the race of a reset with a change fails.
  Result: 1 failed: the race with the change queued first.
- Take out the permission check of the change, then of the reset.
  Result: the change 1 failed: its 403 while the row is held (the read of the reply still answers 403 over HTTP); the reset 2 failed: its 403 while the row is held and the 403 over HTTP.
- Take out `yearExists` in the change, then in the reset.
  Result: the change 1 failed: its 404s, at 1628; the reset 2 failed: its 404s and 1447 over HTTP.
- Take "from" of the event from the expected period, not from the year as it was: the second change fails.
  Result: 2 failed: the second change, and the race of two changes of one year.
- Convert no path values: every HTTP case fails.
  Result: 17 failed: all 16 cases of `calendar year routes` and the case of `register-operation.test.ts`.

Guards beside this list, over the same set:
- Take the tenant out of `findCalendarDay` and `findCalendarDays`.
  Result: 85 failed, among them `changeCalendarDayYear` and `resetCalendarDayYear` in `tenant-isolation`.
- Count the entry's own kind out of `yearCollides`, so a holiday is judged against seasons.
  Result: 1 failed: "lets Ramadan move over a season, and a holiday onto one".
- Count every other entry in `yearCollides`, holidays and Ramadan included.
  Result: 1 failed: "does not count Ramadan or a holiday against a season".
- Take the permission check out of `getCalendarDayYear`.
  Result: 1 failed: "reads one year back only for a caller who may manage the organization", a test added for it.

After the review of 1d-2, in contract text and tests only; the product code did not change.
- The refusal of a move of more than 183 days is lifted only by putting the year back, so the contract now says so apart from the refusal about the years before and after.
  `routes.test.ts` shows it: the New Year move stays 422 after 2028 is changed again, and is 200 once 2028 is put back.
- `calendar-rules.test.ts` has a season's year that runs past New Year onto another season, and `register-operation.test.ts` now tries `1448.5`, `1e3`, and `+1448`.
- Ask the other seasons in `yearCollides` for the period's first year only (`yearOf(period.startDate)` for its end too).
  Result: 1 failed of 102 in `calendar-rules.test.ts`: "past New Year".
- Cut the fraction off a whole number in a path.
  Result: 1 failed of 20 in `register-operation.test.ts`: the whole number in a path.
- Read the path number with `Number.parseInt`.
  Result: 1 failed of 20 in `register-operation.test.ts`: the same case.

## Edge cases

- **The changed period lands in another Gregorian year:** the list of that year shows it, with the same `repeatYear`.
- **An alert already sent for a deadline that then moves:** it stays sent (FR-1.6).
- **A past year:** allowed, as past dates are everywhere in the calendar.
- **A length up to 366 where the rule stops at 353 or 365:** the neighbours decide, so a year has room only when they leave it.
- **A changed holiday that leaves more than 366 days without work:** allowed for good, as it is with a new entry, since every clock now ends; see [T15](T15-close-as-long-as-you-want.md).
- **The entry removed right after a successful change, before the reply is read:** the reply is 404, as it is for `updateCalendarDay` today.

## Acceptance criteria

- Exit criteria 4, 5, and 10 hold over HTTP.
- No order of the five calendar writes and these two leaves two years of one entry out of order, two seasons on one day, or a change without its entry.
- No client has to work out a Hijri date or an end date.

## Checks

```
pnpm vitest run --project unit src/organization/core src/core/calendar
pnpm infra:up
pnpm vitest run --project integration src/organization src/audit src/platform/contract test/calendar-edits.test.ts test/tenant-isolation.test.ts test/tenant-read-only.test.ts test/outgoing-gc-read-only.test.ts test/internal-note-guard.test.ts test/lock-order.test.ts
systemd-run --user --wait --pipe --quiet --same-dir -E PATH="$PATH" -E HOME="$HOME" pnpm check
```

`docs/test-profile.md`: under "Shared settings", "Put a changed year back with `DELETE /calendar/days/{id}/years/{repeatYear}`."; and an entry in "Changes" with the two operations.

## Commit

`feat(calendar): change one year of an entry (contract 0.30.0)`

Body: the IT-Admin can move one year of a yearly holiday or season, or give it another length, and put it back; the other years stay, and a year can never overlap or pass its neighbours.
Stage the files by name, with this spec, its results, and the tick of T8.

## Out of scope

- The 366-day check on a changed year (T10).
- Skipping a year, and other names or hours in one year; see "Deferred" in the plan.
- The reminder to check the expected dates (FR-1.14).
