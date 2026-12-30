# T12 A pause across the start of a season

Plan: [tenant-calendar.md](../tenant-calendar.md), pull request 1e.
Needs: [T14](T14-empty-start.md).
Status: built.

## Goal

The hand-counted key of NFR-7 has a case with a pause that ends inside seasonal hours, and the real commands give the same deadline as the key.
No product code changes.

## Read first

- The plan: "The answer key".
- `src/core/clock-engine/nfr7-cases.ts`: the rules at the top, `summer`, `only`, and Q38 to Q44.
- `test/nfr7-real-requests.test.ts`: `replay`, and the list of IDs it expects.

## Files

- change `src/core/clock-engine/nfr7-cases.ts`: Q43.
- change `test/nfr7-real-requests.test.ts`: add the case's own entries with the real command.

`src/core/clock-engine/deadline.test.ts`, `clock.test.ts`, and `nfr7-cases.test.ts` run over every case and do not change.

## Behaviour

### Q43, between Q42 and Q44

| | |
|---|---|
| covers | a pause across the start of a season |
| start | `2027-06-30T10:00+03:00`, a Wednesday |
| duration | `1 * DAY` |
| calendar | `only(summer)` |
| pause | from `2027-06-30T15:00+03:00` to `2027-07-01T07:30+03:00` |
| expected deadline | `2027-07-01T11:30+03:00` |
| hours of that day | 07:00 to 14:00 |

Counted by hand, as the comment of the case: need 9h; Wed 10:00-15:00 = 5h (4); paused until Thu 07:30; Thu (summer) 07:30-11:30 = 4h.

**The pause ends at 07:30 and not at 09:00, as the plan first said.**
With 09:00 the deadline is 13:00 with the summer hours and without them, so the case would pass if the season were ignored.
With 07:30 the wrong answers differ:

| Mistake | Deadline |
|---|---|
| the season is ignored: Thursday counts from 08:00 | 12:00 |
| the pause is ignored: Wed 10:00-17:00 = 7h, Thu 07:00-09:00 | 09:00 |

### The replay

After `pickBuiltIns`, `replay` adds each entry of `c.calendar.entries` whose `builtIn` is null with `addCalendarDay`, as the tenant's Tenant-Admin and at the case's start, with two fixed names and the entry's own kind, dates, `repeats`, and `hours`.
- A case with a built-in entry in `entries`, or with a changed year, throws there with its ID.
  Why: no such case has a pause today, and it must not pass by being skipped.
- The list of IDs becomes `['Q19', 'Q20', 'Q21', 'Q22', 'Q25', 'Q26', 'Q43']`.
- The check that the tenant's calendar is the key's also looks for each such entry: one stored entry with the same kind, start date, length, `repeats`, and hours.
- The header of the file gets one line about it.

The five picked entries do not touch 30 June or 1 July 2027, so they change nothing in this case.

## Steps

1. Q43 in the key; the engine passes it.
2. The replay fails on the list of IDs, then on the missing season; add the entries.
3. The mutations.

## Tests

- Q43 on the engine, through the existing tests of the key.
- Q43 in the replay, by question and by court.

## Guards and mutations

Write the count of each run here, only from runs that were made.
Each mutation ran `src/core/clock-engine` (242 tests) and `test/nfr7-real-requests.test.ts` (15 tests), with none failing unmutated.
- Do not add the entries in the replay: Q43 fails both ways.
  Result: 2 failed in the replay: Q43 by question and by court. The engine tests, which do not use the replay, passed.
- Give every season the normal hours in `hoursOn`: Q43 fails on the engine and in the replay.
  Result: 34 failed on the engine, the two of Q43 among them, and 6 in the replay: Q22, Q26, and Q43, each both ways.
- Drop the pause of Q43 from the engine's input: Q43 fails.
  Result: with `pausesOf` in `test/support/answer-key.ts` giving Q43 no pause, 2 failed on the engine, both of Q43, due at 09:00 on Thursday. The replay passed, since it reads the pauses from the key.

## Acceptance criteria

- Q43 is due at 11:30 on Thursday 1 July 2027 on the engine and in both replays.
- Every other case keeps its deadline.

## Checks

```
pnpm vitest run --project unit src/core/clock-engine
pnpm infra:up
pnpm vitest run --project integration test/nfr7-real-requests.test.ts
systemd-run --user --wait --pipe --quiet --same-dir -E PATH="$PATH" -E HOME="$HOME" pnpm check
```

## Commit

`test(calendar): replay a pause across a season's start`

Stage the files by name, with this spec, its results, and the tick of T12.

## Out of scope

- Replaying the cases that have no pause: the engine tests cover them.
