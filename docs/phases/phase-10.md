# Phase 10 - Operator access and tenant creation (backend)

Inputs: [roadmap.md](../roadmap.md) phase 10 (the first of the four operator phases, split 2026-12-20), [operator-prd.md](../operator-prd.md) O1, O2, FR-O0.1 to FR-O0.5, FR-O1.1 to FR-O1.6, FR-O2.1 to FR-O2.5, NFR-O1 to NFR-O3, NFR-O5a, [operator-design.md](../operator-design.md), [design.md](../design.md), [codebase.md](../codebase.md) (sections 4 and 7), [decisions/](../decisions/) (ADR 0002, 0005, 0007, 0009, 0014 most), [phase-9.md](phase-9.md) retro, contract [openapi.yaml](../../contracts/openapi.yaml) v0.18.15 at `a363c47`.
Status: split and goal approved at gate 1 on 2026-12-20, Q1 to Q5 resolved the same day, Q6 resolved 2026-12-21; away mode not set; done, retro 2026-12-21.

## Goal

Watheeq staff sign in to their own operator side with a password and an authenticator code, an Owner manages who the operators are, and an operator creates a tenant whose Tenant-Admin receives an invite, with no script and no access to any request's content.

## Exit criteria for this side

- Demo, run by `test/demo/phase-10.test.ts` against a listening server: the first Owner is created by `pnpm operator:create-owner`, links an authenticator from the emailed link, signs in on the operator host with password and code, creates tenant "Nakheel" with domain `nakheel.sa` and Tenant-Admin `admin@nakheel.sa`; the Tenant-Admin accepts the emailed invite and signs in on the tenant host; the tenant's record of changes shows the creation as done by Watheeq.
- Rule: the lock-order test fails when a command locks a request before a user row, and passes on today's code with `acceptRequest` as its one listed exception.
- Rule: tenant operations answer only on the tenant API host and operator operations only on the operator API host; every other pairing is 404 `not_found`.
- Rule: sign-in with a correct password and no code, a wrong code, or a code already used is refused; a session idle past the operator limit is refused (NFR-O1).
- Rule: an operator's credentials are refused by tenant sign-in, and a tenant user's by operator sign-in (FR-O0.1).
- Rule: every operation built here is allowed or refused per role exactly as FR-O1.6 says, cell by cell (FR-O0.5).
- Rule: every operator action is in the operator record, and no update, delete, or truncate of it succeeds, whoever runs it through the app (FR-O0.3, NFR-O3).
- Rule: the last active Owner cannot be deactivated or moved to another role, including when two Owners act on each other at once (FR-O1.5).
- Rule: no operator response contains request content, proven by a walk over every operation in `contracts/operator.yaml` against a tenant seeded with marked text (FR-O0.2, NFR-O2).
- Rule: every new operation answers contract-valid replies.

## Issues from the other side

Sync result: `last_issue_seen: frontend=41`; no issue on this repo is newer than #41.
- Nothing the frontend asked for belongs to this phase.
- Our handoffs watheeq-front #57 to #66 are still open on the frontend, for them to close; none blocks this phase.
- `contract_sha` is `a363c47` (v0.18.15) and the contract has not changed since.

## Carry-overs into this phase

- Phase 9 retro: `test/lock-order.test.ts` is the first task (T1), because the users-before-requests order was broken three times.
- Phase 9 retro: tenant export and deletion stay out of this phase; they are phase 11.
- Phase 9 carry-over: `acceptRequest` locks the request before the handler's user row and cannot deadlock today; T1 lists it as the one exception, with the same trigger.
- Phase 9 carry-over: the unexplained single failure during T1 of phase 9; unchanged, and the test name is recorded before any rerun.
- Phase 9 deferred hardening (paging erasure decisions, lost approval notices, the breach alert at the handover instant, the sweep's unlocked status read): unchanged, with their triggers.
- Pre-deployment list (roadmap): the operator host adds a DNS name, a TLS certificate, and config; T20 adds them to the list.

## Open questions

Each one shapes the system; the owner writes the resolution under each.

- **Q1. Where the operator screens live.**
  Scenario: Reem, a Support operator, needs to resend a Tenant-Admin invite; today the only way is a script on the server.
  (a) watheeq-front builds a second app for `ops.watheeq.sa` in the same repo, sharing its API client, translations, and components, against `contracts/operator.yaml`. Cost: the frontend's next phases grow, and its build has two outputs.
  (b) A separate frontend repo for the operator app. Cost: a third repo to keep in sync, and the components are copied or published as a package.
  (c) No screens yet: operators use the API through a small HTTP client from the contract until the pilot needs more. Cost: each operator needs a tool and the contract open to do anything; fine for one or two staff.
  Pick: (a); one team builds both, and the operator app is a few list and form screens over the same design system.
  I'd switch to (c) if no operator other than the owner exists before the first deployment.
  Resolution (2026-12-20): (a). watheeq-front builds a second app for the operator host against `contracts/operator.yaml`; the T2 handoff carries the operator contract.
- **Q2. How the authenticator code is checked.**
  Scenario: Reem opens her authenticator app, which shows a 6-digit code that changes every 30 seconds (TOTP, RFC 6238); the server must compute the same code from a shared secret.
  (a) Write it with `node:crypto`: HMAC-SHA1 over the 30-second step, base32 for the secret, about 60 lines, proven by the RFC's own test vectors. Cost: our code to own; the standard has not changed since 2011.
  (b) Add the `otpauth` package. Cost: a dependency on an auth path, for something the RFC vectors already pin; removing it later means writing (a).
  Pick: (a); it is small, has no options to get wrong once the vectors pass, and follows design.md's choice of `node:crypto` scrypt over a password library.
  I'd switch to (b) if we later need HOTP counters or other algorithms.
  Resolution (2026-12-20): (a). The code check is written with `node:crypto` and proven by the RFC 6238 test vectors; no new dependency.
- **Q3. How the authenticator secret is stored.**
  Scenario: a database backup leaks; it holds every operator's scrypt password hash and authenticator secret.
  (a) Encrypt each secret with AES-256-GCM under a key from config (`OPERATOR_SECRET_KEY`), which never sits in the database or its backups. Cost: one more production secret to keep and rotate; losing the key means every operator links a new authenticator.
  (b) Store the secret as it is. Cost: with the leak, an attacker who cracks one password has both factors, so the second factor adds nothing against that leak.
  Pick: (a); one operator account reaches every tenant (ADR 0014), so the second factor must survive a database leak.
  I'd switch to (b) if no secret store exists in the deployment and the key would sit next to `DATABASE_URL` anyway.
  Resolution (2026-12-20): (a). Each secret is sealed with AES-256-GCM under `OPERATOR_SECRET_KEY`, which lives in config and never in the database or its backups; it is the app's only encryption key, since passwords are hashed and need none.
- **Q4. How an operator links a new authenticator after an Owner resets it (FR-O1.3).**
  Scenario: Reem lost her phone; Amr, the Owner, resets her second factor.
  (a) The reset sends Reem an emailed link, valid 24 hours, where she enters her password and links a new authenticator; her password alone never opens a session.
  (b) As the PRD writes it: at her next sign-in, a correct password with no linked authenticator leads straight to linking one. Cost: between the reset and her sign-in, anyone with her password links their own authenticator and owns the account.
  Pick: (a); it needs both her password and her mailbox, the same pair a first invite needs.
  The PRD's check (the old app's codes are refused after the reset) holds either way; operator-prd.md FR-O1.3 is updated to say "by an emailed link".
  I'd switch to (b) if operators share no mailbox Watheeq controls.
  Resolution (2026-12-20): (a). A reset emails a 24-hour relink link that needs the operator's password; operator-prd.md FR-O1.3 is reworded in T2.

