# T13 Tests write calendar days through one helper

Plan: [tenant-calendar.md](../tenant-calendar.md), pull request 1b-1.
Needs: [T2](T2-periods-and-clock.md).
Status: built.

## Goal

The next pull request changes the shape of a calendar day.
Tests that only need "some day off" stop naming that shape, so the change does not touch them.
Nothing changes for a user or a caller.

## Read first

- `test/support/requests.ts` and `test/support/tenant.ts`: how a shared test helper looks.
- `test/support/answer-key.ts`: `fromAnswerKey` and `fr12`, the hand-written calendars that already exist.
- `.claude/rules/testing.md`: a test that proves "as before" does not run on a shared default that may change.
- The plan, "Requirement changes": the exact words for `prd.md`.

## Files

- add `test/support/calendar-days.ts`: the helper.
- change `test/calendar-edits.test.ts`, `test/tenancy-schema.test.ts`, `test/tenant-isolation.test.ts`, `test/demo/phase-7.test.ts`, `src/requests/derived-queues.test.ts`, and `src/platform/db/db.test.ts`: use it.
- change `src/organization/commands/create-tenant.test.ts`: compare entries through `getWorkingCalendar`.
- change `src/organization/commands/delete-tenant-data.test.ts`: its seed writes a day of its own.
- change `src/requests/core/request-clock.test.ts` and `src/requests/core/escalation-rule.test.ts`: write the calendar by hand.
- change `docs/prd.md`: FR-1.3, FR-1.11, FR-1.12, and FR-1.14.

## Behaviour

```ts
/** A one-time company holiday, as `POST /calendar/days` and the commands take it. */
export function companyHoliday(startDate: string, lengthDays = 1) { ... }

/** Writes an entry straight to the table, with no command and no event, and returns its ID. */
export async function insertDay(
  db: Db,
  tenantId: string,
  day: { startDate: string; lengthDays?: number; hours?: { start: string; end: string } },
): Promise<string>;
```

- Callers give a length, never an end date.
  Inside, today's shape is written: `label` `company_day`, and `end_date` from `lastDayOf`.
- `insertDay` with `hours` writes a Ramadan row (kind and label `ramadan`); without them, a holiday.
- `companyHoliday` has an inferred return type that the add and update commands accept, so its `kind` is `'holiday' as const`.

What each test does now:

| Test | Change |
|---|---|
| `calendar-edits` | its own `holiday` goes; the range of 9 to 12 November 2026 is `companyHoliday('2026-11-09', 4)` |
| `tenancy-schema` | `day` is `companyHoliday('2031-05-04')`, and the update moves it to `companyHoliday('2031-05-05')` instead of changing a label |
| `tenant-isolation` | `DAY` is `companyHoliday('2031-05-04')`; `addDayOf` calls `insertDay`; the list case compares IDs: A's is there, B's is not; the update sends `companyHoliday('2031-05-05')` |
| `phase-7` | both `POST` bodies use `companyHoliday`; the header says only that no holiday falls from 8 to 22 November 2026, not which days a new tenant has |
| `derived-queues` | the one-day row of 2026-11-08 is `insertDay` with hours 11:00 to 15:00; its title says "a day with shorter hours" |
| `db.test` | `insertDay`, and it reads back `start_date` alone, which proves the same thing |
| `create-tenant` | `days` is `(await getWorkingCalendar(t.deps.db, id)).days` for both tenants |
| `delete-tenant-data` | `seed` calls `insertDay` once for its tenant, on 2031-05-04, so "has a row in every table" does not lean on the default calendar, which 1c empties |
| `request-clock`, `escalation-rule` | the plain calendar is `fr12`; the Ramadan one is `fromAnswerKey({ holidays: [], ramadan: [{ from: '2027-02-08', to: '2027-03-08' }] })` |

`prd.md` gets the four requirements word for word from the plan; FR-1.2 and FR-1.13 wait for 1c.

## Steps

1. Add the helper.
2. Move the tests to it one file at a time, each still green.
3. Edit `prd.md`.
4. Run the checks.

## Edge cases

- `tenant-isolation`: the assertion that A's own day is listed stays, so an empty list cannot pass.
- No expected value of any test changes.
  If one must, stop: the test depended on something this task did not mean to touch.

## Acceptance criteria

- `git diff --stat` shows no file under `src/` that is not a `*.test.ts`, and nothing in `contracts/` or `migrations/`.
- `grep -rln "company_day" src test` lists only the helper and tests that 1b-2 rewrites: the add and update command tests, `src/organization/routes.test.ts`, and `src/audit/list-audit-events.test.ts`.
- `grep -rln "defaultCalendar" src test` no longer lists anything under `src/requests/`.
- The number of tests in the run is the same as before.

**Mutations**, because the isolation case changed how it compares.
- Take the tenant filter out of `findCalendarDaysTouching`: the list case of `tenant-isolation` fails.
  Result: with `.where('tenant_id', '=', tenantId)` removed from `findCalendarDaysTouching`, 1 of 65 tests failed, "listCalendarDays never reaches another tenant" (B's day ID was listed), and 64 passed; the filter was then restored.

## Checks

```
pnpm infra:up
systemd-run --user --wait --pipe --quiet --same-dir -E PATH="$PATH" -E HOME="$HOME" pnpm check
```

## Commit

1. `docs(prd): describe named, yearly, and seasonal calendar entries`
2. `test(calendar): write calendar days through one helper`, with this spec and the tick of T13.

## Out of scope

- Tests of the calendar feature itself; 1b-2 rewrites them.
- Any product code.
