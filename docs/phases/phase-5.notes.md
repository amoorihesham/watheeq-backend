# Phase 5 notes for the retro

- 2026-11-30 T4: the first `pnpm check` failed 4 tests in 9 files, among them the two-withdraws-at-once race in the withdraw integration tests; the next two full runs passed, and no file names beyond that one were captured.
  A concurrent run is ruled out: the only other agent at the time ran typecheck and lint, not tests.
  Cause unknown, fourth sighting after phase 3's three: check with a loop of full runs on a quiet stack before slice A's PR, and from now on every agent records the failing file names and the load average.
