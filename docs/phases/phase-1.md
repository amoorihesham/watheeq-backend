# Phase 1 - Submit to triage (backend)

Inputs: [roadmap.md](../roadmap.md) phase 1, [design.md](../design.md), [codebase.md](../codebase.md), [decisions/](../decisions/), contract [openapi.yaml](../../contracts/openapi.yaml) v0.1 at `ef7106d`.
Status: planned and confirmed by the owner 2026-11-04; tasks re-planned 2026-11-05 to follow [codebase.md](../codebase.md).

## Goal

A requester signs up and submits, and the GC sees the request in the triage queue with a live notice deadline.
The repo holds only docs today, so this phase also builds the project skeleton every later phase stands on.

## Exit criteria for this side

- Demo, run by a script against a running server with the clock pinned: a new requester on `acme.sa` signs up, verifies through the link read from Mailpit, uploads a PDF, and submits an urgent contract_review at 10:00 Riyadh on Sunday 2026-11-08.
  The GC's `GET /requests?queue=triage` shows it with `priority: urgent` and `clock.deadlineAt` of 12:00 Riyadh (09:00Z) the same day.
- Demo: `POST /auth/signup` with a `gmail.com` address returns 422 with the field code `domain_not_registered`, which the frontend turns into the contact legal or IT message.
- Rule: every case in the NFR-7 table passes to the minute.
- Rule: every phase 1 endpoint refuses another tenant's IDs and sessions, proven by the NFR-3 test.
- Rule: every phase 1 response in the test suite validates against the contract.

## Issues from the other side

No issues are open on this repo (`last_issue_seen: frontend=0`, none newer).
Our handoff of contract v0.1 is frontend issue #1, still open on their side.

## Decisions taken in this plan (confirmed 2026-11-04)

- `allowedActions` lists only actions whose endpoint is live, so it is `[]` for everyone in phase 1; a test asserts every listed action has a route.
  Why: a button the server then refuses is the drift ADR 0008 exists to prevent.
- You write the NFR-7 expected deadlines by hand (T5) and I write the engine (T6, T7).
  Why: if the same person writes the table and the code, the same misunderstanding lands in both and every test passes.
- Phase 1 queues: `mine`, `triage`, `open`, `closed`, `rejected`, `assigned_to_me` are plain state filters and are built now; `at_risk`, `overdue`, `paused_*` are correct only by being empty until phases 4 and 6.
- `onBehalfOf` or `acceptNow` set to a value is refused with 403 until phase 5.
- NFR-7 rule: one working day is 540 working minutes, the normal 08:00 to 17:00 day, so an SLA in days becomes days times 540 minutes counted against whatever hours apply (FR-1.7).
- NFR-7 rule: a clock started outside working hours starts counting at the next working minute.
- NFR-7 rule: a deadline that uses the last working minute of a day is that day's end of working hours (17:00, or 16:00 in Ramadan), never 08:00 the next working day.
  Why: the shown deadline, the `overdue` status, and the breach alert all come from the same instant, so no screen contradicts another.
- Defaults, written into the contract in T1: verification links valid 24 hours; resend limited to 3 per email per hour; login per-IP limit 30 failures per 15 minutes.
- Seeded demo users get one fixed development password, and `pnpm seed:demo` refuses to run unless `NODE_ENV` is development or test (decided 2026-11-09, T13).
  Why: the risk is demo accounts existing in production at all, not people knowing their password; only the guard closes that.
- Pushed back from this phase: the sweep's cleanup of expired sessions and unlinked uploads (phase 3, since expiry is already derived on every use), and sign-up completing a prepared account (phase 5, prepared accounts do not exist yet).

## Dependencies (approved 2026-11-04)

