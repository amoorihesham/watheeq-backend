# T14 The empty start

Plan: [tenant-calendar.md](../tenant-calendar.md), pull request 1c-2.
Needs: [T11](T11-suggestions.md).
Status: built.

## Goal

A new company starts with its time zone, work days, and working hours, and with no holiday and no Ramadan hours.
All five built-in entries are suggestions until someone picks them; until then, Eid counts as working days.

## Read first

- The plan: "Starting state", with its table of what relied on the default entries.
- `src/organization/commands/build-tenant.ts`: the one place that says what a new tenant holds, and its callers `provisionTenant` and `createTenant`.
- `src/scripts/seed-demo.ts`: `seedProfileState`, whose steps run only when their result is missing.
- `docs/test-profile.md`: "Version", "SLA deadlines", "Shared settings", "Seed", "Changes".
- `test/support/demo-server.ts`: how a test runs the seed as a real process.

## Files

Source:
- change `src/organization/core/default-calendar.ts`: the zone, week, and hours only.
- change `src/organization/queries.ts`: `insertCalendar` writes the calendar row only.
- change `src/organization/commands/build-tenant.ts`.
- change `src/scripts/seed-demo.ts`: pick what is missing.

Tests and helpers:
- change `test/support/calendar-days.ts` and the comments in `test/support/tenant.ts`.
- change `src/organization/core/default-calendar.test.ts`, `src/organization/working-calendar.test.ts`, `src/organization/routes.test.ts`, `test/nfr7-real-requests.test.ts`, `test/calendar-edits.test.ts`, and `test/tenant-isolation.test.ts`.
- change in `src/organization/commands/`: `provision-tenant.test.ts`, `create-tenant.test.ts`, `add-calendar-day.test.ts`, `update-calendar-day.test.ts`, `accept-calendar-suggestion.test.ts`.
- add `test/seed-demo.test.ts`.
- change `test/profile/check-profile.ts`.

Docs: change `docs/prd.md` and `docs/test-profile.md`.

## Behaviour

### A new tenant

- `defaultCalendar` becomes the constant `DEFAULT_CALENDAR`, of the type `CalendarSettings`: `Asia/Riyadh`, Sunday to Thursday, 08:00 to 17:00.
  It takes no date, and `DefaultCalendar`, `DefaultDay`, and the first-date code go.
- `insertCalendar(db, tenantId, calendar: CalendarSettings, at)` inserts one `working_calendars` row and no entry.
- `buildTenant` passes the constant; its two callers do not change, so both kinds of new tenant are empty.
- No migration: an existing tenant keeps every entry it has.
- No event: nothing was picked.
- Readiness (FR-1.10) does not look at entries and does not change.

### The demo seed

In `seedProfileState`, as the first step and as the IT-Admin of Acme:
read `listCalendarSuggestions`, and call `acceptCalendarSuggestion` for each item in the order given.
`changed` becomes true when there was at least one.

- On a new database it picks all five, through the same command as the API, with five events by `it@acme.sa`.
- On a second run the list is empty, so nothing is written and the seed prints "nothing changed".
- After a run that failed in the middle, only the missing ones are picked.
- An Acme that 0049 already gave the five is left as it is.
- In a development database, an entry someone removed by hand comes back at the next seed, like the seed's other steps.

### Test helpers

- `removeBuiltIns` goes, with its calls.
- `builtInDay(deps, tenant, builtIn)` now picks the entry through `acceptCalendarSuggestion` as the Tenant-Admin and returns its ID.
  It takes `deps` for the clock, which decides the date.
  It is a pick, so it answers 404 for an entry the tenant already holds.
- `pickBuiltIns(deps, tenant)` picks all five through it, for a test that needs the whole calendar.
- `test/support/tenant.ts`: "default calendar" stays; add that a new tenant has no holidays, and that the seed's Acme also picks the five.

## Every test that leans on the default entries

Found by searching for `defaultCalendar`, `builtInDay`, the five codes, `calendar_days`, and dates outside November 2026.

| Test | Change |
|---|---|
| `default-calendar.test.ts` | keeps the zone, week, and hours; the rest goes, since `built-in-days.test.ts` holds those dates now |
| `working-calendar.test.ts` | the five are picked first, then read back whole: National Day now starts 2027-09-23, so it is last; the 2027 and 2028 lists of Eid al-Fitr after a pick; "only its own tenant" gives the other tenant a pick and expects `days` to be empty |
| `provision-tenant.test.ts` | the entries of Acme are `[]`; so are those of the second tenant, written as `[]` and not compared with the first |
| `create-tenant.test.ts` | `days` is `[]`, by hand; the comparison of names goes, since there are none |
| `add-calendar-day.test.ts`, "share days with the built-in Ramadan" | the pick writes an event too, so expect three `calendar_day.added` events, the first with `builtIn` `ramadan` |
| `update-calendar-day.test.ts`, "refuses the built-in Ramadan as a holiday" | the new call of `builtInDay`; no expected value changes |
| `routes.test.ts` | the new call of `builtInDay`; the T11 cases without the removal; the exit criterion 11 case picks the other four first, so only Eid al-Adha is suggested after the delete; exit criterion 3 below |
| `accept-calendar-suggestion.test.ts` | without `removeBuiltIns`; a tenant that must have all five picks them |
| `tenant-isolation.test.ts` | the list case picks the other four for A first, so its exact lists `['founding_day']` and `[]` stay, and removes A's entries at its end; the pick case needs no removal for A |
| `calendar-edits.test.ts` | without `removeBuiltIns`; the suggested Eid case removes the entry by the ID its pick returns, and calls no `builtInDay` after it |
| `nfr7-real-requests.test.ts` | after `makeTenant(at(c.start))`, pick all five at `c.start`; every expected deadline, and the check that the key's days are in the calendar, stay as they are; the header says "picked" instead of "seeded" |

