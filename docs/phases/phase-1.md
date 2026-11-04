# Phase 1 - Submit to triage (backend)

Inputs: [roadmap.md](../roadmap.md) phase 1, [design.md](../design.md), [decisions/](../decisions/), contract [openapi.yaml](../../contracts/openapi.yaml) v0.1 at `ef7106d`.
Status: planned and confirmed by the owner 2026-11-04.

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

## Tasks

- [x] T1 Contract v0.2 and handoff - done when: line 17 says every key is present and an absent value is `null`, never omitted; `domain_not_registered` and `attachment_not_usable` are listed codes; the frontend routes that emails link to (`/verify-email?token=`) are documented; the reference format `YYYY-NNNN` per tenant is stated; verification link lifetime and resend limit are stated; `contract_sha` is updated; a `handoff` issue is open on the frontend repo / test: `pnpm --package=@redocly/cli dlx redocly lint contracts/openapi.yaml` reports no errors / learn: no / owner: claude / needs: none
- [x] T2 Project skeleton - done when: TypeScript, Biome, vitest, and a Fastify app exist; unknown routes and thrown errors return RFC 9457 problems with `code`; time comes from one injectable `now()` that a dev-only env var can pin / test: `pnpm check` passes and a test gets a 404 `not_found` problem from an unknown route / learn: no / owner: claude / needs: none
- [x] T3 Local stack and test database - done when: Docker Compose runs Postgres 18, Mailpit, and the S3-compatible server you pick here; a plain-SQL migration runner applies `migrations/*.sql` in order once; each test file gets its own database cloned from a migrated template / test: two test files write the same row without colliding / learn: yes / owner: claude / needs: T2
- [x] T4 Contract as validator - done when: the app loads `openapi.yaml`, each route takes its input schema by `operationId`, Ajv errors become `validation_failed` with `errors[{field, code}]` using only codes listed in the contract, and a test helper validates any response against its operation / test: a bad `SignupInput` returns the expected field codes; the helper fails on a missing key and on an extra key / learn: yes / owner: claude / needs: T2
- [ ] T5 NFR-7 expected deadlines - done when: a data file holds at least 20 cases (start, duration, calendar, pauses, expected deadline to the minute) covering weekends, Thursday late afternoon, start outside hours, Founding Day, Eid, entering and leaving Ramadan, a holiday added mid-request, and pauses across a weekend; the rules you chose are written above the cases (day length, start outside hours, deadline at 17:00 versus 08:00 next day) / test: I review every case by hand and we settle each disagreement before T6 / learn: yes / owner: me / needs: none, runs in parallel with T2 to T4
- [ ] T6 Clock engine: deadlines - done when: a pure function takes start, duration in working minutes, and a calendar, and returns the deadline; working days convert to minutes at the normal day length, so Ramadan hours never shorten real working time (FR-1.7) / test: every T5 case without pauses passes / learn: yes / owner: claude / needs: T5
- [ ] T7 Clock engine: pauses and status - done when: pauses extend the deadline by paused working time, and the engine returns `remainingWorkingMinutes`, `elapsedFraction`, and `status` for any `now` / test: every T5 case passes, plus elapsed at the deadline equals the duration for every case / learn: yes / owner: claude / needs: T6
- [ ] T8 Tenancy schema - done when: tenants, email domains, users, role grants, working calendar and days, SLA policies, and audit events exist with composite `(tenant_id, id)` foreign keys, unique system-wide email and domain, a partial unique index for one active GC, and a trigger that refuses update and delete on audit events / test: a cross-tenant link, a second active GC, and an audit update are each refused by the database / learn: yes / owner: claude / needs: T3
- [ ] T9 Operator seed - done when: `pnpm seed:demo` creates tenant Acme with `acme.sa`, a Tenant-Admin, a GC, and two handlers, the FR-1.2 calendar with Ramadan and both Eids computed from `Intl` Umm al-Qura for this and next Hijri year, and the FR-1.4 SLA table; a test factory builds a second tenant / test: seeded values equal FR-1.2 and FR-1.4 exactly; running the seed twice changes nothing / learn: yes / owner: claude / needs: T8
- [ ] T10 Outbox and sweep loop - done when: emails are rows written in the caller's transaction; a loop every 60 seconds under a Postgres advisory lock sends them to SMTP with growing retry delays, marking them failed after 8 attempts; templates exist in Arabic and English and hold only the event and a link (NFR-2) / test: two loops running at once send each email once; a failing SMTP retries on schedule / learn: yes / owner: claude / needs: T8
- [ ] T11 Sign-up and verification - done when: `POST /auth/signup` refuses unregistered domains and common passwords, creates a pending requester with a hashed single-use token, emails an existing address a "you already have an account" mail instead, and always returns 202; `POST /auth/verify-email` activates the account once / test: end to end through the Mailpit API, the link works once and fails the second time; `gmail.com` gets `domain_not_registered` / learn: no / owner: claude / needs: T4, T9, T10
- [ ] T12 Resend verification - done when: `POST /auth/resend-verification` returns 202 for any email, sends a new token only to an unverified account, invalidates the old one, and returns 429 with `Retry-After` past the limit / test: the old link fails and the new one works; the fourth resend within an hour is 429 / learn: no / owner: claude / needs: T11
- [ ] T13 Sessions, login, logout - done when: login checks the scrypt hash, stores only a hash of a random session ID, and sets the `watheeq_session` cookie; every call ends the session at 30 minutes idle or 12 hours total; state-changing calls with a foreign `Origin` get 403 `origin_not_allowed`; logout deletes the row / test: with the clock pinned, minute 31 idle is 401; an unverified account gets 403 `email_not_verified`; logout then `GET /me` is 401 / learn: yes / owner: me / needs: T11
- [ ] T14 Login lockout - done when: 5 failures for one account in 15 minutes lock its login for 15 minutes, and a per-IP limit applies too, both counted in Postgres and answered with 429 and `Retry-After` / test: the sixth attempt is 429 even with the right password, and it works again once the pinned clock passes 15 minutes / learn: no / owner: claude / needs: T13
- [ ] T15 Permissions and /me - done when: the ADR 0008 role-to-permission map is in one file; `GET /me` returns user, tenant, roles, the union of permissions, and `sectionId`; `PATCH /me` changes name and locale / test: a table test checks every role's permissions against ADR 0008; responses for a requester and the GC validate against the contract / learn: no / owner: claude / needs: T13
- [ ] T16 Service types - done when: version 1 of all five definitions lives in code with the FR-4.12 stages, Appeal optional, and attachment required for contract_review; `GET /service-types` hides investigation from callers without `request.triage` / test: a requester gets four types, the GC five, each with exactly the FR-4.12 stages in order / learn: no / owner: claude / needs: T15
- [ ] T17 Attachments upload - done when: `POST /attachments` streams to S3 storage under a random key, refuses over 25 MB with 413 and other types with `file_type_not_allowed`, and records the uploader and tenant / test: a PDF returns 201 and the object exists in storage; a 26 MB file is 413; an `.exe` is 422 / learn: yes / owner: claude / needs: T3, T13
- [ ] T18 Requests schema and reference numbers - done when: requests store requested and confirmed fields, `(service_type, definition_version, stage_key)`, state, and the notice-minutes snapshot; attachments link to requests; references come from a per-tenant yearly counter row updated in the same transaction / test: 20 concurrent inserts get 20 distinct consecutive references / learn: yes / owner: claude / needs: T8
- [ ] T19 Visibility builder - done when: one function returns the base query of requests a user may see: tenant filter first, then own requests for requesters, all for `request.read_all`, assigned ones for handlers, none for IT-Admin and Tenant-Admin, and investigations only for the requester, assigned handler, and GC / test: a table test over every role and both tenants / learn: yes / owner: me / needs: T18
- [ ] T20 Submit a request - done when: `POST /requests` for a requester validates urgent reason and contract_review attachment, links only the caller's own unlinked attachments, snapshots notice minutes for the requested priority, writes a `request.submitted` audit event, and returns the detail with its reference / test: each FR-2.6 and FR-2.7 refusal; another user's attachment is refused; the response validates with `clock: null` / learn: no / owner: claude / needs: T16, T17, T19
- [ ] T21 Read a request - done when: `GET /requests/{id}` reads through the visibility builder, computes `clock` from the live calendar for legal roles and returns `null` for requesters, returns `allowedActions: []`, and answers 404 for anything invisible / test: the GC sees a 12:00 notice deadline for the demo request; another requester, a handler, an IT-Admin, and a Tenant-Admin each get 404 / learn: no / owner: claude / needs: T7, T20
- [ ] T22 List requests - done when: `GET /requests` filters by queue, service type, and handler through the visibility builder, orders triage by notice deadline, and pages with a keyset cursor / test: 30 requests page into 25 and 5 with no duplicates; a requester asking for `triage` gets 403 / learn: yes / owner: claude / needs: T21
- [ ] T23 NFR-3 and contract coverage - done when: one test calls every phase 1 endpoint as tenant B with tenant A's IDs, and one test fails if a phase 1 `operationId` has no route or a test never validated its response / test: both tests pass, and each fails when one route skips the builder or one response test is removed / learn: no / owner: claude / needs: T22
- [ ] T24 Phase demo - done when: a script runs both exit demos against a running server with the clock pinned to Sunday 2026-11-08 10:00 Riyadh and prints each step's result / test: the script exits 0 and you run it once yourself / learn: no / owner: claude / needs: T23