- **Q5. When the tenant contract gains `actorKind`.**
  Scenario: T2 would bump `openapi.yaml` to 0.19.0 with a required `actorKind` on every audit event, but the code that sends it is T14, three slices later; until then every live audit and history reply breaks the contract, and `pnpm check` fails with 17 tests.
  (a) Move the `openapi.yaml` 0.19.0 change into T14, so the contract field ships with the code that sends it. Cost: slice A's handoff cannot warn the frontend about `actorKind`; slice E's does.
  (b) Pull T14's code and the `actor_kind` column into slice A. Cost: slice A grows by a migration and the audit read path, and needs T5's table work early.
  (c) Make `actorKind` optional in the contract until T14. Cost: breaks "every key is always present", and the frontend must handle a missing key twice.
  Pick: (a).
  Resolution (2026-12-20): (a). `openapi.yaml` 0.19.0 (`actorKind`, `tenant.created`, `tenant.renamed`, the `tenant` target type, `user.invited` by Watheeq) lands with T14, so the contract field ships with the code that sends it; slice A's handoff carries only the operator contract and the host-name note.
- **Q6. Which tenant audit events the Tenant-Admin invite fixes write (FR-O0.4 lists "a Tenant-Admin invite").**
  Scenario: Reem resends the invite, or corrects a typo in the address; the tenant's GC reads the record of changes.
  (a) A resend writes `user.invited` again, a change writes `user.invite_changed`, both `actorKind` `watheeq`.
  (b) Neither writes a tenant event; only the operator record has them. Cost: FR-O0.4 is not met for invites.
  Pick: (a); the tenant sees every invite Watheeq sent in its name.
  Resolution (2026-12-21): (a). A resend writes `user.invited` again and a change of address writes `user.invite_changed`, both with `actorKind` `watheeq` and `actor: null`; T14 adds `user.invite_changed` to the tenant contract with the other event codes.

## Defaults taken in this plan (override any of them)

- The operator contract is its own file, `contracts/operator.yaml`, starting at v0.1.0; the tenant contract keeps its one server. Why: a separate server, session scheme, and reader, and the tenant contract's coverage and isolation tests stay as they are.
- Operator code lives in one feature, `src/operators/` (accounts, sign-in, sessions, record), plus `operator-routes.ts` in a tenant feature that serves an operator operation on its own tables (`organization/operator-routes.ts` for tenants). Why: each table keeps one writer (codebase.md section 4), and `app.ts` registers every `operator-routes.ts` in the operator host's scope.
- Host routing uses Fastify's `host` route constraint on the host name without the port, from config `API_HOST` (default `localhost`) and `OPERATOR_API_HOST` (default `ops.localhost`). Why: ADR 0014; the existing test suite injects `localhost` and keeps working.
- Operator sessions: 15 minutes idle, 8 hours total, cookie `watheeq_ops_session`, host-only, `SameSite=Strict`. Why: NFR-O1 asks for a shorter idle limit than the tenant's 30 minutes, and nothing on the operator side is reached by a link from another site.
- Sign-in is one call with email, password, and code; a missing or wrong code answers the same 401 `invalid_credentials` as a wrong password. Why: one answer tells a guesser nothing about which part was wrong, and the call has no half-signed-in state to store.
- A code is accepted for the current 30-second step and one step either side, and a step already used by that operator is refused. Why: clock drift on phones, and RFC 6238's advice against replay.
- Failed operator sign-ins are counted like tenant ones (5 per email and 30 per IP in 15 minutes) in their own table, `operator_login_failures`, using `core/attempt-window.ts`. Why: same rule, but the two sign-ins share no rows, so one never locks the other.
- Operator emails go through their own outbox table, `operator_outbox_emails`, sent by the same sweep with the same retries, with links on `OPERATOR_APP_BASE_URL`. Why: `outbox_emails` is keyed by tenant and user, and an operator is neither.
- The operator record is its own append-only table, `operator_events`, with the same triggers as `audit_events`; `tenant_id` is a plain column with no foreign key. Why: the record must outlive a deleted tenant (phase 11) and hold events with no tenant.
- An operator action that changes a tenant also writes a tenant `audit_events` row in the same transaction, with a new column `actor_kind` (`user`, `system`, `watheeq`) and `actor_id` null; the tenant contract's `AuditEvent` gains `actorKind`. Why: FR-O0.4 shows it "as done by Watheeq", and the tenant must never learn which operator it was (one operator would become a person in the tenant's record).
- `createTenant` takes the tenant name, the Tenant-Admin's email and name, and an optional first domain, and reuses `provisionTenant`'s defaults and `auth`'s `createInvitedAccount`; the domain refusals are the rules in `organization/core/email-domain-rules.ts` that `addEmailDomain` applies (FR-O2.2). Why: one way to build a tenant and one way to invite a person.
- A tenant's state is derived, never stored: `setting_up` until it has a domain and a GC, then `ready`; phase 11 adds the suspended, read-only-after-end, and deleted states (FR-O2.4). Why: nothing stores a fact the tenant's own rows already hold.
- `pnpm operator:create-owner <email>` works only while no Owner exists, and emails the link instead of printing it. Why: a script that can make an Owner at any time is a back door; a printed token ends up in shell history.
- The e2e test profile gets no operator account in this phase. Why: nothing on the frontend uses one yet; trigger, the frontend starts operator screens (Q1).
- `renameTenant` is allowed to Owner and Support, like creating a tenant. Why: FR-O1.6 has no row for it, and renaming is the same onboarding work.
- Acting on an operator whose status does not allow it (a role change on a deactivated operator, a factor reset on one who is not `active`) is 409 `invalid_transition`. Why: the tenant contract's code for a state rule, so no new code.
- Every operator command re-judges its caller on the row it locked, and a caller who lost the right while waiting is refused as a fresh request would be: 401 if deactivated, 403 if demoted. Why: the session hook reads the caller before the command waits for the Owner-rows lock, so a command from an Owner deactivated meanwhile would otherwise run and be recorded under them.
- `resetOperatorFactor` on the caller's own ID is 409 `invalid_transition`, the code the contract already uses for reset refusals. Why: FR-O1.3 says an Owner resets another operator's factor; an Owner's own reset would end the only session able to undo it. An Owner may deactivate or change the role of their own account (FR-O1.5 forbids only the last active Owner), and both are tested.
- Deactivating a deactivated operator, or giving the same role again, changes nothing, writes nothing, and answers 200. Why: the tenant's rule that a no-change command is not recorded.
- A wrong code, or a wrong password on a relink, at `finishOperatorEnrolment` is 401 `invalid_credentials`, counts toward the sign-in limits for that email, and can answer 429. Why: the link holder could otherwise guess a password or code without limit.
- A first-invite enrol link lives 7 days and a relink link 24 hours (Q4), on pages `/enrol` and `/relink`. Why: the tenant invite's 7 days, and the short window Q4 chose for a reset.
- Operator commands are command-style paths such as `/operators/{id}/change-role` and `/tenants/{id}/rename`. Why: ADR 0006.
- Enrolment and sessions are operator events: `operator.enrolled` (a first invite finished), `operator.relinked`, `operator.signed_in`, and `operator.signed_out`, written in the same transaction as the change, by the operator on themselves; a failed sign-in is not an event (`operator_login_failures` holds it). Why: FR-O0.3 says every operator action is in the operator record; operator contract 0.2.0.
- An admin address on a domain another tenant holds is refused at `createTenant` with 422 `validation_failed`, field `adminEmail`, code `domain_not_registered` (operator contract 0.3.0). Why: people on a domain belong to the tenant that holds it, as `inviteUser` already refuses; the domain being created is left to 409 `domain_taken`.
- The Tenant view's `adminInvite` follows the account `createTenant` invited, stored as `tenants.watheeq_admin_id` (null for a tenant made by `provisionTenant` or a seed, so it shows `adminInvite: null`). If that account is erased (no address left) or deactivated (no invite left to fix), the view shows null. Why: "the oldest Tenant-Admin" changes when the tenant adds one, and the id is the simplest stable key; FR-O2.3 speaks of the first Tenant-Admin invite, which this is.
- A `changeTenantAdminInvite` to the person's current address behaves as a resend: it writes `user.invited` and `tenant.admin_invite_resent`, not `user.invite_changed` and `tenant.admin_invite_changed`. Why: the tenant's record never claims an address change that did not happen.
- `tenant.created` carries `{ name, domain }` and `tenant.renamed` carries `{ fromName, toName }`, in both records; they land with T14 and T15. Why: a tenant's name and domain are not personal data (ADR 0005 already allows section names and domains).

