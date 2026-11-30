# Phase 5 notes for the retro

- 2026-11-30 T4: the first `pnpm check` failed 4 tests in 9 files, among them the two-withdraws-at-once race in the withdraw integration tests; the next two full runs passed, and no file names beyond that one were captured.
  A concurrent run is ruled out: the only other agent at the time ran typecheck and lint, not tests.
  Cause unknown, fourth sighting after phase 3's three: check with a loop of full runs on a quiet stack before slice A's PR, and from now on every agent records the failing file names and the load average.
- 2026-11-30 after T6: `pnpm test:loop 30` (KEEP_GOING) failed 1 run of 30 (run 4, logs in `.flaky-runs/20261130-192257/run-004`, local only).
  Three files failed at once with "Hook timed out in 10000ms" in `useTestDatabase` (`test/support/database.ts:150`, the per-file database clone): `test/tenant-isolation.test.ts`, `test/demo/phase-1.test.ts`, `src/attachments/routes.test.ts`.
  Host memory fell from 4.9 GB to 2.6 GB available during that run with memory pressure rising (avg10 0.84); a review agent was running typecheck at the time, and quiet runs took 27 s against about 50 s for the others.
  Likely the same flake as T4 and phase 3's hook timeouts: the clone queues behind other clones under memory or CPU pressure and passes the 10 s hook limit.
  Too big for the quality-bar boundary (it needs a decision on how clones are made or limited), so it is for the retro and a /bugfix after this phase.