## Notes carried into later tasks

- T17: the app maps every Fastify-raised 4xx to 400 `bad_request` (contract v0.3), and `@fastify/multipart` raises its own 413 on its size limit.
  T17 must catch the multipart limit error and throw `new HttpProblem(413, 'file_too_large')`, or the upload cap answers 400.
- Contract v0.3 (`433936b`) lands on `dev` with slice A's PR; its frontend handoff issue is opened at that PR, per /ship step 5.

## Endpoints this phase delivers, in order

The frontend can mock all of them, so the order is for its switch to the real API, starting with what every screen needs.
1. `POST /auth/signup`, `/auth/verify-email` (T11), `/auth/resend-verification` (T12).
2. `POST /auth/login`, `/auth/logout` (T13), `GET` and `PATCH /me` (T15).
3. `GET /service-types` (T16).
4. `POST /attachments` (T17).
5. `POST /requests` (T20).
6. `GET /requests/{id}` (T21).
7. `GET /requests` (T22).

## Why the slices fall where they do

- The engine is split into deadlines (T6) and pauses (T7) because pauses are its second hardest part, and a green T6 tells us the calendar walk is right before pauses complicate it.
- Each migration ships with the feature that needs it, except T8, which sets the composite-key pattern every later table copies.
- Lockout (T14) is apart from sessions (T13) so your task stays one sitting and the security rule gets its own test.
- The reference counter (T18) is apart from the endpoint (T20) because its concurrency test is the whole point and deserves its own commit.

## Concepts hidden in the tasks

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