Approved in ADR 0010: `fastify`, `kysely`, `pg`, `nodemailer`, `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`, `vitest`, `@biomejs/biome`, `typescript`.
New, approved by the owner:
- `yaml`: parses the contract at startup; the alternative is converting it to JSON in a build step; removal cost is one import.
- `@fastify/cookie`: reads and sets the session cookie; the alternative is parsing the header by hand; removal cost is small.
- `@fastify/multipart`: streams uploads with a size cap; the alternative is a hand-written multipart parser, which is a known source of bugs; removal cost is one route.
- `@fastify/cors`: the frontend runs on another port, so the browser needs CORS with credentials; the alternative is a dev proxy on the frontend side; removal cost is one plugin line.
- `ajv` (dev only): validates responses against the contract in tests; Fastify already uses it inside, but importing a transitive dependency is fragile; removal cost is one test helper.
- A bundled common-password list file (no package), picked in T11 with its licence noted.
- `kysely-codegen` (dev only, approved 2026-11-05): writes the table types from the migrated database; the alternative is hand-written types that drift from the SQL; removal cost is none, the last generated file is kept and maintained by hand.

## Tasks

- [x] T1 Contract v0.2 and handoff - done when: line 17 says every key is present and an absent value is `null`, never omitted; `domain_not_registered` and `attachment_not_usable` are listed codes; the frontend routes that emails link to (`/verify-email?token=`) are documented; the reference format `YYYY-NNNN` per tenant is stated; verification link lifetime and resend limit are stated; `contract_sha` is updated; a `handoff` issue is open on the frontend repo / test: `pnpm --package=@redocly/cli dlx redocly lint contracts/openapi.yaml` reports no errors / learn: no / owner: claude / needs: none
- [x] T2 Project skeleton - done when: TypeScript, Biome, vitest, and a Fastify app exist; unknown routes and thrown errors return RFC 9457 problems with `code`; time comes from one injectable `now()` that a dev-only env var can pin / test: `pnpm check` passes and a test gets a 404 `not_found` problem from an unknown route / learn: no / owner: claude / needs: none
- [x] T3 Local stack and test database - done when: Docker Compose runs Postgres 18, Mailpit, and the S3-compatible server you pick here; a plain-SQL migration runner applies `migrations/*.sql` in order once; each test file gets its own database cloned from a migrated template / test: two test files write the same row without colliding / learn: yes / owner: claude / needs: T2
- [x] T4 Contract as validator - done when: the app loads `openapi.yaml`, each route takes its input schema by `operationId`, Ajv errors become `validation_failed` with `errors[{field, code}]` using only codes listed in the contract, and a test helper validates any response against its operation / test: a bad `SignupInput` returns the expected field codes; the helper fails on a missing key and on an extra key / learn: yes / owner: claude / needs: T2
- [x] T4a Restructure to the codebase layout - done when: the existing code sits where [codebase.md](../codebase.md) section 10 puts it (time, http, contract, db, and storage under `src/platform/`, the migrate CLI under `src/scripts/`, test helpers under `test/support/`, each test beside its file); `HttpProblem` is replaced by `Refusal` in `src/core/refusal.ts`, mapped by kind to status in `src/platform/http/error-handler.ts` per section 5; `app.ts` only assembles; Biome enforces the import rules of ADR 0011, or an import-scanning test does where Biome cannot / test: `pnpm check` passes with every existing test kept; one test per refusal kind checks its status and code; an import of `kysely` into `src/core/` fails the check / learn: yes / owner: claude / needs: T4
- [x] T4b Config and composition root - done when: `src/platform/config/config.ts` reads every variable in `.env.example` once, checks presence, type, and format, and refuses to start listing every problem together; `WATHEEQ_NOW` parsing and its production guard move here; `server.ts` builds `deps` from what exists so far (`config`, `now`, `storage`) and passes it to the app, and later tasks add `db` and `mail`; `SIGTERM` stops listening before exit; Biome `noProcessEnv` fails anywhere but config / test: two missing and one malformed variable are reported in one error; a pinned clock with `NODE_ENV=production` refuses to start / learn: yes / owner: me / needs: T4a
- [x] T5 NFR-7 expected deadlines - done when: a data file holds at least 20 cases (start, duration, calendar, pauses, expected deadline to the minute) covering weekends, Thursday late afternoon, start outside hours, Founding Day, Eid, entering and leaving Ramadan, a holiday added mid-request, and pauses across a weekend; the rules you chose are written above the cases (day length, start outside hours, deadline at 17:00 versus 08:00 next day) / test: I review every case by hand and we settle each disagreement before T6 / learn: yes / owner: me / needs: none, runs in parallel with T4a and T4b
- [x] T6 Clock engine: deadlines - done when: a pure function in `src/core/clock-engine/` takes start, duration in working minutes, and a calendar, and returns the deadline; working days convert to minutes at the normal day length, so Ramadan hours never shorten real working time (FR-1.7) / test: every T5 case without pauses passes, as a unit test with no database / learn: yes / owner: claude / needs: T5
- [x] T7 Clock engine: pauses and status - done when: pauses extend the deadline by paused working time, and the engine returns `remainingWorkingMinutes`, `elapsedFraction`, and `status` for any `now` / test: every T5 case passes, plus elapsed at the deadline equals the duration for every case / learn: yes / owner: claude / needs: T6
- [x] T8 Tenancy schema and typed access - done when: tenants, email domains, users, role grants, working calendar and days, SLA policies, and audit events exist with composite `(tenant_id, id)` foreign keys, unique system-wide email and domain, a partial unique index for one active GC, and a trigger that refuses update and delete on audit events; `src/platform/db/db.ts` builds Kysely from config and `db` joins `deps`; `pnpm db:types` writes `src/platform/db/schema.ts` with `kysely-codegen`, committed and never edited by hand / test: a cross-tenant link, a second active GC, and an audit update are each refused by the database; `pnpm db:types` on a fresh migrate leaves no diff / learn: yes / owner: claude / needs: T3, T4b
- [x] T9 Operator seed - done when: `pnpm seed:demo` (`src/scripts/seed-demo.ts`, building its own `deps`) creates tenant Acme with `acme.sa`, a Tenant-Admin, a GC, and two handlers, the FR-1.2 calendar with Ramadan and both Eids computed from `Intl` Umm al-Qura for this and next Hijri year, and the FR-1.4 SLA table; `makeTenant()` in `test/support/` builds a second tenant the same way / test: seeded values equal FR-1.2 and FR-1.4 exactly; running the seed twice changes nothing / learn: yes / owner: claude / needs: T8
- [x] T10 Outbox and sweep loop - done when: `notifications/` owns the outbox, and its rows are written in the caller's transaction; `src/sweep/sweep.ts` runs every 60 seconds under a Postgres advisory lock, catches each item's failure on its own, and sends through `src/platform/mail/` with growing retry delays, marking an email failed after 8 attempts; `server.ts` starts the sweep after listen and stops it on `SIGTERM`; templates exist in Arabic and English and hold only the event and a link (NFR-2) / test: two loops running at once send each email once; a failing SMTP retries on schedule; one failing email does not stop the others / learn: yes / owner: claude / needs: T8
- [x] T11 Sign-up and verification - done when: `src/auth/commands/signup.ts` refuses unregistered domains and common passwords, creates a pending requester with a hashed single-use token, writes a "you already have an account" outbox email for an existing address instead, and the route always returns 202; `commands/verify-email.ts` activates the account once / test: one integration test per outcome on each command; end to end through the Mailpit API, the link works once and fails the second time; `gmail.com` gets `domain_not_registered` / learn: no / owner: claude / needs: T4b, T9, T10
- [x] T12 Resend verification - done when: `src/auth/commands/resend-verification.ts` sends a new token only to an unverified account and invalidates the old one, the route returns 202 for any email, and past the limit it throws `Refusal('rate_limited')`, answered 429 with `Retry-After` / test: the old link fails and the new one works; the fourth resend within an hour is 429 / learn: no / owner: claude / needs: T11
- [x] T12a Permission map and the Me read - done when: the ADR 0008 role-to-permission map is `src/core/permissions.ts`, a user's permissions being the union over their active role grants in catalogue order; `getMe` in `src/auth/me.ts`, the one read behind every `Me` reply (login and `GET /me`), returns user, tenant, active roles, permissions, and `sectionId: null`, scoped to the tenant / test: a table test checks every role's permissions against ADR 0008; the role and permission lists equal the contract's enums; `getMe` for a requester and the GC validates against the `Me` schema, an ended outgoing-GC grant is left out, and another tenant's user ID finds nothing / learn: no / owner: claude / needs: T8
- [x] T13 Sessions, login, logout - done when: `src/auth/commands/login.ts` checks the scrypt hash, stores only a hash of a random session ID, and the route sets the `watheeq_session` cookie; `src/auth/session-hook.ts`, registered by `app.ts`, turns the cookie into the `actor` and ends the session at 30 minutes idle or 12 hours total; state-changing calls with a foreign `Origin` get 403 `origin_not_allowed`; logout deletes the row; login answers with `getMe`, and `GET /me` is the first route behind the hook / test: with the clock pinned, minute 31 idle is 401; an unverified account gets 403 `email_not_verified`; logout then `GET /me` is 401 / learn: yes / owner: me / needs: T11, T12a
- [x] T14 Login lockout - done when: 5 failures for one account in 15 minutes lock its login for 15 minutes, and a per-IP limit applies too, both counted in Postgres and thrown as `Refusal('rate_limited')` with the wait / test: the sixth attempt is 429 with `Retry-After` even with the right password, and it works again once the pinned clock passes 15 minutes / learn: no / owner: claude / needs: T13
- [x] T15 Update /me - done when: `PATCH /me` changes name and locale and answers with `getMe` / test: responses of `GET` and `PATCH /me` for a requester and the GC validate against the contract; a requester's `PATCH` changes only their own row / learn: no / owner: claude / needs: T13
- [x] T16 Service types - done when: version 1 of all five definitions lives in `src/requests/core/service-types.ts` with the FR-4.12 stages, Appeal optional, and attachment required for contract_review; `GET /service-types` in `requests/routes.ts` hides investigation from callers without `request.triage` / test: a unit test checks each definition's stages in order; a requester gets four types, the GC five / learn: no / owner: claude / needs: T15
- [x] T17 Attachments upload - done when: `src/attachments/` streams `POST /attachments` to S3 storage under a random key, refuses over 25 MB with `Refusal('too_large', 'file_too_large')` and other types with `file_type_not_allowed`, and records the uploader and tenant / test: a PDF returns 201 and the object exists in storage; a 26 MB file is 413; an `.exe` is 422 / learn: yes / owner: claude / needs: T3, T13
- [x] T18 Requests schema and reference numbers - done when: requests store requested and confirmed fields, `(service_type, definition_version, stage_key)`, state, and the notice-minutes snapshot; attachments link to requests; references come from a per-tenant yearly counter row, locked with `FOR UPDATE` and updated in the same transaction; `pnpm db:types` is rerun / test: 20 concurrent inserts get 20 distinct consecutive references / learn: yes / owner: claude / needs: T8
- [x] T19 Visibility builder - done when: `src/requests/visibility.ts` returns the base query of requests a user may see: tenant filter first, then own requests for requesters, all for `request.read_all`, assigned ones for handlers, none for IT-Admin and Tenant-Admin, and investigations only for the requester, assigned handler, and GC; `findVisibleRequestForUpdate` waits for phase 2's first command that changes a request / test: a table test over every role and both tenants / learn: yes / owner: me / needs: T18
- [x] T20 Submit a request - done when: `src/requests/commands/create-request.ts`, in one transaction, validates urgent reason and contract_review attachment, links only the caller's own unlinked attachments, snapshots notice minutes for the requested priority, writes a `request.submitted` audit event, and returns the new ID; the route then returns `getRequestDetail` / test: one integration test per FR-2.6 and FR-2.7 refusal, each leaving no rows; another user's attachment is refused; the route response validates with `clock: null` / learn: no / owner: claude / needs: T16, T17, T19
- [x] T21 Read a request - done when: `getRequestDetail` in `src/requests/request-detail.ts`, the one read behind every `RequestDetail` reply, reads through the visibility builder, computes `clock` from the live calendar for legal roles and `null` for requesters, builds `allowedActions` from the action-to-policy map (empty in phase 1), and answers 404 for anything invisible / test: the GC sees a 12:00 notice deadline for the demo request; another requester, a handler, an IT-Admin, and a Tenant-Admin each get 404 / learn: no / owner: claude / needs: T7, T20
- [x] T22 List requests - done when: `src/requests/list-requests.ts` filters by queue, service type, and handler through the visibility builder, orders triage by notice deadline, and pages with a keyset cursor / test: 30 requests page into 25 and 5 with no duplicates; a requester asking for `triage` gets 403 / learn: yes / owner: claude / needs: T21
- [x] T23 Coverage tests - done when: `test/tenant-isolation.test.ts` reads every operation from the contract and fails on any built operation without a cross-tenant case; `test/contract-coverage.test.ts` fails if an `operationId` has no route, except a not-built list that shrinks each phase, or if a route test never validated its response; a test fails if the action map names an action without a live route / test: all pass, and each fails when one route skips the builder, one case is removed, or one response test is removed / learn: no / owner: claude / needs: T22
- [x] T24 Phase demo - done when: `test/demo/phase-1.test.ts` runs both exit demos end to end against a listening server with the clock pinned to Sunday 2026-11-08 10:00 Riyadh, reading the verification email from Mailpit, as part of `pnpm check` / test: the demo passes, and you run it once yourself / learn: no / owner: claude / needs: T23
- [x] T25 Password set only after the email is proven (review must-fix, decided 2026-11-22) - done when: contract `SignupInput` has no `password`; `POST /auth/verify-email` takes `{ token, password }`, checks the password rules there (`password_too_common` and the length codes), and sets the hash while activating, in one transaction, token still single-use; a pending account has a null `password_hash`, held by a check constraint tied to status; sign-up on a pending address sends a fresh link that kills the old one (counted in the resend limit) and refreshes name and locale; sign-up on an active or deactivated address still sends `account_exists`; login on a pending account answers `invalid_credentials` at the same scrypt cost, and `email_not_verified` leaves login's responses if nothing else uses it; the demo and route tests follow / test: pending account by A, sign-up by B, B verifies with B's password, then B's password logs in and A has nothing to log in with; this test fails on the old code; contract lints; `pnpm check` passes / learn: yes / owner: claude / needs: T24
- [x] T26 Review should-fixes - done when: (2) `account_exists` emails count in the per-email hourly limit of `verification_resends` under the same advisory lock, and past it the email is skipped while the reply stays 202; (4) an upload filename has control characters (`\p{Cc}`) stripped before `basename`, and an empty result is 422 `file: required`; (5) a successful login deletes only the account's failures recorded before it, so attempts still in flight keep their count / test: each fix has a test that fails before it, the NUL filename test showing the old 500 first; `pnpm check` passes / learn: no / owner: claude / needs: T25

