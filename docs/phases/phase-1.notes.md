# Phase 1 - Notes for the retro

## Fixed: the first S3 write after the stack starts timed out

- Seen during T4a: right after `docker compose up -d --wait` (or a restart of `s3`), the first `PutObject` in `src/platform/storage/s3.test.ts` hung past vitest's 5 second timeout; every later write took 2 to 3 ms.
- Measured: the first write took 13.2 seconds, the next three 3, 2, and 2 ms.
- Cause: for about 13 seconds after it starts, the SeaweedFS master answers `/dir/assign` with 503 `master is warming up, topology is still loading`, even though it is already the leader and its volumes are listed.
  Every S3 write first asks the master for a file ID, so the gateway holds the write until the warm-up ends.
  The old healthcheck only checked that the gateway answers and the bucket folder exists, so compose called the store healthy before it could accept a write.
- Fix (`compose.yaml`): the healthcheck also calls `/dir/assign`, so `--wait` returns only once writes can succeed.
  An assign only reserves a file ID and writes no data.
- Verified: after a restart, compose waits about 17 seconds and the first write takes 26 to 28 ms; after `compose down` and `up`, `pnpm check` passes on the first run.
- Lesson: a healthcheck should prove the operation the tests depend on (a write), not just that the process is up.

## Resolved: docs and contract disagreed on two refusal codes

- `codebase.md` section 5 gave `unauthenticated` as the code for a wrong password at login; the contract says `invalid_credentials`.
  The section now follows the contract.
- The contract answers a bad verification token with 400 `token_invalid`, but section 5 had no kind for 400.
  The owner decided the contract is the truth: the kind `bad_request` (400) was added, and the error handler answers Fastify's unreadable-body errors from the same table.

- T5: `pnpm vitest run src/core/...` fails with `ECONNREFUSED` when the local stack is down, because the global setup always builds the template database, even for pure `core` unit tests with no database.
  The engine's tests (T6, T7) should run without Docker; a separate vitest project for `core`, or a lazy template build, would fix it. Needs a decision, so left for the retro.

## Open: `kysely-codegen` column overrides crash under TypeScript 7

- Seen during T8: any `overrides.columns` entry makes `kysely-codegen` 0.20.0 throw `Cannot read properties of undefined (reading 'Latest')` while parsing the type, and it then writes the raw text unchecked.
- Cause: its type-expression parser calls the TypeScript compiler API, which the native TypeScript 7 package does not expose the same way.
- Worked around by not using overrides (the one place that wanted one, `work_days`, is narrowed in code).
  Revisit if a later table needs an override: pin a TypeScript 5 dev copy for codegen, or wait for a codegen release that supports 7.

## Note: T10 outbox choices worth a second look