Must pass unedited, because they no longer lean on them or never did:
`src/organization/commands/delete-tenant-data.test.ts`, `src/requests/core/request-clock.test.ts`, `src/requests/core/escalation-rule.test.ts`, `src/requests/derived-queues.test.ts`, `src/requests/commands/fire-escalations.test.ts`, `src/audit/list-audit-events.test.ts`, `test/calendar-entries-migration.test.ts`, `test/oversight-seed.test.ts`, and the phase demos.
If another test fails, find what it leaned on and give it its own entry; do not add a default back.

## New tests

**Exit criterion 3, `routes.test.ts`, over HTTP.**
- A tenant from `makeTenant`: the lists of 2026, 2027, and 2028 are empty, and the suggestions at the pinned instant are Ramadan 2027-02-08, Founding Day 2027-02-22, Eid al-Fitr 2027-03-09, Eid al-Adha 2027-05-16, and National Day 2027-09-23, in that order.
- After Eid al-Fitr is picked, the list of 2027 has 2027-03-09 to 2027-03-12, and that of 2028 has 2028-02-26 to 2028-02-29.

**The operator's tenant, `create-tenant.test.ts`:** no entry, the same five suggestions, and no `calendar_day.added` event.

**The operator's endpoint, `operator-routes.test.ts`:** after the 201 of `POST /op/tenants`, the tenant has no `calendar_days` row and is offered the five suggestions.
Added after the review of 1c-2.

**A deadline in an empty calendar, `calendar-edits.test.ts`.**
A normal legal_opinion of 5,400 minutes, submitted and accepted Sunday 2027-03-07 08:00 in Riyadh, in a tenant that picked nothing:
- Sun 7 to Thu 11 March (5), Sun 14 to Thu 18 (10): due Thursday 18 March 17:00, `2027-03-18T14:00:00.000Z`.
  Ramadan would shorten Sunday and Monday, and Eid would take Tuesday to Friday, but neither is picked.
- Eid al-Fitr is picked on that Sunday: Sun 7, Mon 8 (2), Sun 14 to Thu 18 (7), Sun 21 to Tue 23 (10): due Tuesday 23 March 17:00, `2027-03-23T14:00:00.000Z`.

**`test/seed-demo.test.ts`.**
Run `src/scripts/seed-demo.ts` twice on the file's own database, as a real process with `WATHEEQ_NOW` at the pinned instant, as `demo-server.ts` does.
- After the first run Acme has the five entries, dates by hand as above, and five `calendar_day.added` events whose actor is `it@acme.sa`.
- Remove Eid al-Adha through the command, and run again: only it is picked, and there is one more `calendar_day.added` event.
- Run once more: the output says "nothing changed", and the entries, with their IDs, and the number of events are the same.

That is three runs of the script; give the test the time limit the phase demos use.

## The test profile

`test/profile/check-profile.ts`:
- `SEEDED_DAYS_2026` becomes an empty list, checked as "lists no day off".
- New `SEEDED_DAYS_2027`, compared whole without the IDs, in this order: Ramadan 2027-02-08 to 2027-03-09, Founding Day 2027-02-22, Eid al-Fitr 2027-03-09 to 2027-03-12, Eid al-Adha 2027-05-16 to 2027-05-19, National Day 2027-09-23; each with its names, length, `yearly`, hours, and one occurrence.
- `GET /calendar/suggestions` as `it@acme.sa` is 200 with an empty list.
- No deadline constant changes.

`docs/test-profile.md`:
- The line that starts "Its holidays and Ramadan hours are yearly entries" becomes:
  "Acme has picked all five known days (`GET /calendar/suggestions` is empty): Ramadan, Founding Day, Eid al-Fitr, Eid al-Adha, and National Day, yearly and with both names.
  The first is Ramadan on 2027-02-08, so `GET /calendar/days?year=2026` is empty and `year=2027` lists all five."
- "No holiday falls before 2026-12-07" and every deadline table stay as they are.
- "Shared settings" gains: "Put a removed built-in day back with `POST /calendar/suggestions/{builtIn}/accept`; `POST /calendar/days` cannot, because only the server sets `builtIn`.
  After the clock was moved past the day, the pick starts a year later, so restart the profile instead."