## Notes carried into later tasks

- T17: the app maps every Fastify-raised 4xx to 400 `bad_request` (contract v0.3), and `@fastify/multipart` raises its own 413 on its size limit.
  T17 must catch the multipart limit error and throw `Refusal('too_large', 'file_too_large')`, or the upload cap answers 400.
- T9, T21: `working_calendars.work_days` is `text[]` (see codebase.md section 7), so the calendar read narrows it to `Weekday[]` through a check in `core`, not a cast.
- T12a: `sectionId` in `Me` is `null` until sections exist; T8 left `users.section_id` and the sections table to the phase that builds sections (FR-1.8), so the column arrives with the table it points at.
- T24: the seeded users log in with `DEMO_PASSWORD` (`src/scripts/demo-tenant.ts`), and tests with `TEST_PASSWORD` from `makeTenant()`; the seed runs only when NODE_ENV is development or test.
- T14: every failed login already goes through `login.ts`; count failures where `invalid_credentials` is thrown, and note it is thrown in three places today.
- T15: CORS already allows PATCH, so `PATCH /me` passes a browser preflight.
- Contract v0.3 (`433936b`) lands on `dev` with slice A's PR; its frontend handoff issue is opened at that PR, per /ship step 5.

## Endpoints this phase delivers, in order