- An outbox row holds the link path, which can carry a raw single-use token (T11's verify link), until the email is sent or given up on; then the column is cleared.
  A database leak in that window exposes live tokens, valid at most 24 hours.
  The alternative is storing only a token hash and having the sender mint the link, which needs the token to be created at send time.
- A defect while sending one email (not an SMTP refusal) leaves the row pending with no attempt counted, so the sweep logs it at `error` every minute until the code is fixed.
  That is loud on purpose, but a poison row never ends; a counter for defects is the fix if it becomes noise.
- A pass sends at most 100 due emails; a larger backlog drains over the next passes.
- `MAIL_FROM`, `SMTP_HOST`, `SMTP_PORT`, and `APP_BASE_URL` joined the config and `.env.example`; no SMTP login yet, so a production relay that needs credentials adds variables then.

## Deferred: the sweep claims rows only through its advisory lock (owner, 2026-11-08)

- The send-once guarantee rests on one session-level advisory lock held on its own connection, while sends run on other pool connections.
- If that connection drops mid-pass, Postgres releases the lock but the pass keeps sending; a second instance could take the lock and send the same rows again.
- Worst case is a duplicate email, not lost or wrong data, and only with two or more app instances.
- Fix when needed: claim each row before sending (`FOR UPDATE SKIP LOCKED` in a short transaction, or an `UPDATE ... SET next_attempt_at = now + lease ... RETURNING`), so the lock only saves work.
- Trigger: before running more than one app instance.

## Retro: slice A (T2 to T10), 2026-11-08

- Built: skeleton, local stack, contract validation, codebase layout, config and composition root, NFR-7 answer key, clock engine, tenancy schema, seed, outbox and sweep. `pnpm check`: 288 tests pass.
- Review caught one must-fix: the HTTP error handler logged Postgres `detail`, which holds row values such as emails; the sweep already stripped it, the HTTP side did not. Fixed with one shared `err` serializer.
- Also fixed from review: the clock pin is now allowed only for `NODE_ENV` development or test; pool errors are logged instead of crashing; the two-loops test forces overlap; `queueEmail` accepts only a transaction.
- Lesson: a rule every caller must remember is broken by the second caller; put it where all calls pass through (a serializer, a type).
- Next: slice B starts at T11 (sign-up and verification).

## Note: T11 choices worth a second look

- Password hashing uses scrypt at OWASP's N = 2^17, r = 8, p = 1: about 230 ms and 128 MiB per hash.
  Node runs at most four hashes at once on its thread pool, so a burst of sign-ups or logins can hold about 512 MiB.
  Check the production instance's memory against that before launch; the settings live inside each hash, so lowering them later affects only new hashes.
- Sign-up and verification write no audit events; the phase plan names audit only for request submission (T20).
  If the record of changes (J8) must show when an account was created and verified, add `user.signed_up` and `user.email_verified` then.
- Contract: the email-links list now names `/login`, which the "you already have an account" email points at.
  It is documentation only and not breaking, and it goes into the frontend handoff issue opened with slice B's PR.

## Note: T12 contract change and choices

- Contract: 17 operations took validated input but listed no 422, though the server answers every schema violation with 422 `validation_failed` (found by T12's route test).
  The owner chose to list 422 on all 17 and state the rule in the conventions; not breaking, it documents what the server already does.
  It goes into the frontend handoff issue opened with slice B's PR, with the `/login` note from T11.
- The resend limit counts calls per email over a sliding hour, recorded only for registered domains; an unregistered domain is answered 202 and never counted, since sign-up already reveals which domains are registered.
- Two calls at once are serialized by a transaction advisory lock on the email (two-number form, class 7_291_003); without it, six simultaneous calls all got through.
- An old verification email still waiting in the outbox is sent after a resend with its now-dead link; the user then holds two emails and only the newer works.

## Fixed: test runs sometimes timed out dropping their databases (seen during T13, 2026-11-09)

- 1 run in 6 of `pnpm vitest run` failed up to 10 files with `Hook timed out in 10000ms` in the `afterAll` that drops each file's database.
- Cause: `DROP DATABASE` forces a checkpoint and waits for it; the Postgres log showed one checkpoint spending 15.1 s waiting for the disk (`sync`), past the 10 s hook timeout. The time went into the host disk's fsync, not our code.
- Fix (`compose.yaml`): the local Postgres runs with `fsync`, `synchronous_commit`, and `full_page_writes` off, so a checkpoint no longer waits for the disk. Local only: a machine crash can corrupt this database, which `infra:reset`, `db:migrate`, and `seed:demo` rebuild.
- Verified: 0 drop timeouts in 20 runs after the change; a run went from about 7.4 s to about 6.3 s.
- Lesson: a test that waits on the disk is a test of the disk; a throwaway database does not need durability.

## Open: a test worker is sometimes killed with SIGKILL (seen during T13, 2026-11-09)

- 1 run in 20 after the fix above (and once before it) reported `Worker exited unexpectedly with signal SIGKILL during started state while running test file …` (once `isolation-a.test.ts`); every test passed, but the run fails and counts 38 of 39 files.
- Not Vitest stopping its own worker: Vitest removes its exit listener before it stops a worker, so this report means something outside Vitest killed the worker while it ran.
- Memory is ruled out. Every memory cgroup from this session up to `user.slice` reports `oom_kill 0` since boot, the journal has no OOM or systemd-oomd action, and a default run peaks at 1.7 to 2.2 GiB used with at least 5.6 GiB still available (memory pressure 0). With `--maxWorkers=4` the peak is about 0.9 GiB and 20 runs had no kill, but at 1 kill in 20 runs that absence proves little.
- Cause still unknown; capping the workers is not justified by the evidence and costs about 2.3 s per run (6.3 s to 8.6 s).
- Revisit if it becomes more frequent or appears in CI; the next step would be tracing which process sends the signal (for example `bpftrace` on `signal_generate` as root).
- Separately, scrypt memory in production stands on its own (T11 note): up to four 128 MiB hashes at once per instance.

## Note: T13 choices worth a second look

- `last_seen_at` is written on every authenticated request, one small UPDATE each; updating only when it is over a minute old would save writes at the cost of a minute of idle precision. Revisit if load shows it.
- `resumeSession` reads the actor and records the use in one function, an exception to command-query separation, kept because the touch is bookkeeping rather than a change the user asked for.
- The Origin check refuses a state-changing call with no Origin header at all; curl and scripts must send one (the T24 demo does).
- Every route registered outside `registerOperation` is treated as needing a session, since its `public` flag is absent; test stand-in routes mark themselves public.
- The session cookie is `Secure`; browsers accept it on `http://localhost`, but a frontend served from another plain-HTTP host name would never receive it.
- Verified by hand against a running server: login 200 with the cookie, `/me` 200, no Origin 403, logout 204, the old cookie 401, and with `WATHEEQ_NOW` restarts 10:00 and 10:29 alive, 11:00 refused.

## Note: T14 choices

- Contract unchanged: login already lists 429 `TooManyAttempts` with `Retry-After`.
- Each attempt is counted before the password is checked (a row in `login_failures`, under an advisory lock on the email and the IP, class 7_291_004) and taken back if it was not a failure; counting after the check let simultaneous guesses all pass.
- A refused attempt is answered before the password is looked at, so the right password gets 429 too; an unknown email is counted and limited exactly like a real one, and fills its IP's count.
- The window slides, as in T12: the lock ends when the oldest of the counted failures is 15 minutes old, so it can end earlier than 15 minutes after the fifth failure if the failures were spread out.
- A successful login deletes the account's rows; the IP's other rows stay. `email_not_verified` (right password) is not a failure and its row is taken back.
- `invalid_credentials` is thrown in three places in `login.ts`; all three keep the reserved row, so all three count.
- The IP is `request.ip`, the socket address; behind a reverse proxy every client would share the proxy's IP, so `trustProxy` must be set when deployment is decided.
- Rows of other emails and IPs older than 15 minutes are deleted on each attempt, so the table stays small without a job.

## Note: T17 choices worth a second look

- Type check: extension AND leading bytes (PDF, PNG, JPEG, zip for docx/xlsx, OLE2 for doc/xls); the client's MIME type is ignored.
  Limit: a plain zip renamed `.docx` passes, and `.doc` versus `.xls` is decided by the extension, because telling them apart needs the whole file.
- No new dependency beyond the approved `@fastify/multipart`.
  `@aws-sdk/lib-storage` would do the chunked upload, but `src/platform/storage/upload.ts` does it with the S3 commands already installed (about 60 lines): parts of at least 5 MiB, one in flight, so memory stays near 5 to 10 MiB.
- A refusal or dropped client mid-stream aborts the multipart upload, so no object is left; a test checks that nothing unfinished remains.
  A server crash mid-upload cannot abort, and the store keeps the parts until a lifecycle rule or the abort is run: add an abort-incomplete-uploads rule on the bucket in production.
- The cap is counted by our code, not trusted to the plugin; the plugin's own limit is one byte higher and only a backstop, and its error code is mapped to `file_too_large`.
- If the row insert fails after the object is stored, the object is deleted (best effort).
- The 24-hour removal of unlinked uploads is not built here; the table has `uploaded_at` and an index by uploader for it.

## Note: T18 choices worth a second look

- The reference year is the Riyadh year of the injected `now()` (`referenceYear`, with a test at 23:59:59 and 00:00:00 Riyadh), never the database clock.
- `reference` is a generated column built from `reference_year` and `reference_number`, so it cannot disagree with its parts; `lpad` alone cuts 10000 to 1000, which a test caught, so numbers of 5 digits or more are written as they are.
- `allocateReference` reads the counter with `FOR UPDATE` and writes `last_number + 1` as two statements, on purpose: it is what makes the lock the thing under test.
  Removing `.forUpdate()` made the 20-way test fail 3 runs of 3 with a duplicate-key error.
  A single `UPDATE ... SET last_number = last_number + 1 RETURNING` would also be safe (it locks the row itself) and is one round trip shorter; the lock stays explicit while the plan says so.
- A SEQUENCE is not used: it is global rather than per tenant and year, and it does not roll back, so a refused submission would leave a gap.
- Columns kept to what T19 and T20 need: requester, handler, logged_by and channel, state, stage trio, notice minutes, requested and confirmed fields.
  `accepted_at`, `closed_at`, `outcome`, `rejection_reason`, and `sla_minutes` are not here; the phase 2 command that first writes each adds it (T21 returns them as `null` until then).
- `service_type` is the confirmed type (it is part of the stage pointer, ADR 0004), so there is no `confirmed_service_type`; `requested_service_type` keeps the original.
- `attachments.request_id` links to requests by `(tenant_id, request_id)`; the link to a message is added with messages.
- The `login.test.ts` flake seen during T18 was the test helper `ipOf` drawing IPs at random from 250 values: in a database that keeps counts between runs, a draw could land on an IP another test (or the 30-failure spray test) had already filled, giving `too_many_attempts`. Each call now gets a unique IP.
- T19: the handler grant (`handler_id = me`) applies only when the actor holds `request.work`, so removing someone's handler role ends their access at once, even to requests still assigned to them; the GC still sees those requests through `request.read_all`.
  Investigations need no clause of their own in phase 1, because the three grants (requester, handler, `read_all`) are exactly FR-R11's list; the section manager grant (FR-R10a) must exclude them when sections arrive.
- T22: triage is ordered by notice deadline, which is derived, never stored (design.md), so the whole visible triage queue is read, its deadlines computed over the live calendar, and it is paged in the app with a `(deadline, id)` cursor; every other queue is paged in SQL newest first by `(submitted_at, id)`.
  Trigger to revisit: a triage queue in the thousands, where storing the deadline (and rewriting it on every calendar change) would need an ADR.
  For the retro: no index on `(tenant_id, submitted_at, id)` yet, so the newest-first list scans the tenant's requests; fine at MVP size, adding it is a migration.
  A cursor carries its order, and one the API did not write, or from the other order, is 422 `cursor: invalid_value`.

## Note: T25

Pre-account hijacking is closed by removing its cause: a pending account has no password, and verifying the email sets it.
Contract changes, all breaking for the frontend:
- `SignupInput` loses `password`; a body that still sends it is 422 with `password: unknown_field`.
- `POST /auth/verify-email` takes `{ token, password }` (new schema `VerifyEmailInput`, replacing `TokenInput`).
  `password_too_common`, `too_short`, `too_long`, and `required` now come from this call, as 422 `validation_failed` on `password`; a refused password leaves the link unused.
  The `/verify-email` page must ask for the password.
- `POST /auth/login` loses its 403 `email_not_verified`; an unverified account now answers 401 `invalid_credentials`, like a wrong password.
- `POST /auth/signup` still answers 202 in every case.
  On an address still waiting for verification it sends a fresh link (the old one stops working), replaces name and locale, and counts in the `/auth/resend-verification` hourly limit; past the limit no email is sent.
- Migration 0009 adds `CHECK (status <> 'pending_verification' OR password_hash IS NULL)` and clears hashes on accounts pending today.
  It is one-way on purpose: prepared, invited, erased, and seeded users also have no hash, so "null exactly when pending" would be false.
- `email_not_verified` is still listed in `docs/codebase.md` section 7 and `phase-1.md` T13 text; no operation answers it now.

## Note: T26

- Sign-up on an active or deactivated address (`account_exists`) was not limited after T25; it now takes a slot from the same hourly `verification_resends` count, under the same lock, and past it sends nothing while still answering 202.
- An upload filename loses all `\p{Cc}` characters before `basename`; before, a NUL reached Postgres and the reply was 500. An empty result is 422 `file: required`.
  A raw CR or LF in a multipart header splits the header itself, so it never reaches the filename; the test uses a tab and DEL instead.
- A successful login deletes only the email's failures with an ID below its own reserved row (IDs are uuidv7, time-ordered), so attempts reserved after it began keep their count.
  Limit: an attempt reserved before the login and still hashing is cleared with the rest, since no column tells "in flight" from "finished"; closing that needs a state column.