- "Seed", in the line on traces: "and Acme's record of changes has five `calendar_day.added` events by `it@acme.sa`".
- "Seed" also gains: "A tenant made in any other way starts with no holiday and no Ramadan hours, and with five suggestions."
- "Changes" gets a line with the day of the commit: the list of 2026 is now empty, National Day starts in 2027, the five added events, the two new operations, and that no deadline moved (issue #112).

## `prd.md`

- **FR-1.2:** the three lines on Ramadan hours, on Founding Day and National Day, and on the two Eids become one:
  "- no holidays and no Ramadan hours; the known ones are offered as suggestions (FR-1.13)."
  Its check: "a new tenant shows exactly these values, its list of holidays and seasonal hours is empty, and the IT-Admin can change each value."
- **FR-1.11,** the check only: "a tenant created in 1448 that picked Eid al-Fitr shows the Eid al-Fitr of 1450 on 14 February 2029; moving it by one day leaves the Eid of 1451 on 4 February 2030."
- **FR-1.13,** new, between FR-1.12 and FR-1.14, word for word from the plan.
- **J1 step 3:** "The IT-Admin registers the company's email domains, adjusts the working calendar from its defaults, and picks the holidays the company keeps."

FR-O2.1 in `docs/operator-prd.md` and the operator contract say "the default calendar (FR-1.2)", which stays true, so neither changes.

## Steps

1. Write the exit criterion 3 tests, and see them fail.
2. Change the constant, the query, and `buildTenant`.
3. Move the tests in the table, then the helpers.
4. The seed and its test.
5. The profile's check and page, then `prd.md`.
6. The mutations and the checks.

## Mutations

Write the count of each run here, only from runs that were made.
- Let `buildTenant` pick the five after it writes the calendar: the empty-start cases fail for both kinds of tenant.
  Result: `pnpm vitest run --project integration src test`: 45 failed, 3311 passed, 1 todo, in 11 files, among them the operator's tenant in `create-tenant.test.ts`, the provisioned Acme, exit criterion 3 over HTTP, the empty-calendar deadline, and the seed test.
- Take the pick out of the seed: `seed-demo.test.ts` and `check-profile.ts` fail.
  Result: `seed-demo.test.ts` 1 failed of 1; `check-profile.ts before-restart` stopped after 4 passing checks on `GET /calendar/days?year=2027 lists the five picked days`, got `{"items":[]}`.
- Let the seed pick all five without reading the list first: the second run fails.
  Result: `seed-demo.test.ts` 1 failed of 1: the second run of the script exits with `Refusal: not_found`.
- Skip the picks in `nfr7-real-requests.test.ts`: Q22, Q25, and Q26 fail in both ways, and Q19, Q20, and Q21 pass, because no day off falls in them.
  Result: 6 failed, 7 passed: Q22, Q25, and Q26 by question and by court.
- Let the route of `POST /op/tenants` (`operator-routes.ts`) give the new tenant one entry: the 201 case of `operator-routes.test.ts` fails.
  Result: 1 failed, 20 passed: the 201 case, on the `calendar_days` rows.

## Edge cases

- **A seed on another day** (no `WATHEEQ_NOW`): the five start at their next date from that day; only the pinned profile promises dates.
- **A tenant with no entry at all** can still take requests, pause them, and send alerts; nothing reads the entries as present.
- **An operator's tenant with no domain** gets its suggestions as soon as its Tenant-Admin signs in.

## Acceptance criteria

- Exit criterion 3 holds over HTTP, and exit criterion 9 still holds: 0049 and its test are unchanged.
- `git diff` shows no change in a deadline of `docs/test-profile.md` or in a deadline constant of `check-profile.ts`.
- `grep -rn "defaultCalendar\|removeBuiltIns" src test` finds nothing.
- The commit of this pull request passes `pnpm check` alone, and so does T11's in 1c-1 below it.

## Checks

```
pnpm infra:up
systemd-run --user --wait --pipe --quiet --same-dir -E PATH="$PATH" -E HOME="$HOME" pnpm check
docker compose -f compose.e2e.yaml down
docker compose -f compose.e2e.yaml up --build --wait
node test/profile/check-profile.ts before-restart
docker compose -f compose.e2e.yaml down
```
Look at `GET /calendar/days?year=2028` as `it@acme.sa` too: Ramadan on 28 January, Founding Day on 22 February, Eid al-Fitr on 26 February, Eid al-Adha on 5 May, and National Day on 23 September.

## Commit

`feat(calendar): start a new tenant with no holidays`

Body: every day off is the company's own choice, so a new tenant has none until someone picks a suggestion; the demo company picks all five; existing tenants keep theirs.
Stage the files by name, with this spec, its results, and the tick of T14.

## Out of scope

- The reminder of FR-1.14, and whether it also reminds a tenant that picked nothing.
- The frontend's empty state; the handoff after the review asks for it, and waits for the owner's explicit ask.
- Any change to existing tenants' entries.