The frontend can mock all of them, so the order is for its switch to the real API, starting with what every screen needs.
1. `POST /auth/signup`, `/auth/verify-email` (T11), `/auth/resend-verification` (T12).
2. `POST /auth/login`, `/auth/logout`, `GET /me` (T13), `PATCH /me` (T15).
3. `GET /service-types` (T16).
4. `POST /attachments` (T17).
5. `POST /requests` (T20).
6. `GET /requests/{id}` (T21).
7. `GET /requests` (T22).

## Why the slices fall where they do

- T4a and T4b reshape the T2 to T4 code before any feature exists, because each feature built on the old layout would be one more file to move.
- The engine is split into deadlines (T6) and pauses (T7) because pauses are its second hardest part, and a green T6 tells us the calendar walk is right before pauses complicate it.
- Each migration ships with the feature that needs it, except T8, which sets the composite-key pattern every later table copies.
- Lockout (T14) is apart from sessions (T13) so your task stays one sitting and the security rule gets its own test.
- The reference counter (T18) is apart from the endpoint (T20) because its concurrency test is the whole point and deserves its own commit.

## Concepts hidden in the tasks

- T4a: import rules as a lint check, which keep a layering true after a second developer joins.
- T4b: a composition root, the one place that builds the real parts and hands them down as parameters.
- T3: template databases, which let each test file start from a clean migrated copy in milliseconds without mocks.
- T4: contract-first validation, and why error codes, not messages, cross the wire.
- T5: a test oracle, an answer key written independently of the code it judges.
- T6, T7: modelling time as working minutes over a calendar, the core of every SLA product.
- T8: composite foreign keys, which make the database itself refuse a cross-tenant link.
- T9: Hijri dates through `Intl`, and why the seed computes Eid instead of typing it.
- T10: the outbox pattern, which makes "save the change" and "send the email" succeed or fail together, and advisory locks, which stop two loops doing the same work.
- T13: server-side sessions, idle versus absolute expiry, and why the cookie never holds anything but a random ID.
- T17: streaming uploads, so a 25 MB file never sits whole in memory.
- T18: row locks, which make two submissions at the same instant wait their turn for a reference.
- T19: need-to-know filtering, where a missing clause is a data leak, not a bug report.
- T22: keyset pagination, which stays correct while new requests arrive between pages.

