# Phase 3 notes for the retro

- 2026-11-25 T5: one full-suite run under `systemd-run --user` showed 7 failed test files that the next two runs did not reproduce; cause not found. Watch for it in every later full run and capture the failing file names.
- 2026-11-25 T3 and T5: the owner handed the tests of both tasks to Claude; T12 is rebriefed so Claude writes the arrange part and the owner writes the test names, act, and assert.
- 2026-11-25 T6: three full runs failed on timeouts (5000 ms tests, 10000 ms hooks) in `test/demo/phase-1.test.ts`, `test/demo/phase-2.test.ts`, `test/signup-verification.test.ts`, `src/auth/commands/login.test.ts`, `src/auth/routes.test.ts`, while load average was about 19 and another project's vitest ran; a run at load about 2 passed. Likely CPU contention on password hashing; if it reproduces on a quiet machine, it is a real flake to fix (not by raising timeouts without a cause).
- 2026-11-25 T6: the close-vs-move race passes without the row lock, so only close-vs-close guards it; keep that in mind when reading race tests.
