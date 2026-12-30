# T5 The default entries, yearly

Plan: [tenant-calendar.md](../tenant-calendar.md), pull request 1b-2.
Needs: [T4](T4-entry-commands.md).
Status: built.

## Goal

A new tenant gets the five built-in entries as yearly ones, so its Eids no longer end after two Hijri years.
This is the state only until 1c, where a new tenant starts empty and picks (T14); until then nobody could pick, so the entries stay.

## Read first

- The plan: "Starting state".
- `src/organization/core/default-calendar.ts`, its test, and `src/organization/commands/build-tenant.ts`.
- `src/core/calendar/hijri-date.ts`: `hijriDateOf` and `gregorianDateOf`.

## Files

- change `src/organization/core/default-calendar.ts`: five yearly entries with names.
- change `src/organization/queries.ts`: `insertCalendar` writes them through T3's one mapping.
- change `src/organization/core/default-calendar.test.ts`, `src/organization/working-calendar.test.ts`, `src/organization/commands/provision-tenant.test.ts`, and `src/organization/commands/create-tenant.test.ts`.

`build-tenant.ts` does not change, and neither do its two callers, `provisionTenant` and `createTenant`.

## Behaviour

- One table in the file, `BUILT_IN_ENTRIES`, holds for each mark: the kind, both names, the length, the hours, and its day: a Hijri month and day, or a Gregorian one.
  Names, lengths, and hours are the ones in T3's migration table.
  1c moves this table to `core/built-in-days.ts`, so nothing else goes into it.
- `defaultCalendar(today)` keeps its signature, and gives each entry `yearly` with no changed years.
- **First date.**
  Take the Hijri year of `today` in Riyadh.
  Ramadan and the Eids start in that year; Founding Day and National Day start at their first date on or after its 1 Muharram.
  These are the first dates a new tenant gets today.
- The order is by start date, then mark.
- `lengthInDays` stays exported, since T4's list uses it.

## Tests

`default-calendar.test.ts`, dates by hand:

| Created | National Day | Ramadan | Founding Day | Eid al-Fitr | Eid al-Adha |
|---|---|---|---|---|---|
| 2026-11-08T07:00Z (1448) | 2026-09-23 | 2027-02-08 | 2027-02-22 | 2027-03-09 | 2027-05-16 |
| 2026-01-01T12:00Z (1447) | 2025-09-23 | 2026-02-18 | 2026-02-22 | 2026-03-20 | 2026-05-27 |
| 2026-06-15T23:30Z, already 1448 in Riyadh | 2026-09-23 | 2027-02-08 | 2027-02-22 | 2027-03-09 | 2027-05-16 |

- The first row is compared whole: kind, mark, names, length (1, 30, 1, 4, 4), `yearly`, hours only on Ramadan.
- The comparison with `calendar2026` of the answer key stays: the periods of 2026, through `periodsTouching`, are the key's Ramadan and holidays.

`provision-tenant.test.ts`: the stored rows of Acme are those five, by hand, in place of the ten of today; the title says "every year".
`working-calendar.test.ts`: what is read back has the five entries with their dates written by hand, not taken from `defaultCalendar`.
One case over HTTP or `listCalendarDays`: a new tenant's list of 2027 has Eid al-Fitr on 2027-03-09, and its list of 2028 on 2028-02-26, both to the fourth day.

`create-tenant.test.ts` also compares `name_ar` and `name_en` of the stored rows of the two tenants, so names are covered on both paths that create one; its assertions of before stay as they are.
Must pass unedited: `test/nfr7-real-requests.test.ts`.

**Mutation.**
- Store the entries as `once`: the case of 2028 fails.
  Result: 2 of 532 unit and 3 of 433 integration tests failed, the case of 2028 among them.

## Edge cases

- Ramadan now has 30 days in a 29-day year, so its last day is the first day of Eid; the holiday wins (Q34).
- A tenant created before this change and upgraded by T3 has the same five first dates as one created in 1448.

## Acceptance criteria

- A new tenant's deadlines are the same as before for every date in the two Hijri years it had until now.
- Its lists show the five entries in every later year.
- `createTenant` and `provisionTenant` give the same entries.

## Checks

```
pnpm infra:up
systemd-run --user --wait --pipe --quiet --same-dir -E PATH="$PATH" -E HOME="$HOME" pnpm check
```

## Commit

One commit for T3, T4, and T5: `feat(calendar)!: name, length, and repeats per entry (contract 0.26.0)`

Body: one row is one entry with an Arabic and an English name, a length, and once or yearly; built-in rows are replaced by five yearly ones; `label` and `endDate` leave the API.
Stage the files by name, with the three specs, their results, and the ticks in the plan.

## Out of scope

- The empty start, suggestions, and the demo seed (1c).