## Tasks you write with me reviewing

- T4b, because a composition root you wrote yourself is where dependency injection stops being a word.
- T5, because computing deadlines by hand is where you learn the business rules that the GC will judge the product by.
- T13, because sessions are the backend topic you would otherwise never touch, and every later phase leans on them.
- T19, because it is the one function whose mistake ends the business, and you should know every clause in it.

## Where the two sides will most likely disagree

The field error codes inside `validation_failed`.
The frontend translates each code into a message, so any code the backend sends that is not in the contract shows up untranslated.
Check early: T4 limits Ajv output to the listed codes, and the T1 handoff asks the frontend to confirm their translation keys match the list.
The second spot is the contract's own line 17 ("no value is `null`"), which contradicts most schemas; T1 fixes it before the frontend builds types on it.

## Risks

- Phase size: the roadmap sized this phase M, but it also carries the whole skeleton (T2 to T4, T8, T10).
  If it runs long, T12 and T14 are the only tasks the exit criteria do not need, and they would move to phase 2.
- The NFR-7 rules (end-of-day boundary, start outside hours) are product decisions hiding in a test file; a wrong choice there is invisible until a GC disputes a deadline.
- The S3-compatible server for local use is not chosen yet (ADR 0010 left it to setup); the community packaging of some options has changed recently, so T3 checks the current state before picking.
- The demo depends on pinning time in a running server; the pin must be impossible in production, or the clock engine's guarantees mean nothing.

