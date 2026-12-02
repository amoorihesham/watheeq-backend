# Phase 5 notes for the retro

- 2026-11-30 T4: the first `pnpm check` failed 4 tests in 9 files, among them the two-withdraws-at-once race in the withdraw integration tests; the next two full runs passed, and no file names beyond that one were captured.
  A concurrent run is ruled out: the only other agent at the time ran typecheck and lint, not tests.
  Cause unknown, fourth sighting after phase 3's three: check with a loop of full runs on a quiet stack before slice A's PR, and from now on every agent records the failing file names and the load average.
- 2026-11-30 after T6: `pnpm test:loop 30` (KEEP_GOING) failed 1 run of 30 (run 4, logs in `.flaky-runs/20261130-192257/run-004`, local only).
  Three files failed at once with "Hook timed out in 10000ms" in `useTestDatabase` (`test/support/database.ts:150`, the per-file database clone): `test/tenant-isolation.test.ts`, `test/demo/phase-1.test.ts`, `src/attachments/routes.test.ts`.
  Host memory fell from 4.9 GB to 2.6 GB available during that run with memory pressure rising (avg10 0.84); a review agent was running typecheck at the time, and quiet runs took 27 s against about 50 s for the others.
  Likely the same flake as T4 and phase 3's hook timeouts: the clone queues behind other clones under memory or CPU pressure and passes the 10 s hook limit.
  Too big for the quality-bar boundary (it needs a decision on how clones are made or limited), so it is for the retro and a /bugfix after this phase.
- 2026-11-30 T7: load average 18 to 29 during slice B came from the frontend repo's vitest (another session working on watheeq-front, workers at 100% CPU each), not from this repo.
  That fits the clone timeouts above: the per-file database clone has to survive a busy machine, since two repos' suites will often run at once on one laptop; the /bugfix should reproduce it by running both suites together.
- 2026-11-30 T8: one full run failed `src/auth/commands/login.test.ts` ("limits an email nobody holds exactly like a real one", 5 s timeout) at load 22.9 with the frontend suite running; the rerun passed at load 25.
  That test logs in repeatedly as a missing account, which pays the full-cost dummy hash (about 230 ms each, codebase.md section 8), so it is the CPU-bound sibling of the clone timeouts; include it in the same /bugfix.
- 2026-12-02 bugfix (branch `fix/test-timeouts-under-load`): both causes reproduced and fixed.
  The CPU-bound timeouts came from commands hashing at 2^17 in every run; tests now hash at 2^10 through `PASSWORD_LOG2_N`. Beside the frontend's suite: 5 of 10 runs failed before, 0 of 10 after.
  The clone and drop timeouts came from the test databases' writes waiting on a flooded host disk (`fsync=off` does not help, since the kernel pauses writers before any fsync); tests now run on `db-test` in memory, and Mailpit keeps its mail in memory too.
  Under a synthetic disk flood (`dd` writing 6 GB in a loop), 3 of 6 runs still failed, all on one S3 upload in `test/tenant-isolation.test.ts`, because SeaweedFS writes to disk.
  Left as is: moving S3 into memory needs a second SeaweedFS (about 800 MB) since dev uploads share the server. Revisit if an S3 test times out in a run without a synthetic flood.
