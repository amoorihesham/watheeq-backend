# Phase 3 notes for the retro

- 2026-11-25 T5: one full-suite run under `systemd-run --user` showed 7 failed test files that the next two runs did not reproduce; cause not found. Watch for it in every later full run and capture the failing file names.
- 2026-11-25 T3 and T5: the owner handed the tests of both tasks to Claude; T12 is rebriefed so Claude writes the arrange part and the owner writes the test names, act, and assert.
- 2026-11-25 T6: three full runs failed on timeouts (5000 ms tests, 10000 ms hooks) in `test/demo/phase-1.test.ts`, `test/demo/phase-2.test.ts`, `test/signup-verification.test.ts`, `src/auth/commands/login.test.ts`, `src/auth/routes.test.ts`, while load average was about 19 and another project's vitest ran; a run at load about 2 passed. Likely CPU contention on password hashing; if it reproduces on a quiet machine, it is a real flake to fix (not by raising timeouts without a cause).
- 2026-11-25 T6: the close-vs-move race passes without the row lock, so only close-vs-close guards it; keep that in mind when reading race tests.

## Slice A retro (2026-11-25, PR #11)

- Built: contract v0.5.2 for the whole phase, migrations 0015 and 0016, stage rules, eight work policies, and move, close, withdraw; handoffs #12 to #15 on the frontend.
- Went well: the hand-written allowed-moves table found that `checkMove` let a closed request move back; every command's race test was mutation-checked by removing the row lock.
- Went wrong: a write policy reused a "may read legal data" helper, letting the outgoing GC and a lawyer-requester post or read internal notes; caught in the branch review, fixed by relationship-based policies.
- Owner tasks: the owner wrote the move command; the T3 and T5 tests went to Claude. T12 keeps the owner on the test names, act, and assert, with Claude writing the arrange part.
- Carry to slice B: T10 uses `canReadInternalNotes`; T12 must cover the requester-who-is-a-lawyer case; watch for the load-related test timeouts.
- 2026-11-25 T10: a full run at load 5.3 failed 5 tests in `src/requests/routes.test.ts` (reject section and the move, close, withdraw, messages describes); the file passed alone and the full rerun passed. Third flake sighting this phase, now at moderate load; to investigate before slice B's review.
- 2026-11-25 T11: before the first deployment, production needs a browser-reachable storage address for presigned download links (the host is part of the signature): either `S3_ENDPOINT` is public, or a separate public endpoint setting is used for signing.
- 2026-11-25 T11: the flake now has evidence: `error: database "watheeq_test_f_<id>" does not exist` (3D000) from `makeTenant` at `test/support/tenant.ts:37`, and a login 500 in tenant-isolation; a per-file test database is missing while a worker still uses it, under load or after a crashed run.
- 2026-11-25 T10: the messages handoff was opened twice (#16 and #17) after a session restart; #16 closed as a duplicate of #17.
- 2026-11-25 flake fixed: every test run's global setup assumed it was the only run on the Postgres server, so a second run dropped the first run's per-file databases (`WITH (FORCE)`) and rebuilt the template under its workers (reproduced: overlap gave 43 failed tests with 3D000 and 57P01; alone, all green). Fix: a session advisory lock held by global setup for the whole run (`holdTestRunLock`), released by Postgres if the run crashes; test `test/support/global-setup.test.ts`. The half-finished version was left by a session that crashed mid-edit.
- 2026-11-25: in one overlap run before the test's cancel was scoped to its own process, 5 files timed out with no database error (both demos, attachments 25 MB, users and notifications routes, verify-email); the T6 load-timeout sighting, still open and separate from the dropped-database flake.