## Retro (2026-11-22)

### Exit criteria

- Demo 1, sign up to triage at 12:00 Riyadh: met. `test/demo/phase-1.test.ts` runs it against a spawned server with the clock pinned, and the owner ran it once by hand and it passed.
- Demo 2, `gmail.com` refused with `domain_not_registered`: met, in the same demo file.
- NFR-7 to the minute: met. All 24 hand-counted cases pass in `src/core/clock-engine/nfr7-cases.test.ts`.
- Cross-tenant refusal: met. `test/tenant-isolation.test.ts` covers every built operation over real HTTP and fails on any operation without a case.
- Responses validate against the contract: met. `test/contract-coverage.test.ts` fails on a route test that never validated its response.
- Proof: `pnpm check` on 2026-11-22 passed typecheck, lint, and 697 tests in 57 files.
- Not shipped yet: slice B (T11 to T24, 46 commits) is local only, with no PR; `dev` holds slice A (PR #1).

### Changes versus plan

- T4a and T4b were added on 2026-11-05 so the code followed codebase.md before any feature was built on the old layout.
- T12a was added on 2026-11-09: the permission map and the `Me` read moved before sessions, because login answers with `Me`.
- T15 shrank to `PATCH /me` only, since T12a took the permission map and `GET /me`.
- T12 and T14, named as the tasks that could move to phase 2 if the phase ran long, stayed in phase 1.
- The phase was split into two slices: slice A (T2 to T10) merged as PR #1 on 2026-11-08, and slice B (T11 to T24) waits for /ship.
- Contract changes beyond the planned v0.2: v0.3 (malformed IDs are 404, 400 and 500 on every operation), clock lateness from the deadline instant (T7), `/login` among email links (T11), and 422 listed on 17 operations (T12).
- Duration: 2026-11-05 to 2026-11-22, for a phase sized M that also carried the whole skeleton.

### What the build taught us about the design

- codebase.md section 5 disagreed with the contract on two refusal codes; the contract won, and the kind `bad_request` (400) was added.
- codebase.md section 8 says unit tests run against nothing, but the vitest global setup builds the template database on every run, so `core` tests fail with the stack down. Phase 2 fixes it with vitest projects.
- A type narrower than its column comes from a check in `core`, never a codegen override; now a rule in codebase.md section 7.
- The triage queue is read whole and sorted in the app because its order is derived; added to design.md section 7 as a growth path with its trigger.
- A healthcheck must prove the operation tests depend on (an S3 write), and a throwaway local database does not need durability (`fsync` off); both are in `compose.yaml`.

### Decisions on the build notes

- Phase 2, first task (owner, 2026-11-23): a CI pipeline that runs `pnpm check` with the local stack (Postgres, Mailpit, S3 store) on every PR into `dev` and blocks merging on red, so the flaky-run investigation and every later task have a shared verdict.
- Phase 2: decide whether the outbox keeps raw tokens, before password reset adds a second token type.
- Phase 2: split vitest into a `unit` project for `src/core/**` with no global setup and an `integration` project for the rest.
- Phase 2: investigate the flaky runs (a worker SIGKILL, and 1 run in 30 where the demo, `signup-verification`, and `migrate.test` timed out together at about 16 s), looping with full logs until it reproduces.
- Later, index `requests (tenant_id, submitted_at, id)` when a list query shows as slow.
- Later, claim outbox rows before sending (`FOR UPDATE SKIP LOCKED`) before a second app instance runs.
- Later, count defects on a poison outbox row if its repeated error log becomes noise.
- Later, throttle the `last_seen_at` write if write load shows it.
- Phase 7: decide on `user.signed_up` and `user.email_verified` audit events when `/audit-events` is built.
- Later, store the triage deadline (with an ADR) when a triage queue reaches the thousands.
- Moved to the roadmap's "before the first deployment" list: `trustProxy`, the abort-incomplete-uploads rule, scrypt memory sizing, and SMTP credentials.
- Dropped: kysely-codegen overrides under TypeScript 7 (replaced by the narrowing rule), the stale verification email after a resend, the `Secure` cookie on non-localhost HTTP hosts, and `allocateReference` as one statement.
- Still standing from the plan: session and unlinked-upload cleanup in phase 3, sign-up completing a prepared account in phase 5, the section manager grant excluding investigations in phase 8.

### Issues

- No issues from the frontend on this repo this phase.
- Opened frontend #5 (`handoff`): 422 on every validated operation and `/login` among email links, the two contract changes of slice B.
- Frontend #1 to #4 (handoffs for v0.1, v0.2, clock lateness, v0.3) are still open; the frontend closes them when it acts.
- The T1 ask that the frontend confirm its translation keys match `FieldErrorCode` has no answer yet; #5 repeats it.
- `.product-sync` said `last_issue_seen: frontend=8`, but this repo's highest number is #1 (our PR); set to 1, so a frontend issue numbered 2 to 8 is not skipped.

### Roadmap

- Phase 2 is unchanged; shipping slice B comes first.

### Slice B ship (2026-11-23)

- The branch review found one must-fix: pre-account hijacking, where the first person to sign up with an address chose the password the real owner later activated.
- The owner chose to set the password only at verification (T25), a breaking contract change; a mutation check showed its test fails when either half of the fix is undone.
- Should-fixes 2, 4, and 5 were fixed in T26, each with a test that failed first; 3 (resend timing) is recorded only, since a pending account now holds nothing to take.
- Left open, in the notes: a failure reserved before a successful login and still hashing can be cleared; closing it needs a state column.
- The flaky run count is now 2 in about 107 full runs, neither with a kept log; the phase 2 task loops with full logs until it reproduces.