## Mini design

### Data (migrations 0032 to 0036)

```
operators            id, email (unique, lowercase), name, role (owner | support | billing),
                     status (invited | active | deactivated), password_hash?, totp_secret? (encrypted),
                     totp_last_step?, created_at, deactivated_at?
operator_links       operator_id, purpose (enrol | relink), token_hash, expires_at, pending_secret?   (one live link per operator)
operator_sessions    id_hash, operator_id, created_at, last_seen_at
operator_login_failures  id, email, ip, failed_at
operator_outbox_emails   id, operator_id, template, link_path, status, attempts, next_attempt_at, ...
operator_events      id, operator_id?, action, tenant_id? (no FK), target_type, target_id, data, at   (append-only)
audit_events         + actor_kind (user | system | watheeq), backfilled: user where actor_id is set, else system
tenants              + watheeq_admin_id? (the Tenant-Admin createTenant invited; composite key to users; migration 0036)
```

- No operator table carries `tenant_id` as a key: operators belong to no tenant (FR-O0.1).
- `operators.email` is not checked against `users.email`: the two sign-ins never look in each other's table, so the same address in both is two separate accounts.

### Contract

- New `contracts/operator.yaml` v0.1.0, every operation `x-status: planned` until its task builds it:
  `operatorLogin`, `operatorLogout`, `getOperatorMe`, `startOperatorEnrolment`, `finishOperatorEnrolment`, `listOperators`, `inviteOperator`, `changeOperatorRole`, `deactivateOperator`, `resetOperatorFactor`, `listOperatorEvents`, `listTenants`, `getTenant`, `createTenant`, `renameTenant`, `resendTenantAdminInvite`, `changeTenantAdminInvite`.
- Tenant `openapi.yaml` 0.19.0 (minor) lands with T14, not T2 (Q5): `AuditEvent.actorKind`, the new tenant event codes `tenant.created` and `tenant.renamed`, the `tenant` target type, and `user.invited` that may have `actorKind: watheeq`.

### Flows

- Enrolment (first invite and relink): `startOperatorEnrolment { token }` checks the link and returns an `otpauth://` URI with a new secret held on the link; `finishOperatorEnrolment { token, password, code }` sets the password (first invite only; a relink checks the existing one), stores the secret, deletes the link, makes the operator `active`, and starts a session.
- Locks: an Owner command locks the target operator row and every Owner row in one statement, `FOR NO KEY UPDATE` in ID order, and counts the active Owners from the locked rows (two statements, target first, would let two Owners acting on each other wait in a circle); operators touch no tenant table, so they meet the tenant lock order only in `createTenant`, which creates rows and waits on none.

## Tasks

Every endpoint task also: registers the operation in its feature's `operator-routes.ts`, adds a route test that validates the reply against `contracts/operator.yaml`, adds its role cells to `test/operator-permissions.test.ts`, removes its `x-status: planned`, and bumps the operator contract's patch version.
Every refusal test asserts that no row, no operator event, and no tenant audit event was written.
Every race test names its guard and is mutation-checked at its own caller (codebase.md section 8).
Every task is ticked only after `pnpm check` passes, run outside VS Code (`systemd-run --user`), with its last lines in the report.

- [x] T1 Lock-order test - done when: `test/lock-order.test.ts` finds every query function that locks a `users` or `requests` row, follows each command through every call it makes, and fails when a request lock comes before a user lock; `acceptRequest` is the one listed exception with its reason, and an exception that matches nothing fails too / test: passes on today's code; mutation: move `changeRequester`'s user lock after its request lock, the test fails naming the file / needs: none
- [x] T2 Contracts, docs, ADR, and handoff - done when: `contracts/operator.yaml` v0.1.0 carries the mini design's operations; ADR 0015 records operator sign-in (Q2 to Q4, sessions, the separate contract); operator-design.md gains the data model and flows; operator-prd.md FR-O1.3 matches Q4; the owner reviews T2 alone, and only then a `handoff` issue opens on the frontend with the operator contract (per Q1) and the host names that answer / test: `redocly lint` on `contracts/operator.yaml` and `contracts/openapi.yaml` reports no errors, the latter unchanged at 0.18.15; `pnpm vitest run src/platform/contract test/contract-coverage.test.ts` passes / needs: Q1 to Q4
  - Note (2026-12-20): the owner reviewed T2; slice A merged as PR #72, and the `handoff` issue opened as watheeq-front #67 with the operator contract and the host names that answer.
