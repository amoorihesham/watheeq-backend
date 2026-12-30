# T6 Profile and design for the new entry

Plan: [tenant-calendar.md](../tenant-calendar.md), pull request 1b-2.
Needs: [T5](T5-default-entries.md).
Status: built.

## Goal

The test profile's page and its check describe the new entry, and no promised deadline moves.

## Read first

- `docs/test-profile.md`: "SLA deadlines", "Shared settings: restore them", and "Changes".
- `test/profile/check-profile.ts`: `SEEDED_DAYS_2026` and `checkCalendar`.
- `docs/cross-repo.md`: when the frontend is told; nothing is sent by this task.

## Files

- change `test/profile/check-profile.ts`
- change `docs/test-profile.md`
- change `docs/design.md`
- change `docs/operator-prd.md`

## Behaviour

`SEEDED_DAYS_2026` becomes one item, compared without its `id`:

```
kind holiday, builtIn national_day, nameAr اليوم الوطني, nameEn National Day,
startDate 2026-09-23, lengthDays 1, repeats yearly, hours null,
occurrences: one, 2026-09-23 to 2026-09-23, lengthDays 1
```

`docs/test-profile.md`:
- After "The seeded working calendar", add: "Its holidays and Ramadan hours are yearly entries with both names; National Day is the only one in 2026 (`GET /calendar/days?year=2026`), and the next day off is in February 2027."
- "No holiday falls before 2026-12-07, so ..." stays, and so does every deadline.
- Under "restore them", "a holiday or Ramadan range" becomes "a holiday or seasonal hours".
  Add: "A yearly entry counts in every year, so put back all of its fields, not only its date."
- "Changes" gets a line with the day of the commit: the entries of `GET /calendar/days` have names, a length, `repeats`, `builtIn`, and `occurrences`, and no `label` or `endDate`; National Day is yearly; no deadline moved (issue #112).

`docs/operator-prd.md`, decision Q9, which still promises a calendar kept two Hijri years ahead: add a line under it in the form of D4b and D11, "Amended 2026-12-30 at the owner's decision", saying that Ramadan and the Eids are yearly entries that repeat by the Hijri calendar (prd.md FR-1.11).

`docs/design.md`, the data model line: `CalendarDay   (holiday | seasonal hours: names, first date, length, once or yearly)`.

## Acceptance criteria

- The check passes on a clean profile, and fails when the seeded National Day is deleted before it runs.
- The deadline tables of the page have no change in `git diff`.

## Checks

```
docker compose -f compose.e2e.yaml down
docker compose -f compose.e2e.yaml up --build --wait
node test/profile/check-profile.ts before-restart
docker compose -f compose.e2e.yaml down
systemd-run --user --wait --pipe --quiet --same-dir -E PATH="$PATH" -E HOME="$HOME" pnpm check
```
Look at `GET /calendar/days?year=2028` as `it@acme.sa` too: Ramadan on 28 January, Founding Day on 22 February, Eid al-Fitr on 26 February, Eid al-Adha on 5 May, and National Day on 23 September.

## Commit

`docs: describe calendar entries and the yearly profile days`, with this spec and the tick of T6.

## Out of scope

- The seed's pick and Acme's empty list of 2026 (T14).
- `prd.md`: 1b-1 has the changed requirements, and 1c has FR-1.2.
