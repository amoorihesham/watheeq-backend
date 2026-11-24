# Phase 2 - Notes for the retro

## T3: flaky full runs (2026-11-23)

Method: `pnpm test:loop` (`test/support/loop-full-runs.sh`) loops full runs and keeps, for each failing run, the vitest output, per-file timings, the compose logs with Postgres lock waits and slow statements, container and host samples, the journals, and the process and database lists.
Two loops: 40 runs, then 200 runs, about 16.5 seconds each.

### Fixed: Postgres restarted in the middle of a run

- Seen once in 240 runs (second loop, run 32): many files failed together at once, then Postgres refused connections while it recovered. This matches the phase 1 report of the demo, `signup-verification`, and `migrate.test` timing out together.
- Postgres log: `untracked child process (PID 22159) exited with exit code 2`, then `terminating any other active server processes`.
- Cause: in the `postgres` image, Postgres itself is PID 1, so it adopts every orphaned process in the container, and it treats an adopted process exiting non-zero as a crashed backend and restarts.
  The likely orphan is the healthcheck's `pg_isready` (exit 2 means "no response"), left behind when Docker kills its shell at the 3 second timeout under load.
- Reproduced on demand: `docker compose exec -T db sh -c '(sleep 1; exit 2) &'` prints the same log line and restarts Postgres.
- Fix (`compose.yaml`): `init: true` on `db`, so Docker's init is PID 1 and adopts orphans; the same command then leaves Postgres untouched.
- Test: `test/local-stack.test.ts` reads the postmaster PID and fails while it is 1 (shown failing without the fix and passing with it).

### Fixed: one crashed run failed every later run

- After run 32, `src/attachments/routes.test.ts` "413 ... leaves no partial upload" failed in every one of the next 167 runs.
- Cause: the test listed unfinished multipart uploads across the whole bucket, which outlives test runs, so the upload cut off by the crash (17:34:13, the second Postgres went down) and one cut off by a SIGKILL (run 110) stayed visible forever.
- Fix: the check lists only its own tenant's prefix, `attachments/<tenantId>/`, which still catches a leak from the test itself.
- Test: the test failed with the two leftovers in the bucket before the fix and passes with them still there after it.

### Found: VS Code's zero realtime timeout makes the kernel kill test workers

- Seen: a test worker, or now and then vitest's main process (exit 137), dies with SIGKILL about once in 15 full runs, on random files, with plenty of memory free.
- Cause: VS Code starts itself with the hard limit "Max realtime timeout" (RLIMIT_RTTIME) at 0, and every program launched from it inherits the 0: Claude Code inside VS Code, its shell, and the tests.
  When a thread has a CPU-time timer running, the kernel's timer check also compares the thread's realtime run time with that limit; for a normal thread both are 0, and "0 is not less than 0" counts as over the limit, so the kernel sends SIGKILL.
- Evidence, from `bpftrace` on `signal_generate` as root (`.flaky-runs/sigkill.bt`, local only):
  - every test worker kill was sent by the kernel (`code=128`) to the worker itself, through `posix_cpu_timers_work`;
  - VS Code itself was killed the same way twice the same evening (its `Compositor` thread at 22:24, its main process at 22:36), which is why VS Code, and the Claude Code session inside it, closed unexpectedly.
- Reproduced on demand: a 15-line Python program that arms a thread CPU timer (`timer_create` on `CLOCK_THREAD_CPUTIME_ID`) and works for a second is killed under VS Code, survives when started by systemd, and is killed again under systemd with only `LimitRTTIME=0` set.
- Proof with the real suite: 100 full runs started as a systemd service (limit unlimited), outside VS Code: 100 passed, 0 failed (2026-11-23, about 17 s each).
  Under VS Code the same loop had 3 to 4 kills per 60 runs.
- Which code inside the vitest workers arms the CPU timer is not known: not our code, not plain Node work, scrypt, or the V8 profiler, and neither Node nor the native add-ons call the timer functions by name. The cause does not depend on it.
- Fix: none possible in the repo, since a program cannot raise its own hard limit back from 0.
  How to work around it is an open decision for the owner (see the T3 report).
