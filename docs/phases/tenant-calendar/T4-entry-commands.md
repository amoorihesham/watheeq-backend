# T4 Add, change, list, and remove an entry

Plan: [tenant-calendar.md](../tenant-calendar.md), pull request 1b-2.
Needs: [T3](T3-entry-table.md).
Status: built.

## Goal

The IT-Admin gives a holiday or seasonal hours two names, a start date, a length in days, and "once" or "yearly", and sees each year's dates in the list.
The contract becomes 0.26.0, a breaking change.

## Read first

- The plan: "What the year list returns", "Refusals", "Record of changes", and "Locks".
- `src/organization/commands/add-calendar-day.ts` and `update-calendar-day.ts`: the order of refusals and the lock, both kept.
- `src/legal-team/core/section-rules.ts`: how a name is trimmed and judged.
- `src/core/calendar/calendar-day.ts`: `periodsTouching`, and the comment that a yearly period is shorter than its year.
  This task makes that true.
- `src/platform/contract/field-errors.ts`: which schema rule gives which code.
- `.claude/rules/contracts.md` and ADR 0005 (no names in the record of changes).

## Files

- change `contracts/openapi.yaml`.
- change `src/organization/core/calendar-rules.ts`, `src/organization/core/settings-events.ts`, `src/organization/settings.ts`, `src/organization/queries.ts`.
- change `src/organization/commands/add-calendar-day.ts` and `update-calendar-day.ts`; in `remove-calendar-day.ts` only the comment that says "Ramadan range".
- change `src/core/calendar/calendar-day.ts`: export `repeatsByHijri(day)`, which `yearlyPeriodsNear` uses too.
- change the tests next to those files, `src/organization/routes.test.ts`, `src/audit/list-audit-events.test.ts`, and `test/calendar-edits.test.ts`.

`src/organization/routes.ts` does not change: it takes its body type from `addCalendarDay`.

## Behaviour

### Contract

`info.version` is `0.26.0`.

```yaml
    CalendarDayInput:
      type: object
      required: [kind, nameAr, nameEn, startDate, lengthDays, repeats, hours]
      properties:
        kind:
          type: string
          enum: [holiday, seasonal_hours]
          description: "`holiday` is days off; `seasonal_hours` is a period with its own hours on the same work days."
        nameAr:
          type: string
          minLength: 1
          maxLength: 100
          pattern: (the pattern of `SectionInput.name`)
          description: The Arabic name, stored trimmed; any language is accepted. Never written to the record of changes.
        nameEn: (the same, "The English name")
        startDate:
          type: string
          format: date
          description: The first day, from 1970-01-01 to 2200-12-31. A yearly entry never falls before it.
        lengthDays:
          type: integer
          minimum: 1
          maximum: 366
          description: Calendar days, weekends included. At most 365 for a yearly entry, and 353 for a yearly Ramadan or Eid, so that it ends before its next year.
        repeats:
          type: string
          enum: [once, yearly]
          description: "`yearly` repeats on the same Hijri (Umm al-Qura) day and month for `builtIn` `ramadan`, `eid_al_fitr`, and `eid_al_adha`, and on the same Gregorian day and month for every other entry; a yearly 29 February is 28 February in other years."
        hours:
          oneOf:
            - type: 'null'
            - $ref: '#/components/schemas/HoursRange'
          description: Required for `seasonal_hours`, null for `holiday`.
    CalendarDay:
      allOf:
        - type: object
          required: [id, builtIn]
          properties:
            id: { $ref: '#/components/schemas/Id' }
            builtIn:
              type: [string, 'null']
              enum: [ramadan, eid_al_fitr, eid_al_adha, founding_day, national_day, null]
              description: Set by the server for the known entries, null for the company's own. Read only; sent in a request it is 422 `unknown_field`.
        - $ref: '#/components/schemas/CalendarDayInput'
    ListedCalendarDay:
      allOf:
        - $ref: '#/components/schemas/CalendarDay'
        - type: object
          required: [occurrences]
          properties:
            occurrences:
              type: array
              minItems: 1
              description: The entry's periods that touch the year asked for, in date order, whole and never cut at New Year. One or more; more than one when a Hijri date falls twice in the year or a period crosses New Year.
              items: { $ref: '#/components/schemas/CalendarDayOccurrence' }
    CalendarDayOccurrence:
      type: object
      required: [startDate, endDate, lengthDays]
      properties:
        startDate: { type: string, format: date }
        endDate: { type: string, format: date, description: Inclusive. }
        lengthDays: { type: integer }
```