- [x] T3 Host routing and config - done when: config reads `API_HOST`, `OPERATOR_API_HOST`, `OPERATOR_APP_BASE_URL`, and `OPERATOR_SECRET_KEY` (32 bytes, base64; refused when missing or short); tenant routes are constrained to the tenant host; an empty operator scope on the operator host has its own CORS origin and `Origin` check; a request on either host for the other's path is 404 `not_found` with a problem body / test: `app.test.ts`: `GET /me` on `ops.localhost` is 404, `GET /me` on `localhost` still answers 401, `Host: localhost:3000` matches the tenant host; `config.test.ts` for each new setting / needs: T2
- [x] T4 Operator contract loading - done when: `platform/contract` loads both files, `registerOperation` takes the operator contract in the operator scope, and the contract-coverage and response-validation helpers in `test/support/` accept either file / test: `contract.test.ts` loads `operator.yaml`; a stand-in operator route with a bad body answers 422 `validation_failed` / needs: T3
- [x] T5 Operator tables - done when: migrations 0032 (operators, links, sessions, login failures), 0033 (operator outbox), and 0034 (`operator_events` with append-only triggers, `audit_events.actor_kind` with its backfill and a check that `actor_kind = 'user'` exactly when `actor_id` is set) apply and `schema.ts` is regenerated / test: `migrate.test.ts` applies them; `operator-events-schema.test.ts`: update, delete, and truncate on `operator_events` are refused; an existing audit row reads back `user` or `system` / needs: T2
- [x] T6 Authenticator code and secret sealing - done when: pure `operators/core/totp.ts` (HMAC and random bytes passed in from `platform/crypto/hmac.ts`) computes and checks codes (current step, one step either side, refuses a step at or before `totp_last_step`), and `platform/crypto/seal.ts` seals and opens a secret with AES-256-GCM / test: unit, the RFC 6238 SHA-1 vectors; drift of one step passes, two fails; a replayed step fails; a sealed value opened with another key or with one byte changed throws / needs: Q2, Q3
- [x] T7 Operator emails - done when: the sweep sends due `operator_outbox_emails` with the tenant outbox's retries and failure rules, templates `operator_invited` and `operator_relink` in Arabic and English naming only the event / test: `send-due-operator-emails.test.ts` against Mailpit: delivered with the link on `OPERATOR_APP_BASE_URL`, retried after a failure, never sent to a deactivated operator / needs: T5
- [x] T8 First Owner script - done when: `pnpm operator:create-owner <email> <name>` creates an `invited` Owner with an enrol link and queues `operator_invited`, writes `operator.created` with no actor, and refuses while any Owner exists / test: `create-owner.test.ts`: creates one; a second run is refused and writes nothing; the email is in the outbox, the token is not in the script's output / needs: T7
- [x] T9 Enrolment - done when: `startOperatorEnrolment` and `finishOperatorEnrolment` are live per the mini design, for both link purposes / test: integration: an invited operator becomes active with a session; a wrong code leaves the link usable; an expired or used link is 400 `token_invalid`; a link of a deactivated operator, enrol or relink, fails the same way; a deactivation committed during finish leaves the operator deactivated with no session (mutation: drop the status condition from the finish write); two finishes on one link at once end with one session (mutation: drop the link's lock) / needs: T6, T8
- [x] T10 Sign-in, sign-out, me, and the session hook - done when: `operatorLogin`, `operatorLogout`, and `getOperatorMe` are live; the operator hook turns `watheeq_ops_session` into an operator actor or 401 / test: password without code, wrong code, and a reused code are 401 `invalid_credentials`; the sixth failure in 15 minutes is 429; idle 15 minutes and 8 hours total are 401 (pinned clock); a tenant user's credentials are 401 here and an operator's are 401 at `POST /auth/login` (FR-O0.1); a deactivation committed during the password check leaves no session (mutation: drop the status condition from the session write) / needs: T9
- [x] T11 Operator record - done when: `recordOperatorEvent` is the one writer, every operator command calls it in its transaction, and `listOperatorEvents` is live for Owners, newest first with a cursor / test: an Owner reads events written by T8 to T10; Support and Billing are 403; the list filters by operator and by tenant / needs: T10
- [x] T12 Owner manages operators - done when: `listOperators`, `inviteOperator`, `changeOperatorRole`, `deactivateOperator` (ends sessions at once and deletes the operator's live link), and `resetOperatorFactor` (clears the secret, ends sessions, emails a relink link per Q4) are live, each writing its operator event / test: a deactivated operator's next call is 401, and `deactivateOperator` deletes the operator's live link; after a reset the old authenticator's codes are refused and the relink link works; deactivating or changing the role of the last active Owner is 409 `is_last_owner`; two Owners deactivating each other at once end with one active (mutation: drop the Owner-rows lock at `deactivateOperator`); a duplicate email is 409 `email_taken`; the sign-in tests that stand in for a deactivation with a raw `UPDATE` (`login.test.ts`, `operator-routes.test.ts`) and the finish lock test ("waits for a deactivation that holds the operator row" in `finish-operator-enrolment.test.ts`) switch to `deactivateOperator` / needs: T11
- [x] T13 Role table - done when: `test/operator-permissions.test.ts` holds one case per FR-O1.6 cell for every operation live so far, reading the operation list from `operator.yaml` and failing on an operation with no row / test: itself; mutation: grant Support `manage_operators` in the map, the test fails / needs: T12
- [x] T14 Watheeq in the tenant record - done when: `recordAuditEvent` sets `actor_kind` from `actorId` (`user` when set, `system` when null) unless the caller passes `watheeq`, so no existing caller changes; `GET /audit-events` and request history reply with `actorKind`, an event by Watheeq has `actor: null`, and `openapi.yaml` goes to 0.19.0 with `actorKind`, `tenant.created`, `tenant.renamed`, the `tenant` target type, and `user.invited` by Watheeq, passing `redocly lint`; a `handoff` issue then tells the frontend, with one example event of each kind / test: `list-audit-events.test.ts`: a seeded `watheeq` event reads back `actorKind: watheeq`, `actor: null`; every existing audit test still passes unchanged apart from the new key; a migration drops the interim trigger `audit_events_default_actor_kind` and function `default_audit_actor_kind()`, and a test shows `system` with an actor is refused (23514) / needs: T5
- [x] T15 Create a tenant - done when: `createTenant` builds the tenant, the default calendar and deadlines, the optional domain with FR-1.1's refusals, and an `invited` Tenant-Admin with the `user_invited` email; tenant events `tenant.created` and `user.invited` by Watheeq and operator event `tenant.created` / test: the new tenant has exactly the defaults and one invited Tenant-Admin; `gmail.com` is 422 `validation_failed` with field code `public_email_domain` and writes nothing; a domain another tenant holds is 409 `domain_taken`; an email that has an account is 409 `email_taken`; Billing is 403 / needs: T13, T14
- [x] T16 Read and rename tenants - done when: `listTenants` and `getTenant` show name, state (`setting_up` or `ready`), days since creation while setting up, domains, user counts by status, and the Tenant-Admin invite's address and state; `renameTenant` writes `tenant.renamed` in both records / test: a tenant without a GC is `setting_up` with its age; adding a domain and appointing a GC makes it `ready`; the tenant's users see the new name in `GET /me` / needs: T15
- [x] T17 Fix the Tenant-Admin invite - done when: `resendTenantAdminInvite` sends a new link and kills the old one, and `changeTenantAdminInvite` changes the address of the unaccepted Tenant-Admin, both only while the invite is unaccepted / test: after a change the old link is 400 `token_invalid` and the new address receives a working one; after acceptance both are 409 `invite_accepted`; Support may, Billing is 403 / needs: T16, Q6
- [x] T18 No request content for operators - done when: `test/operator-no-content.test.ts` seeds a tenant whose request subjects, descriptions, messages, notes, and file names hold a marker string, calls every operation in `operator.yaml` as an Owner, and fails when a reply holds the marker or an operation is not called / test: itself; mutation: add the latest request subject to `getTenant`, the test fails / needs: T17
- [x] T19 Phase demo - done when: `test/demo/phase-10.test.ts` runs the exit demo above against a listening server at full password cost / test: itself, green in CI / needs: T18
- [x] T20 Pre-deployment list and docs - done when: the roadmap's list gains the operator DNS name and certificate, `OPERATOR_SECRET_KEY` in the secret store, and the operator web origin; codebase.md gains the operator feature, `operator-routes.ts`, and host routing; design.md section 5 points to operator-design.md / test: the docs match the code; `pnpm check` passes / needs: T19

## Slices

Each slice is one branch and one PR into `dev`, reviewed as a whole.

| Slice | Branch | Tasks | Ends in | Changed files (estimate) | Contract change |
|---|---|---|---|---|---|
| A. Lock order and contracts | `feat/phase-10a-contracts` | T1, T2 | The lock-order test, the operator contract, ADR 0015, this plan, the handoff | 10 | `operator.yaml` 0.1.0 only |
| B. Host and tables | `feat/phase-10b-host` | T3 to T7 | Two hosts answering apart; operator tables, codes, and emails | 30 | none |
| C. Sign-in | `feat/phase-10c-sign-in` | T8 to T11 | The first Owner links an authenticator and signs in; every action is recorded | 28 | 5 operations live, one patch each |
| D. Operators | `feat/phase-10d-operators` | T12, T13 | An Owner manages operators; the role table is proven | 18 | 5 operations live |
| E. Tenants | `feat/phase-10e-tenants` | T14 to T17 | An operator creates, reads, renames a tenant, and fixes its invite; the tenant sees Watheeq | 30 | 6 operations live; `openapi.yaml` 0.19.0 minor, not breaking, with `actorKind` live |
| F. Proof | `feat/phase-10f-proof` | T18 to T20 | The content walk, the demo, the docs | 8 | none |

- Slice A carries this plan, so the plan, the contracts, and the docs merge together.
- T14 changes `recordAuditEvent` and its reads only: deriving `user` or `system` from `actorId` keeps its 35 calling command files untouched.

## Endpoints this phase delivers, in order

1. Operator sign-in: `startOperatorEnrolment`, `finishOperatorEnrolment`, `operatorLogin`, `operatorLogout`, `getOperatorMe` (slice C).
2. Operator record and accounts: `listOperatorEvents`, `listOperators`, `inviteOperator`, `changeOperatorRole`, `deactivateOperator`, `resetOperatorFactor` (slices C, D).
3. Tenants: `createTenant`, `listTenants`, `getTenant`, `renameTenant`, `resendTenantAdminInvite`, `changeTenantAdminInvite` (slice E).
4. Tenant contract: `AuditEvent.actorKind` and `openapi.yaml` 0.19.0 (slice E, with T14).

## Why the tasks are sliced where they are

- **Q7. Which host name the e2e profile reaches the API under (found in T3).**
  Scenario: tenant routes now answer only on `API_HOST`, and the profile's healthcheck, `check-profile.ts`, and docs/test-profile.md all used `127.0.0.1:3000`, which now gets 404 on every call.
  (a) The profile sets `API_HOST=127.0.0.1`. Cost: the frontend's suite must call the API as `127.0.0.1`, unlike the dev default `localhost`.
  (b) The profile keeps the default `API_HOST=localhost`, and its checks and docs use `localhost`. Cost: `127.0.0.1` and every other name get 404.
  Pick: (b); one name for dev and the profile.
  Resolution (2026-12-20): (b). The e2e profile and its checks reach the API as localhost, as watheeq-front #67 already announced; 127.0.0.1 answers 404.

- T1 rides with the contracts because it touches only `test/` and must land before any new command; the roadmap names it first.
- Host routing (T3) lands before any operator table, so the first operator route is born on its own host and never answers on the tenant one.
- T14 is apart from T15 because it changes the tenant contract's shape for every event, which the frontend reads, while T15 adds a feature.

## Where the two sides will most likely disagree

- The tenant API's host: once tenant routes answer only on `API_HOST`, a frontend dev server or e2e profile that reaches the API under another name (a Vite proxy keeping its own host, `127.0.0.1`, a compose service name) gets 404 for everything.
  Check early: T3's handoff note lists the host names that answer, and `check-profile.ts` runs against the profile's own host name before slice B merges.
- `actorKind` and `actor: null`: the frontend today may read `actor: null` as "system"; it must now show "Watheeq" for `watheeq`.
  Check: slice E's handoff (T14) carries one example event of each kind.

## Risks

- Fastify's host constraint matches the `Host` header as sent, port included; a miss turns every tenant call into 404. T3 tests the port form first.
- The lock-order test reads the syntax tree and follows every call, through any depth of helpers, with import aliases and local closures resolved by the compiler; it can still miss a lock taken through a callback, a function passed as a value, or a method on an object, and it says so in its header. A new query that locks without naming its table must be added to its `PLACED` list (the test fails on a locking query it cannot place), and a `PLACED` entry with no lock left fails too. It uses the `typescript` package's unstable programmatic API, which may change in a later TypeScript release; trigger: a TypeScript upgrade breaks the test.
- The sweep gains a second outbox; a failure in the operator sender must not stop tenant emails. T7 runs them in separate try blocks and tests one failing while the other sends.
- `totp.ts` core stays pure (ADR 0011): HMAC and random bytes come from `platform/crypto`.
- A later caller that passes `actorId: null` for an operator action would read as `system`; T15 to T17 assert `actorKind: watheeq` on every tenant event they write.

## Deferred hardening (each with the trigger that brings it back)

- Restricting the operator host to office IPs or a VPN: a proxy rule (ADR 0014); trigger, a customer security review asks.
- Rotating `OPERATOR_SECRET_KEY` without every operator relinking: trigger, the first planned rotation.
- Recovery codes for a lost authenticator, instead of an Owner reset: trigger, more than three Owners, or a reset needed when no other Owner is reachable.
- A production proxy must forward the browser's `Host` unchanged: `X-Forwarded-Host` is ignored and `trustProxy` is off by design (ADR 0014), so a proxy that rewrites `Host` turns every call into 404. Trigger: the first production deploy behind a proxy.
- An e2e profile operator with a fixed authenticator secret: trigger, the frontend starts operator screens.
- Indexes for `deleteDeadOperatorSessions` (idle and creation time) and for the `operator_events` operator and tenant filters of `listOperatorEvents`: trigger, either query shows up as slow.
- Skipping the operator session touch when the session was touched in the last ~30 seconds: trigger, the hook's write cost shows in load tests.

## Notes for the retro
- T11 (slice C2): contract 0.2.2 words the sign-in refusals exactly: no code, or a code that is not six digits, is 422 `validation_failed`; a well-formed wrong or reused code, or a wrong password, is 401 `invalid_credentials`.
- T11 (slice C2): `lockOperatorLoginCountsOf` is one advisory lock shared by `operatorLogin` and `finishOperatorEnrolment`, and each caller needs its own race test, because removing the call from `reserveOperatorAttempt` is seen only by a test that goes through that caller. `login.test.ts` has the sign-in one (ten wrong passwords, five counted); `finish-operator-enrolment.test.ts` has the finish one (ten wrong-code finishes at once, five counted and five refused, added in C1's review), so none is owed.
- T11 (slice C2): `deleteOperatorLoginFailuresOfEmailBefore` compares `id <= attemptId`, which assumes uuidv7 order across connections; two ids made in one millisecond by different connections can sort either way. Worst case: one concurrent attempt's reserved failure is deleted by another's success, so one failure goes uncounted. The exact fix (delete the rows the success saw at reserve time, by id) needs the reserve step to return them; trigger: a count is ever found off by one.
- A developer's local `.env` needs `OPERATOR_APP_BASE_URL` and `OPERATOR_SECRET_KEY`, or `s3.test.ts` (it reads `.env` through `loadConfig`) fails.
- Real HTTP clients in tests use `localhost`, not `127.0.0.1`: Node's fetch cannot override the `Host` header, and the server answers only its configured host name.
- `@fastify/cors` with a fixed origin always names that origin in `Access-Control-Allow-Origin` instead of echoing the caller's; the browser does the refusing, so a test asserts the header equals the host's own origin.
- `localhost` resolves to `::1` first on this machine, and the profile published only `127.0.0.1`; clients fall back to IPv4, but the profile now also publishes `[::1]` so the name works either way. Trigger to revisit: the `e2e-profile` CI job fails at `up` because the runner's Docker cannot bind `[::1]`; then publish IPv4 only and document that clients rely on the IPv6-to-IPv4 fallback.
- `check-profile.ts before-restart` is single-use per fresh stack: it locks the GC out, and a second run gets 429 at "gc@acme.sa signs in"; only a restart undoes it (CI runs `down`, `up`, `after-restart`).
- Run Biome and other bins as `pnpm exec <bin>`; the Bash guard hook blocks `npx`.
- T8: one unidentified single failure in `pnpm check`; name not recorded.
- T9: a finish whose operator is deactivated while the password hashes is `token_invalid`; with the status condition dropped, the database's `operators_deactivated_at_matches_status` check also stops it, so the guard has a second wall; the test still fails on the mutation.
- T9: the operator-row lock in the finish is now tested with a stand-in deactivation (lock the operator row, delete the link, held open); without the lock the finish and the stand-in deadlock (40P01). The stand-in is the test "waits for a deactivation that holds the operator row" in `finish-operator-enrolment.test.ts`; T12 switches it to the real `deactivateOperator`.
- C1 review: the link take alone ends two finishes with one session only for a `relink` link; for an `enrol` link the finish write's `invited` condition ends the second one too, so the race test runs for both purposes and the take mutation is caught by the relink case.
- C1 review: `lockOperatorLoginCountsOf` is shared by every operator sign-in path; the race test (ten wrong codes at once end with 5 counted and 5 refused) runs through `finishOperatorEnrolment`, and C2's sign-in gets its own race test.
- C1 review: the contract went 0.1.0 to 0.1.2 in one commit because the rule is one patch bump per operation going live (codebase.md section 9), so two operations at once is +2.
- C1 review: a race test that parks as many calls as the test pool holds (ten) cannot observe them through that pool; it holds and observes through its own pool.
- T9: enrolment writes no operator event, because the contract's list of actions does not name one; T11 decides whether `operator.enrolled` is wanted (FR-O0.3) and bumps the contract minor if so. Resolved: `operator.enrolled` and `operator.relinked` are written since contract 0.2.0.
- T9: `test/operator-permissions.test.ts` does not exist yet; T13 must cover `startOperatorEnrolment` and `finishOperatorEnrolment` (both have no session, so the row is "no role needed"). Resolved: T13 built the table.
- T10: sign-in, sign-out, and `/me` are live (contract 0.1.5). `test/operator-permissions.test.ts` does not exist yet; T13 must cover `operatorLogin` (no session, so "no role needed"), `operatorLogout`, and `getOperatorMe` (any signed-in operator). Resolved: T13 built the table.
- T10: a missing or malformed code (not six digits) is 422 `validation_failed` from the contract's pattern, before any password work and with no failure counted; a well-formed wrong code, a reused code, and a password with no valid code are 401 `invalid_credentials`. The command also answers an empty code as 401 (tested).
- T10: sign-in writes no operator event, because the contract's list of actions names none; T11 decides whether `operator.signed_in` is wanted and bumps the contract minor if so (same open point as `operator.enrolled`). Resolved: `operator.signed_in` and `operator.signed_out` are written since contract 0.2.0.
- T10: the guards are the status condition of the session insert (`insertOperatorSession`), the step test of `useOperatorStep` (two sign-ins with one code end with one session), and `OPERATOR_IDLE_MS`/`OPERATOR_ABSOLUTE_MS`; the step write carries no status test on purpose, so the session insert's condition is the one wall and its mutation is visible.
- T11: `listOperatorEvents` is live (contract 0.2.1); the role rule is `src/core/operator-permissions.ts` (`manage_operators`, `read_operator_events`, both Owner only), which T12 and T13 reuse. `test/operator-permissions.test.ts` does not exist yet; T13 must cover `listOperatorEvents` (Owner only; Support and Billing 403). Resolved: T13 built the table.
- T11: a Support or Billing caller with a bad query gets 422 before 403, because Fastify checks the query before the handler; same order as the tenant API's lists.
- T11: the one-writer rule is `test/operator-record-writer.test.ts` (a text scan of src: one insert, one caller). It sees a rewritten insert only by its text, so a raw SQL built from pieces would pass it; trigger: a second writer is ever found.
- T11: the sweep now purges dead `operator_sessions` (the T10 note below is done).
- T10: nothing purges dead `operator_sessions` rows yet (the tenant side has `deleteDeadSessions`); a dead row is refused by the hook but stays. Add a purge to the operator purge job when the table is worth trimming (T12's deactivation deletes the operator's sessions anyway). Resolved: `purgeOperatorSessions` in the sweep (T11).
- T12: `lockOwnerCommandRows` locks the target and every Owner row in one `ORDER BY id` statement instead of the target first, as the mini design first wrote: with the target locked on its own, two Owners deactivating each other hold one row each and wait for the other (40P01). The test of the end result is the Owner race in `deactivate-operator.test.ts` and `change-operator-role.test.ts`.
- T12: Owner-lock race tests park both commands by holding a third, `invited` Owner row (`addInvitedOwnerLast`, an ID that sorts last) with `FOR UPDATE`; the actors are two real active Owners who deactivate (or demote) themselves, so the last-Owner rule decides, and a second test has each act on the other, so the caller check decides (the first writer commits, the second wakes as a deactivated caller, 401, or a demoted one, 403): with the Owner rows locked, both wait for it before counting; without the lock, both count, write, and wait for it at the event's foreign key. Only the guard-removed run fails, and it fails every time, not on timing.
- T12: mutation results, one run each: dropping the Owner-rows lock at `deactivateOperator` fails "ends with one active Owner when two Owners are deactivated at once" (both fulfilled); at `changeOperatorRole`, fails "ends with one active Owner when two Owners step down at once"; dropping the operator-row lock at `resetOperatorFactor` fails "waits for a deactivation of the same operator"; dropping the operator-row lock at `finishOperatorEnrolment` fails the switched finish test with 40P01 `deadlock detected`; dropping the secret test of `useOperatorStep` fails "refuses a code of a secret an Owner reset meanwhile" (check constraint `operators_step_needs_secret`, a 500 instead of 401); dropping the status condition of the session write still fails the switched sign-in race test.
- T12: a sign-in racing an Owner's reset used to reach the `operators_step_needs_secret` check constraint (a 500) because the step write did not check the secret it was verified against; `useOperatorStep` now takes the sealed secret and refuses when it changed.
- T12: `is_last_owner` is the first operator-only code in `PROBLEM_CODES`; `refusal.test.ts` now expects the tenant contract's list plus the operator-only codes thrown so far (`invite_accepted` is thrown by T17).
- T12: no test checks that a changed role applies from the target's next call (the session hook reads the role each time); T13's role table covers the role cells. Resolved: T13 tests a role change both ways.
- T12: `test/operator-permissions.test.ts` does not exist yet; T13 must cover `listOperators`, `inviteOperator`, `changeOperatorRole`, `deactivateOperator`, and `resetOperatorFactor` (Owner only; Support and Billing 403). T12 has the 403 route tests only. Resolved: T13 built the table.
- T13: `test/operator-permissions.test.ts` is built: one real call per role (and no session) for every live operation of `operator.yaml`, rows keyed by operation ID; a live operation with no row, or a row for a planned or missing one, fails. Mutations, one run each: Support granted `manage_operators` fails the five Support cells of the Owner-only management operations and the role-change test; removing `x-status: planned` from `listTenants` fails "has a row for every live operation". A role change applies from the target's next call (the hook reads the role each time), tested both ways. T15 onward adds rows as operations go live.
- T12: contract 0.2.8 (six patch bumps). A reset leaves an `invited` operator's enrol link alone, and an operator who is `invited` cannot be reset (409), as the contract says.
- D-fix: mutation results, one run each: dropping the caller check at `deactivateOperator` fails the mutual-deactivation race test and both caller-changed tests (3 of 9 in the file); at `changeOperatorRole` the mutual-demotion race test and both caller-changed tests (3 of 8); at `resetOperatorFactor` both caller-changed tests (2 of 8); at `inviteOperator` both caller-changed tests (2 of 6); dropping the own-reset refusal at `resetOperatorFactor` fails "is 409 invalid_transition, writing nothing" (1 of 8).
- D-fix: `ORDER BY id` in `lockOperatorRows` and `lockOwnerCommandRows` is an unproven safeguard: no test fails without it, because the statements that lock several rows take the same rows in the same plan order today. Trigger: a second statement that locks several operator rows.
- D-fix: nothing ensures a tenant route throws only tenant-contract codes. `refusal.test.ts` pins the list of codes, and `assertMatchesContract` checks the bodies of the calls a test makes against the route's own contract, so a tenant route throwing `is_last_owner` fails only if a test reaches that path. No new mechanism now; trigger: a tenant command shares code with an operator command.
- D-fix: the "two invitations for one address" test used one caller, so both invitations queued on the caller's row lock and never raced on the unique constraint. It now uses two different active Owners, both parked on their held rows before release; the guard is the `ON CONFLICT DO NOTHING` of `insertInvitedOperator` Mutation, one run: removing the `ON CONFLICT` clause fails this test (a raw `operators_email_unique` violation, not `email_taken`) and the plain "is 409 email_taken" test (2 of 6).
- T14 (slice E): the frontend handoff is a draft, not an issue, at the owner's request; `user.invite_changed` holds `{ userId }` only (shown as `user`), no old or new email (ADR 0005); migration 0035 drops the interim actor_kind trigger.
- T15: `createTenant` is live (operator contract 0.2.9); `organization/tenant-view.ts` builds the `Tenant` reply with the derived state, user counts, and the Tenant-Admin invite createTenant sent, and T16's `getTenant` and `listTenants` should reuse it. `buildTenant` is the one tenant builder, shared with `provisionTenant`. `createInvitedAccount` now takes `grantedBy: string | null` (null for Watheeq). New permission `manage_tenants` (Owner, Support) also covers T16 `renameTenant` and T17. `GET /tenants` and `getTenant` need no permission entry (every role reads). The admin address and name are checked by the operator rules in `operators/operator-input.ts` (same pattern as the contract); a blank tenant name is 422 `invalid_format`.
- T15 fix round: mutation results, one run each at `createTenant`: deleting `lockOperatorCaller` fails both caller-changed tests (2 of 11); replacing `insertEmailDomainIfFree` with a plain insert fails "is 409 domain_taken" (raw 23505) and the domain race test (2 of 11); returning instead of throwing at `if (!made)` fails "is 409 email_taken" and the address race test (2 of 11). The new 422 check on another tenant's domain, removed, fails its two cases and the route shape test; dropping the `watheeq_admin_id` write fails the Tenant view tests.
- T15 fix round: `parseOperatorInput` now takes the operation that holds the name (default `inviteOperator`) and returns every invalid field; `createTenant` passes `createTenant` and `adminName`. Operator contract 0.3.0 (field code `domain_not_registered`) and 0.3.1 (`adminInvite` wording).
- T16: `listTenants`, `getTenant`, and `renameTenant` are live (operator contract 0.4.0, see the T17 note). `organization/tenant-view.ts` now builds views for a whole page (`buildTenantViews`, four queries over the page's IDs, no per-tenant query); `getTenantView` is one tenant through it. Reading needs no permission entry (every role reads, FR-O1.6); `renameTenant` uses `manage_tenants` (Owner, Support), which FR-O1.6 does not name for a rename, so the plan's default stands. Refusals: 403, 422, then 404 from the locked tenant row. A rename to the same name (after trimming) is 200 and writes nothing. `renameTenant` locks the operator row, then the tenant row `FOR NO KEY UPDATE`, and reads the "from" name on it; two racing renames record a true chain. Mutations, one run each (three runs for the tenant lock): without `forNoKeyUpdate` the race test failed 3 of 3; without `lockOperatorCaller` the two caller-change tests failed. Deferred: index `tenants (created_at, id)` when the tenant list is slow (it scans and sorts today); `users (tenant_id, status)` when the counts are slow.
- T17: `resendTenantAdminInvite` and `changeTenantAdminInvite` are live (operator contract 0.4.0: one minor step from dev's 0.3.1, because the event action list gained `tenant.admin_invite_resent` and `tenant.admin_invite_changed`, as T11's did; the five operations going live (T16 and T17) fold into it). Both reuse the tenant's invite machinery: `auth` gained `lockInvitedAccount` (the Tenant-Admin's user row, before the link, as `acceptInvite` takes them: `FOR NO KEY UPDATE` for a resend, `FOR UPDATE` when the address moves, since `users.email` is a unique column; `test/lock-strength.test.ts` lists it) and `reissueInvitation` (moves the address when asked, then `issueInvitation` replaces the one live link); `organization/commands/lock-tenant-admin-invite.ts` finds the account in `tenants.watheeq_admin_id` (404 when none, erased, or deactivated; then 409 `invite_accepted` on the locked row). Operator events `tenant.admin_invite_resent` and `tenant.admin_invite_changed` (`targetType` `user`, no data keys) are added to the contract's action list, as T11's were; the tenant events are `user.invited` again and `user.invite_changed` `{ userId }`, `actorKind` `watheeq`.
- T17 plan mismatch: the old link answers 400 `token_invalid` on `POST /auth/accept-invite` (the tenant contract's dead-link answer, which the operator contract already said), not 404.
- T17: an address on another tenant's registered domain is 422 `domain_not_registered` on `adminEmail`, as at `createTenant` (contract 0.4.1). A schema break (bad email format) is 422 before 403 and the rest, as for every body in this API. Changing to the address the person already has is a resend and writes the resend's events (contract 0.4.2). `reissueInvitation` replaces the link unconditionally, so app clock skew cannot fail it.
- T17: the sweep reads the recipient's address when it sends, so an unsent `user_invited` email of a dead link would reach the new address with a link that fails. Both calls now drop the person's unsent invitation emails (`cancelPendingInviteEmails`) before queuing the new one; a sent email stays.
- T17: races, parked before release (both sides held on the invitation row, one call started first and seen waiting, then the other): resend vs accept and change vs accept, in both orders. Accept first: the accept succeeds, the resend and the change are 409 `invite_accepted`. Resend or change first: the old link is dead and the accept is 400 `token_invalid`. Mutation, one run: dropping `.forNoKeyUpdate()` of `lockInvitedUser` fails "accept first" for the resend and for the change (one test each); the "resend first" tests pass either way, since the link replace alone is enough. Change vs change: two changes at once end with one address, one live link, one waiting email; dropping `lockInvitedUser`'s lock does not fail it (the update's own row lock already queues them), dropping `cancelPendingInviteEmails` fails it and the single-email test; dropping the `users_email_key` handling fails "409 email_taken"; dropping the other-tenant domain test fails the domain test.
- T17: `contract.test.ts` no longer names a planned operation: it marks one on a copy of `operator.yaml`, so it holds once every operation is live. `test/support/tenant-admin-invite.ts` makes an invited tenant through `createTenant`.
- T17 fix round: mutation results, one run each: deleting `lockOperatorCaller` fails the two caller-changed tests of the resend (2 of 10) and of the change (2 of 13); with the early `requireOperatorPermission` removed, the new Billing-actor-over-Owner-row case fails (1 of 11 resend, 1 of 14 change); removing `cancelPendingInviteEmails` from the resend fails "drops the unsent email of the dead link" and the Mailpit "resend before the first email is sent" (2 of 13), and from the change fails the Mailpit "change before the first send"; reading the Tenant-Admin unlocked in each command fails that command's "accept first" test (1 each); dropping the erased check or the deactivated check of `lockTenantAdminInvite` fails the matching case in both commands (2 each); removing the same-address branch fails its test; without `replaceNewer` the clock-skew test fails. `listTenants`: dropping the tenant match in `countOf` fails the mixed-page test; dropping the ID from the cursor fails the tie test. Also: the commit that made `lockInvitedUser` `FOR UPDATE` failed `lock-strength.test.ts` until the next commit listed it.

- T18: `test/operator-no-content.test.ts` walks all 17 operations of `operator.yaml` once as an Owner (none is planned; the test fails if one is).
  Every seeded value starts with one 8-character token, matched without regard to case, so a cut or recased copy is caught.
  It is seeded in requests.requested_* and confirmed_* subject, description and urgent reason, rejection_reason, messages.body (thread, internal note, question), and attachments.filename.
  Before the walk, each of those columns is checked one by one to hold the token (the confirmed_* columns must hold the triage edit's text, since a request starts with them copied from requested_*).
  It checks every reply body and headers, and the new rows of `operator_events`, `operator_outbox_emails`, `outbox_emails`, and `audit_events`.
  Rendered emails are not checked, only the outbox rows they are rendered from.
  Mutation, one run each: putting the latest request subject in `getTenant`'s `name`, cut to its first 20 characters, fails "getTenant > no reply holds request content" (1 of 42); the same upper-cased fails it too (1 of 42); skipping the triage edit fails the seeded-column check for `requests.confirmed_subject`.
  The three public operations are called without a session cookie; `operatorLogin` signs the Owner in and `operatorLogout` is last.

## Retro (2026-12-21)

### Exit criteria

- Demo: met. `test/demo/phase-10.test.ts` runs every step against a listening server at full password cost, in CI.
  It runs `src/scripts/create-owner.ts` directly instead of `pnpm operator:create-owner`; the pnpm script only adds the `.env` file, so the behaviour is the same.
- Lock order: met, with two listed exceptions instead of one.
  `test/lock-order.test.ts` found `reassignRequest` during T1; both exceptions carry a written reason in the test.
- Hosts answer apart, including preflight and unknown hosts: met.
- Sign-in with no code, a wrong code, or a used code is refused, and an idle session is refused: met.
- Each side refuses the other's credentials (FR-O0.1): met at the retro.
  Operator sign-in refusing a tenant user was tested in T10; tenant sign-in refusing an operator had no test until `src/auth/routes.test.ts` "refuses an operator's email and password exactly as an unknown account", added in this retro.
  No mutation applies: tenant sign-in reads only `users`, and letting it pass would need a new operator path, not a removed guard.
- Role table cell by cell (FR-O1.6): met, `test/operator-permissions.test.ts`.
- Operator record complete and append-only: met, `test/operator-record-writer.test.ts` and `test/operator-events-schema.test.ts`.
- Last active Owner, including two Owners acting on each other at once: met.
- No request content for operators: met, `test/operator-no-content.test.ts`.
- Contract-valid replies: met.

### Changes versus plan

- Slices B, C and E each went past 40 files and were cut into B1 and B2, C1 and C2, and E1, E2 and E3.
  E was cut after it was built, which cost three merges with conflicts and settling two rules across E2 and E3 (another tenant's domain, a change to the same address).
- T2's `actorKind` moved to T14 (Q5), so the tenant contract changed only with the code that sends it.
- The e2e profile reaches the API as `localhost` and also publishes `[::1]` (Q7).
- `adminInvite` keys on `tenants.watheeq_admin_id` (migration 0036) instead of the oldest Tenant-Admin, found by E2's review.
- The operator contract went 0.1.0 to 0.4.3; three of its steps were minor (0.2.0 events, 0.3.0 field code, 0.4.0 event actions).

### Decisions taken during the build

- Operator events `operator.enrolled`, `operator.relinked`, `operator.signed_in`, `operator.signed_out` are recorded (contract 0.2.0).
- An Owner resetting their own factor is 409 `invalid_transition`; a dead operator link is 400 `token_invalid`.
- A caller deactivated mid-command gets 401, one demoted gets 403.
- Operator emails are in Arabic and English.
- `user.invite_changed` stores the person's ID only.
- A Tenant-Admin address on another tenant's domain is 422 `domain_not_registered` at create and at change.
- A change of the invite to the address the person already has is a resend.

### What the build taught us

- The plan's contract arithmetic counted an added event action or field code as a patch twice.
  It was reasonable to read "one patch per operation going live" as covering what rides with it; the signal was a new enum value in the diff.
  codebase.md section 9 now says such additions are minor and need a handoff.
- Slice estimates near 30 files missed by about a third each time, because every command brings its own test file and often a route test.
- A shared guard (an `ON CONFLICT` clause in a shared insert) is proven only by a mutation at each caller; codebase.md section 8 already said so, and the reviews held to it.
- Node's `fetch` drops a custom `Host` header; tests on the operator host go through `node:http` (`requestOnHost`), as codebase.md section 8 now records.

### Promoted lessons (global, applied with the owner's yes)

- `~/agentic/scripts/check-commits.sh <base>` checks every commit alone in a clean worktree; the delivery skill runs it before each push.
  Why: a commit that did not pass alone happened twice (C1's hook-refused commit, `e7314d4` without its allow-list entry).
- The task skill and the implementer agent record each guard's mutation result in the plan's notes before ticking.
  Why: slices D, E1, E2 and E3 each reached review with a guard never proven at its caller.
- The planner agent and the phase skill estimate a slice as source files, plus one test file per command or query, plus docs and contracts, and cut near 30 before building.

### Issues

- From the frontend: none newer than #41.
- Opened: watheeq-front #68 (tenant contract 0.19.0, `actorKind`) and watheeq-front #69 (operator contract 0.1.0 to 0.4.3, all operations live); #67 (operator contract 0.1.0) earlier in the phase.
- Closed: none; the handoffs are for the frontend to close.

### Carry-overs

- Next phase: an operator in the e2e profile with a fixed authenticator secret, once the frontend starts operator screens (its trigger, likely now; asked in watheeq-front #69).
- Later, each with its trigger above: the unnamed T8 failure, failure IDs made in one millisecond by two connections, the unproven `ORDER BY id` in the operator row locks, and every item under Deferred hardening.
- Most likely to repeat: a guard ticked without its mutation proof; the task skill's record-before-tick step is the check.