- Why the limit is 0 (found after the loop): `rtkit`, the service that hands out realtime scheduling, is not installed, so the desktop's realtime portal reports `RTTimeUSecMax = 0` (`busctl --user get-property org.freedesktop.portal.Desktop /org/freedesktop/portal/desktop org.freedesktop.portal.Realtime RTTimeUSecMax` prints `x 0`).
  Chromium-based apps clamp their own limit to that value when they set up realtime threads: the Chromium browser's main process and VS Code's main process both show 0, while processes they forked earlier, Ghostty, and Hyprland show unlimited.
  PipeWire's client module does this clamp (libpipewire is loaded in Chromium's main process); for VS Code the exact code path is not verified, but the value comes from the same portal.
  Other projects report the same kills with the same fix, and Omarchy has a pull request documenting it (omacom/omarchy#16624).
- Root fix, a system change for the owner to decide: install and enable `rtkit`, so the portal reports 200000 µs and apps get a limit of 200000 instead of 0, which the kernel check passes.
- VS Code closed three times during the loop, each through the same kernel path: a drawing thread at 22:24:21, the main process at 22:36:25, and the restarted main process again at 22:37:23.
- Phase 1's "1 kill in 20 runs" and the "previous session ended" notices during T3 have the same cause.

### For the deployment checklist

- A process killed mid-upload leaves an unfinished multipart upload that nobody can see and that still costs storage.
  Production storage needs a lifecycle rule that aborts incomplete multipart uploads after a day or so.

## T12: notifications (2026-11-24)

### Login lockout tests time out when the machine is busy

- Seen: in two full runs, `src/auth/commands/login.test.ts` (lockout) and once `test/signup-verification.test.ts` hit vitest's 5 s test timeout, while another project's vitest run was alive on the same machine; the same files pass alone, and 998 of 1000 tests passed in the second run.
- Likely cause, not proven: each lockout test hashes a password several times with scrypt, which is CPU-bound, so under contention one test can take longer than 5 s, and a timed-out test then leaks its attempts into the next one (a wrong `userId` in the following test).
- Decision needed: a longer timeout for the password tests only, cheaper scrypt parameters in tests, or nothing (the CI runner has the machine to itself).
  Raising the timeout globally would hide real hangs, so it is not taken silently.

### The keyset cursor codec now exists three times

- `requests/list-requests.ts`, `users/list-users.ts`, and `notifications/list-notifications.ts` each encode and decode their own tagged base64url cursor with the same `invalid_value` refusal.
- Out of T12's scope to merge; a candidate for `platform/http` once a fourth list arrives.

### For the phase that builds deactivate and role removal

- Accept checks that the handler is assignable with a plain read (`findAssignableUser`), with no lock on the user or their grants.
- Today nothing can change a user's eligibility through the API, so nothing can race with it.
- Once `deactivateUser` or `removeRole` exists, one that commits between accept's check and its commit leaves an open request with a handler who cannot work it, and their "move open work to the GC" step misses it, since it was still in triage when they looked.
- Fix to build with those endpoints: `findAssignableUser` reads the user row `FOR SHARE`, and every change to a user's ability to work (deactivate, role removal, erasure) locks that same user row `FOR UPDATE` first, so each waits for the other and sees its result.

### Slice C review: left for the retro

- Timing on reset requests: an active or pending account costs an upsert and an outbox insert that an unknown email does not, so the 202 is slightly slower for a registered address (FR-8.2).
  Accepted risk for now: a few milliseconds under network noise, and the hourly limit per email caps the samples.
  Decision needed at the retro: record it as accepted in the PRD, or make every path do the same work.
- Migration 0014 drops `verification_resends.tenant_id` in the same release as the code that stops using it, which codebase.md section 7 splits into expand, then contract.
  Harmless today, since nothing is deployed before phase 9 (roadmap).
  From the first deployment on, a removal waits one release.

### One full run where 23 files timed out at once (2026-11-24, slice C review)

- One `pnpm check` under `systemd-run` failed 23 of 72 files, every failure a 5 s test or hook timeout, in unrelated features (attachments, sweep, users, demos); the three full runs right after it all passed (1050 tests).
- The one-minute load average was 11.6 on 12 cores just after; the failed run's log was not kept, so the cause is not known.
- Looks like a machine-wide stall rather than a code fault, since every file has its own database and nothing in the change crosses files; if it happens again, keep the log (`test/support/loop-full-runs.sh` does) and check Postgres and container stats at that moment.