`(the pattern of ...)` and `(the same, ...)` stand for the real text, written out in full.

`GET /calendar/days`:
- Summary: "Holidays and seasonal hours of a year (FR-1.2, FR-1.3, FR-1.12)".
- `year`: "Gregorian year; without it, the current year in the tenant's time zone.
  Lists every entry with a period that touches the year, once each, ordered by the start of its first period in the year, then ID."
- The operation's description says: "`startDate` and `lengthDays` of an item are the rule, the same in every year; show `occurrences`, and send back the item's own `startDate` when changing it.
  Hijri dates come from the Umm al-Qura calendar; the official date can differ by a day, and after November 2174 they are an estimate."
- `items` are `ListedCalendarDay`.
- The example has Ramadan and Eid al-Fitr of 2027: `startDate` 2027-02-08 with 30 days (occurrence to 2027-03-09), and 2027-03-09 with 4 days (occurrence to 2027-03-12).

`POST /calendar/days`, description:

```
Needs `org.manage`.
Any date is allowed, including a past one (a forgotten holiday can be added late): every clock recomputes, a request that was overdue only because of the missing day stops being overdue, and an alert already sent stays sent.
The record of changes shows who made the change and when, and a change in the past is visible there.
Send every key; `hours` is required for `seasonal_hours` and null for `holiday`.
One rule counts per day: a holiday wins, then Ramadan (`builtIn` `ramadan`), then other seasonal hours, then the normal hours.
Two seasonal entries may not share a day in any year, except with the built-in Ramadan: 422 `overlaps` on `startDate`.
A yearly entry that would reach its own next year is 422 `invalid_value` on `lengthDays`.
Writes `calendar_day.added` to the record of changes, without the names.
```

Its example: `{ kind: holiday, nameAr: ذكرى التأسيس, nameEn: Company anniversary, startDate: '2027-02-20', lengthDays: 1, repeats: yearly, hours: null }`.

`PUT /calendar/days/{id}`, description:

```
Needs `org.manage`.
Replaces the entry in every year, past years included; the same rules as `addCalendarDay`, and an entry does not overlap itself.
A built-in entry keeps its `builtIn` and its `kind`; another kind is 422 `invalid_value` on `kind`.
Writes `calendar_day.updated` to the record of changes, without the names.
```

`DELETE`: "Removes the entry from every year, past years included; every clock recomputes, and an alert already sent stays sent.", then the event line of today.
The summaries of `POST`, `PUT`, and `DELETE` say "a holiday or seasonal hours".
`POST` and `PUT` answer `CalendarDay`, without `occurrences`.

`overlaps` in `FieldErrorCode`: "(on a calendar entry's `startDate`: seasonal hours that share a day, in any year, with other seasonal hours that are not the built-in Ramadan)".

`AuditEvent`:
- `calendar_day.added`: `kind`, `builtIn` (null for the company's own), `repeats`, `startDate`, `lengthDays`, `startTime`, `endTime` (the last two null for a holiday).
- `calendar_day.removed`: the same keys, holding the values removed.
- `calendar_day.updated`: `builtIn`, `fromKind`, `toKind`, `fromRepeats`, `toRepeats`, `fromStartDate`, `toStartDate`, `fromLengthDays`, `toLengthDays`, `fromStartTime`, `toStartTime`, `fromEndTime`, `toEndTime`, and `namesChanged` (true when either name changed; the names are never in the record).
- One more line: "Calendar events written before 0.26.0 keep their keys: `label` and `endDate` (with `from` and `to` in an update) in place of `builtIn`, `repeats`, `lengthDays`, and `namesChanged`, and the kind `ramadan`."

### Rules, in `calendar-rules.ts`

```ts
export type CalendarDayInput = {
  kind: 'holiday' | 'seasonal_hours';
  nameAr: string;
  nameEn: string;
  startDate: string;
  lengthDays: number;
  repeats: 'once' | 'yearly';
  hours: HoursRange | null;
};

/** The entry as it is stored: both names trimmed. */
export function trimNames<T extends CalendarDayInput>(input: T): T;

/** `builtIn` is the stored entry's mark, null when adding; `others` are the tenant's other entries. */
export function checkCalendarDay(
  input: CalendarDayInput,
  builtIn: BuiltInDay | null,
  others: readonly CalendarDay[],
): FieldError[];
```

It expects trimmed names, stays pure, and returns every error in this field order:

| Field | Rule | Code |
|---|---|---|
| `kind` | a built-in entry has another kind than its own (`ramadan` is seasonal hours, the others are holidays) | `invalid_value` |
| `nameAr`, `nameEn` | empty after trimming | `required` |
| `startDate` | before 1970-01-01 or after 2200-12-31 | `invalid_value` |
| `startDate` | seasons share a day | `overlaps` |
| `lengthDays` | yearly and over 365, or over 353 when the mark is one of the three Hijri ones | `invalid_value` |
| `hours` | on a holiday; missing on seasonal hours; or not ending after they start | `invalid_value` |

The other rows of the plan's refusal table come from the schema, before any command runs.

**Seasons share a day** is asked only when the start date and the length are both good, and only for `seasonal_hours` whose mark is not `ramadan`.
It compares with every other entry that is `seasonal_hours` and not `ramadan`:
take the nine Gregorian years from the later of the two start years, and in each year compare every period of one with every period of the other, using `periodsTouching`.
One shared day is enough.

### Commands

- `addCalendarDay(deps, actor, input: CalendarDayInput)`: 403; lock the calendar row; read the tenant's entries with `findCalendarDays`; check; insert with no mark; write the event; return the ID.
- `updateCalendarDay(deps, actor, input: { dayId } & CalendarDayInput)`: 404, 403, lock, read all entries again, 404 when the entry is gone, check against the others with its own stored mark, update, event.
  The entry itself is left out of `others` by ID.
- `removeCalendarDay`: no change in what it does.
- An update that changes nothing still writes its event, as today.

### List

- `CalendarDayView`: `id`, `kind`, `builtIn`, `nameAr`, `nameEn`, `startDate`, `lengthDays`, `repeats`, `hours`.
- `listCalendarDays` reads all entries, keeps those with a period in the year, adds `occurrences`, and sorts by the first occurrence's start, then the ID.
  `lengthDays` of an occurrence comes from `lengthInDays` of its two dates.

### Events

The builders take `CalendarDayValues`, which has the mark and both names; only `calendarDayUpdated` reads the names, and only to compare them.
The test that every event value is a date, a time, a number, a boolean, or a known code loses its two `label` lines and gains the new codes; it must still refuse "Company anniversary" under any key.

## Steps

1. Contract, then the pure rules and events with their tables, test first.
2. Queries, commands, and the list.
3. The integration tests, then the races.
4. The mutations.

## Tests

No test here may rely on the entries a new tenant starts with, since 1c takes them away.
Where a test needs the built-in Ramadan, it uses a new `builtInDay(deps, tenantId, 'ramadan')` in `test/support/calendar-days.ts`, which returns the ID of the tenant's stored entry with that mark, and which 1c turns into a pick.

**Unit, `calendar-rules.test.ts`.**
One case per row of the rule table, and:

| Case | Errors |
|---|---|
| a yearly holiday of 365 days; one of 366 | none; `lengthDays` |
| a yearly Eid al-Fitr of 353 days; one of 354 | none; `lengthDays` |
| a holiday of 366 days, once | none |
| both names only spaces | `nameAr` and `nameEn` `required` |
| bad kind for a built-in, no hours, and a start in 2201 | `kind`, `startDate`, `hours`, in that order |
| start 1969-12-31; 1970-01-01; 2200-12-31 | `startDate`; none; none |

Season pairs; each is asked in both orders with the same answer:

| One | Other | Shares a day |
|---|---|---|
| 2027-07-01, 62 days, yearly | 2027-09-01, 5 days, yearly | no: it ends on 31 August |
| 2027-07-01, 62 days, yearly | 2027-08-31, 5 days, yearly | yes |
| 2027-07-01, 62 days, yearly | 2030-07-10, 3 days, once | yes, in 2030 |
| 2027-07-01, 62 days, yearly | 2026-07-10, 3 days, once | no: before the first year |
| 2028-02-29, 1 day, yearly | 2027-02-28, 1 day, yearly | yes, first in 2029, a common year |
| 2028-02-29, 1 day, yearly | 2027-03-01, 1 day, yearly | no, in any year |
| 2027-11-01, 121 days, yearly | 2028-03-01, 1 day, yearly | yes, first in 2029: the winter ends on 29 February in 2028 and on 1 March in 2029 |
| built-in Ramadan, 2027-02-08, 30 days, yearly | 2027-01-01, 90 days, yearly | allowed |
| a holiday, 2027-07-05, 1 day | 2027-07-01, 62 days, yearly | allowed |

**Commands, integration.**
- Add: the row, and one event with exactly the seven keys, by hand; names with spaces around them are stored trimmed.
- Add a backdated holiday of 2001-03-05: listed in 2001.
- List: exit criteria 1 and 2.
  "Company anniversary", 2027-02-20, 1 day, yearly, is in the lists of 2027, 2028, and 2040 with that year's 20 February, and not in 2026; the same as once is in 2027 only.
- List: 2026-12-30, 4 days, yearly, appears once in 2027, with the occurrences 2026-12-30 to 2027-01-02 and 2027-12-30 to 2028-01-02.
- List: the order is by the first occurrence.
  An entry that starts in 2020 on 1 December comes after one that starts in 2027 on 1 May.
- Update: a name-only edit writes one event with `namesChanged` true, equal pairs, and neither name anywhere in its data as text; an edit of the length alone has `namesChanged` false.
- Update: the item of the 2028 list, without `id`, `builtIn`, and `occurrences`, sent back, leaves the row as it was, and the 2027 list still has it.
- Update: the built-in Ramadan sent as a holiday is `kind` `invalid_value`; given 29 days, it keeps its mark.
- Update: a season does not overlap itself.
- Remove: the event holds the values removed.
- 404 for another tenant's entry and an unknown ID, and 403 for the GC and a handler, as today; the test that a refused GC does not wait behind the lock stays.

**HTTP, `routes.test.ts`**, every reply valid to the contract:
- add, list, change, remove, remove again (404);
- `label`, `endDate`, `builtIn`, and `occurrences` sent, each `unknown_field` on that field;
- each of the seven keys left out: `required`;
- `nameEn` empty, of 101 characters, and holding U+202E: `too_short`, `too_long`, `invalid_format`;
- `lengthDays` 0 and 367: `too_small`, `too_large`;
- `kind` `ramadan` and `repeats` `monthly`: `invalid_value`.

**`list-audit-events.test.ts`:** the new key lists; and an old event, written directly with `label`, `endDate`, and kind `ramadan`, is listed with its keys as they were.

**`test/calendar-edits.test.ts`**, hand-counted, all times in Riyadh:
- **A yearly holiday in its second year.**
  A legal_opinion of 10 working days, accepted Sunday 2026-11-08 08:00, is due Thursday 2026-11-19 17:00 (`2026-11-19T14:00:00.000Z`).
  A holiday of 2025-11-15, 1 day, once, changes nothing.
  At Monday 16 November 17:01 the pass records `sla_at_risk`.
  Made yearly, the entry takes Sunday 2026-11-15 off: due Sunday 22 November 17:00 (`2026-11-22T14:00:00.000Z`); the next pass records nothing, and the alert's row is unchanged.
  Made one-time again: due 19 November again, and still one alert.
- **A season, exit criterion 6.**
  Summer hours of 07:00 to 14:00 from 2027-07-01 for 62 days, once; the same service accepted Wednesday 2027-06-30 14:00.
  Need 5,400 minutes: Wednesday gives 180 (5,220 left); twelve days of 420, from Thursday 1 July to Sunday 18 July, give 5,040 (180 left); Monday 19 July from 07:00 ends at 10:00: `2027-07-19T07:00:00.000Z`.
  Before the season is added it is Wednesday 14 July 14:00: `2027-07-14T11:00:00.000Z`.

**Races**, with the held calendar row and `waitForLockWaiters` as today:
- two seasons added at once, 2031-01-01 for 30 days and 2031-01-20 for 22 days: one row, one event, one 422 `overlaps`;
- a season moved onto the days of one being added: one success and one 422, and the stored seasons share no day.

## Guards and mutations

| Guard | File and caller | Test that must fail without it |
|---|---|---|
| calendar row lock | `add-calendar-day.ts` | two seasons added at once |
| calendar row lock | `update-calendar-day.ts` | a season moved while one is added |
| the check, overlap and length | the `checkCalendarDay` call in `add-calendar-day.ts` | add: overlap refused; yearly 366 days refused |
| the check, overlap and length | the `checkCalendarDay` call in `update-calendar-day.ts` | update: overlap refused; one-time 366 days made yearly refused |

Write the count of each run here, only from runs that were made.
Each run was the unit tests of `src/organization/core` and `src/core` (532) and the integration tests of `src/organization`, `src/audit`, and `test/calendar-edits.test.ts` (433); a level not named had no failure.
- Take out the lock in add.
  Result: 2 of 433 integration tests failed: "two overlapping seasons are added at once" and "a season is moved onto one being added".
- Take out the lock in update.
  Result: 1 of 433 integration tests failed: "a season is moved onto one being added".
- Pass no other entries to the check in add.
  Result: 4 of 433 integration tests failed: the refused add of a season, both races, and the HTTP overlap case.
- Pass no other entries to the check in update.
  Result: 1 of 433 integration tests failed: "refuses a season moved onto another one with 422 overlaps".
- Take the yearly limit out of the rule: the 366 and 354 cases fail, in the unit table and at both commands.
  T3's constraint would then answer 500, never a wrong clock.
  Result: 3 of 532 unit and 2 of 433 integration tests failed: the 366 and 354 rows, "asks about shared days only when the start date and the length are good", the refused add of 366 days, and the refused update of 366 days made yearly.
- Compare only the first year: the pairs marked 2029 fail.
  Result: 2 of 532 unit tests failed: the two pairs first in 2029.
- Treat Ramadan as any other season: the allowed pair fails.
  Result: 1 of 532 unit and 8 of 433 integration tests failed (8 more skipped by the failed setup of `list-audit-events.test.ts`), the allowed pair among them.
- Put `nameEn` into the event's data: the name-only edit and the value walk fail.
  Result: with `nameEn` in the data of all three events, 4 of 532 unit and 5 of 433 integration tests failed: the event tables, the value walk, the add, remove, and update cases, the key list, and the name-only edit.
- Take the `checkCalendarDay` call out of `add-calendar-day.ts`.
  Result: 9 of 433 integration tests failed, the refused overlap and the refused yearly 366 days among them.
- Take the `checkCalendarDay` call out of `update-calendar-day.ts`.
  Result: 5 of 433 integration tests failed, the refused overlap and the refused once entry of 366 days made yearly among them.

## Edge cases

- The company's own entry named "Ramadan" has no mark: it repeats by the Gregorian calendar and counts as another season.
  Only the server's mark makes Ramadan.
- A built-in entry may be renamed, made one-time, or given other dates; it stays built in, and a yearly one keeps repeating by its own calendar from its new date.
- A yearly holiday of 365 days is accepted here and would leave no working day.
  That hole exists today with a long one-time holiday, and T10 closes both before the release.
- A tenant's list for a year with no entry is an empty `items`, never a 404.

## Acceptance criteria

- The IT-Admin and the Tenant-Admin can add, change, list, and remove; the GC and a handler get 403.
- Exit criteria 1, 2, 6, 7, and 8 hold over HTTP.
- No answer or event holds `label`, and no event holds a name.
- The spec for `contracts/openapi.yaml` names no operation that is not built.

## Checks

```
pnpm vitest run --project unit src/organization/core src/core
pnpm vitest run --project integration src/organization src/audit test/calendar-edits.test.ts
```
Then the full check of T5.

## Commit

With T3 and T5, in one commit; see T5.

## Out of scope

- `repeatYear`, `changed`, and changing one year (1d).
- Suggestions (1c) and the 366-day check (1e).
