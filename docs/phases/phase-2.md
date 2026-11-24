# Phase 2 - Triage decision (backend)

Inputs: [roadmap.md](../roadmap.md) phase 2, [design.md](../design.md), [codebase.md](../codebase.md), [decisions/](../decisions/), [phase-1.md](phase-1.md) retro, contract [openapi.yaml](../../contracts/openapi.yaml) v0.3 at `afa7fe4`.
Status: planned and confirmed by the owner 2026-11-23, including decisions D1 to D4 and the slices.

## Goal

The GC accepts a request with a handler, edits it, or rejects it, and an accepted request gets its SLA deadline.
A user who forgot their password resets it by email.
Before any of that, the repo gets a CI pipeline, so every task in this phase has a shared pass or fail verdict.

## Exit criteria for this side

- Demo, run by `test/demo/phase-2.test.ts` against a listening server with the clock pinned: the GC downgrades the phase 1 demo request to normal, accepts it for a handler, and the handler's `GET /requests/{id}` shows `clock.kind: sla` with a deadline 5 working days (2700 working minutes) after acceptance, while the requester's shows the handler's name and `clock: null`.
- Demo, same file: the reset link read from Mailpit sets a new password once, the second use is 400 `token_invalid`, and a session opened before the reset is 401 after it.
- Rule: a handler, a section manager, an IT-Admin, and a Tenant-Admin are refused accept, edit, and reject (404, since a triage request is invisible to them); the requester of the request gets 403.
- Rule: accept without a handler fails schema validation, and accept with someone who cannot work requests is 422 `handler_not_eligible`.
- Rule: changing the SLA policy row after acceptance leaves that request's deadline unchanged (FR-1.5).
- Rule: every phase 2 endpoint refuses another tenant's IDs and sessions, and every phase 2 response in the tests validates against the contract.
- Infra: a PR into `dev` runs `pnpm check` in CI against the local stack; nothing merges while it is red (a rule, not enforced: branch protection needs GitHub Pro on a private repo).

## Issues from the other side

No issues are open on this repo newer than `last_issue_seen: frontend=1`; the highest number here is #3, our own PR.
Our handoffs on the frontend repo, #1 to #6, are still open on their side, and the ask to confirm translation keys against `FieldErrorCode` has no answer yet.
T4 repeats that ask in its handoff, because phase 2 adds a field code.

## Decisions taken in this plan (confirmed 2026-11-23)

- **D1. Raw tokens in the outbox.** Today a verification link, token included, sits in `outbox_emails.link_path` until the email is sent, then is cleared.
  Password reset adds a token that takes over any account, including the GC's, so the phase 1 retro asked to decide this first.
  (a) Keep it: the token rests only while the email is pending, normally under a minute, and dies at its 60-minute expiry; anyone who can read that table can already read every request.
  (b) Mint at send time: the outbox row holds only the event, and the sweep creates the token, stores its hash, and sends; no working token ever rests in the database, but the sweep then calls into `auth`, and a retry after an ambiguous SMTP failure kills the first link.
  **Decided: (a)**, keep the token in the outbox until sent, because (b) adds a cross-feature call and a new failure mode to close a window that only an attacker who already has the database can use.
- **D2. The handler's name in the "accepted" email.** FR-4.11 says the email names the handler; NFR-2 says an email holds only the reference, the event, and a link.
  **Decided: NFR-2 wins**, so the email says "request 2026-0042 was accepted" with a link, and the name is on the page behind it; who handles an investigation is itself sensitive when an email is forwarded.
  The PRD line of FR-4.11 is rewritten to match at the retro.
- **D3. Who appears in the handler picker.** The roadmap names `GET /users` filtered by role, but `role=handler` leaves out the GC, who may assign to themselves (FR-4.8), and section managers, who also work requests.
  (a) Add a filter `assignable=true` to `listUsers`: active users holding `request.work`, decided on the server from the permission map.
  (b) The frontend calls `role=handler` and adds the GC and section managers itself.
  **Decided: (a)**, an `assignable=true` filter, because FR-R2 checks permissions, never role names, and (b) copies that rule into the frontend, where it drifts the day a role changes.
- **D4. Pull `markNotificationRead` into this phase.** The roadmap gives it to phase 6, but phase 2 creates the first notification and `listNotifications` returns `unreadCount`.
  Without it the handler's unread badge cannot go down for four phases.
  **Decided: pulled into phase 2**; it is one small endpoint on a table this phase creates.

## Defaults taken in this plan (override any of them)

- A triage edit does not require an attachment when the GC changes the type to contract_review; the GC cannot attach files, and refusing would force a reject and resubmit.
  The urgent reason rule still applies: urgent needs a reason, normal carries none.
- A triage edit never changes the notice clock, which keeps the requested priority (FR-4.7); the SLA at acceptance uses the confirmed type and priority (FR-4.6).
- One SLA working day is 540 working minutes, the NFR-7 rule from phase 1, now moved from the test data into `core`.
- A rejected request shows `clock: null`; an open one shows the SLA clock; a waiting one keeps the notice clock.
- Reset requests are limited to 3 per email per hour, like verification resends, and the reply is 202 either way (FR-8.2).
- A reset request for a pending account sends a fresh verification link instead, counted in the same limit; a deactivated account gets nothing.
- A confirmed reset ends every session of the user (FR-8.3) and clears that account's login failures, so a locked-out person who proves their email can sign in.

## Tasks

- [x] T1 CI pipeline - done when: a GitHub Actions workflow on every PR into `dev` installs Node 24 and pnpm, starts the stack with `docker compose up -d --wait`, writes `.env` from `.env.example`, and runs `pnpm check`; the check is advisory, since branch protection needs GitHub Pro on a private repo (decided 2026-11-23: stay free), so "merge only on green" is written into `/ship` instead / test: a throwaway PR with one failing test shows a red check, then the fix turns it green / learn: yes / owner: me / needs: none
- [x] T2 Unit and integration test projects - done when: vitest has a `unit` project for `src/core/**` with no global setup and an `integration` project for everything else; codebase.md section 8 loses its known-gap line; CLAUDE.md links codebase.md (the last open scaffold item) / test: with the stack down, `pnpm vitest run --project unit` passes; `pnpm check` with the stack up runs the same test count as before / learn: no / owner: claude / needs: T1
- [x] T3 Flaky run investigation - done when: full runs loop with complete logs kept (vitest output, Postgres log, container stats) until the timeout or worker SIGKILL reproduces, and the cause is stated in one sentence and fixed with a test that fails before; if 200 runs pass without a repro, the logging loop is committed as a script and the count goes into the notes / test: 100 consecutive green full runs after the fix / learn: yes / owner: claude / needs: T2, runs alongside T4 to T15
- [x] T4 Contract v0.4 and handoff - done when: `handler_not_eligible` is a `FieldErrorCode`; `listUsers` has `assignable` (D3) and states which permissions may call it; the reset request states its 3 per hour limit; the triage edit states its rules (urgent reason, no attachment rule, notice unchanged); rejection states that `closedAt` and `clock` stay null; `contract_sha` is updated; a `handoff` issue is open on the frontend repo / test: `pnpm --package=@redocly/cli dlx redocly lint contracts/openapi.yaml` reports no errors / learn: no / owner: claude / needs: none
- [x] T5 SLA clock reading - done when: `core` converts SLA days to working minutes (days times 540; the existing `workingDaysToMinutes` multiplies by the normal day length, which is 540 for 08:00 to 17:00 and follows the IT-Admin's hours, decided 2026-11-24); `requestClock` returns the SLA clock from `accepted_at` and `sla_minutes` for an open request and `null` for a rejected one, instead of throwing / test: unit tests for an urgent contract_review accepted on a Sunday at 10:00, one accepted the day before Ramadan, and a rejected request / learn: no / owner: claude / needs: none
- [x] T6 Row lock and triage policies - done when: `findVisibleRequestForUpdate` in `requests/visibility.ts` reads through the visibility builder with `FOR UPDATE`; `canAccept`, `canReject`, and `canEdit` exist in `requests/core/policies.ts` (`request.triage` and state `waiting_triage`) but are registered in `ACTION_POLICIES` only by the task that adds their route / test: a policy table test over every role and state; a second transaction locking the same request waits until the first commits; another tenant's ID finds nothing / learn: yes / owner: claude / needs: none
- [x] T7 List users - done when: `GET /users` in `src/users/` filters by role, status, `q`, and `assignable`, pages with a keyset cursor, and is refused to callers without `team.manage`, `users.status`, or `roles.manage_admin` / test: the GC's `assignable=true` lists the two handlers and the GC, not the requester; a requester gets 403; the response validates; a cross-tenant case / learn: no / owner: claude / needs: T4
- [x] T8 Notifications and request emails - done when: a migration adds `notifications` (per user, `kind`, request link, `read_at`) and gives `outbox_emails` a nullable request link and the templates `request_accepted`, `request_rejected`, and `reset_password`; `notifications/commands/notify-user.ts` writes in the caller's transaction; the sweep reads the reference when it sends, like the address; `pnpm db:types` is rerun / test: the sweep sends `request_accepted` with the reference read at send time; a template test fails if any template takes more than the reference and a link (NFR-2) / learn: no / owner: claude / needs: T4
- [x] T9 Edit in triage - done when: `requests/commands/edit-request-in-triage.ts` locks the request, checks `canEdit`, writes the confirmed values (a new type resets the stage pointer to that type's current definition at `new`), keeps every `requested_*` value, and appends `request.edited`; the route returns `getRequestDetail`; `edit` enters `ACTION_POLICIES` / test: one integration test per outcome, each refusal leaving no change; after a downgrade the detail shows requested urgent and confirmed normal; the notice deadline does not move / learn: no / owner: claude / needs: T6
- [x] T10a Accept schema and snapshot - done when: a migration adds `accepted_at` and `sla_minutes` with a check that an open request has a handler, `accepted_at`, and `sla_minutes`, and a waiting one has none of them; `requests/queries.ts` has the query that finds an assignable user (active, holding a role with `request.work`) and the query that reads the SLA policy for a confirmed type and priority; `pnpm db:types` is rerun / test: the database refuses an open request missing any of the three; the assignable query finds a handler and the GC, not a requester, a deactivated handler, or another tenant's handler / learn: no / owner: claude / needs: T5, T7
- [x] T10b Accept command - done when: `requests/commands/accept-request.ts` follows codebase.md section 2: in one transaction it locks the request, checks `canAccept`, refuses a handler who is not assignable with `handler_not_eligible`, snapshots `sla_minutes` from the confirmed type and priority, sets `handler_id`, `accepted_at`, state `open`, and stage `assigned`, and writes the audit event, the `assigned` notification, and the `request_accepted` email; the route returns `getRequestDetail`; `accept` enters `ACTION_POLICIES` / test: one integration test per outcome; two accepts at the same instant give one 200 and one 409 `not_in_triage`; the GC can assign to themselves; updating the SLA policy row afterwards leaves the deadline unchanged / learn: yes / owner: me / needs: T8, T9, T10a
- [x] T11 Reject with a reason - done when: `requests/commands/reject-request.ts` locks, checks `canReject`, sets state `rejected` with the trimmed reason and its time, writes the audit event and the `request_rejected` email; a migration holds "rejected has a reason, nothing else does"; the requester sees the reason, and `queue=rejected` lists it / test: one integration test per outcome; a whitespace-only reason is 422 with the field code `required`, as blank text is at submission; accepting after rejecting is 409 `not_in_triage` / learn: no / owner: claude / needs: T10b
- [x] T12 Read notifications - done when: `GET /notifications` lists the caller's own notifications newest first with `unreadOnly`, `unreadCount`, and a keyset cursor; `POST /notifications/{id}/read` marks one as read, 404 for anyone else's (D4) / test: the handler sees the `assigned` notification after T10b's accept and the count drops after marking it; another user's notification ID is 404; responses validate; cross-tenant cases / learn: no / owner: claude / needs: T10b
- [x] T13 Password reset request - done when: `auth/commands/request-password-reset.ts` stores a hashed single-use token valid 60 minutes, replacing any earlier one, and writes the `reset_password` email; a pending account gets a fresh verification link instead; the reply is 202 for any email; the fourth call in an hour is 429 with `Retry-After` / test: one integration test per account state; the replies for a registered and an unknown email are identical / learn: no / owner: claude / needs: T8
- [x] T14 Password reset confirm - done when: `auth/commands/confirm-password-reset.ts` checks the token and the password rules, sets the new hash, deletes the token, every session of the user, and their login failures, all in one transaction, and the route answers 204 / test: the link works once; a token older than 60 minutes by the pinned clock is 400 `token_invalid`; a session opened before the reset is 401 after it; a common password is 422 and leaves the token usable / learn: yes / owner: claude / needs: T13
- [x] T15 Phase demo - done when: `test/demo/phase-2.test.ts` runs both exit demos end to end against a listening server with the clock pinned, reading emails from Mailpit, as part of `pnpm check`; `NOT_BUILT` no longer holds any phase 2 operation / test: the demo passes in CI, and you run it once yourself / learn: no / owner: claude / needs: T11, T12, T14

## Slices (confirmed 2026-11-23)

Each slice is one branch and one PR into `dev`, reviewed as a whole.
Why smaller than phase 1: its slice B held 14 tasks, and its one review found a must-fix after the contract was handed off, which made the fix a breaking change for the frontend.

| Slice | Branch | Tasks | Ends in |
|---|---|---|---|
| A. CI | `feat/phase-2a-ci` | T1, T2 | CI blocks red PRs into `dev`; unit tests run with the stack down |
| B. Triage | `feat/phase-2b-triage` | T4 to T12 | The triage screen works end to end: picker, edit, accept, reject, notifications |
| C. Reset and demo | `feat/phase-2c-reset` | T13 to T15 | Password reset works and the phase 2 demo runs in CI |
| T3 alone | `fix/flaky-runs` | T3 | The flaky cause is fixed, or the logging loop is committed after 200 runs |

- Slice A merges first, so CI judges every later slice.
- Slice B stays whole so the frontend switches the triage screen once; instead, T4 is reviewed on its own before its handoff issue is opened, because the contract is the expensive thing to get wrong.
- T3 merges whenever it ends, since nothing waits on it.
- T10 was split into T10a (schema and queries) and T10b (the command), so the owner's sitting goes on the transaction and the race, not on columns.

## Endpoints this phase delivers, in order

The frontend can mock them all; the order is for its switch to the real API, starting with what the triage screen needs.
1. `GET /users` with `assignable` (T7), because the accept dialog's handler picker needs it first.
2. `POST /requests/{id}/edit` (T9).
3. `POST /requests/{id}/accept` (T10b).
4. `POST /requests/{id}/reject` (T11).
5. `GET /notifications`, `POST /notifications/{id}/read` (T12).
6. `POST /auth/password-reset/request`, `/auth/password-reset/confirm` (T13, T14), independent of the rest.

## Why the slices fall where they do

- CI comes first by the owner's decision, so the flaky-run investigation and every later task are judged by the same machine, not by whoever ran the suite last.
- The vitest split (T2) comes before the flaky investigation (T3), because it changes what a full run is, and the investigation should measure the run we keep.
- The row lock and policies (T6) are apart from the commands, because all three triage commands share them and the lock's waiting test deserves its own commit.
- Edit (T9) comes before accept (T10b), because it is the simplest command that changes a request, so the lock, policy, audit, and reply pattern is settled before accept piles five writes on top.
- Notifications and request emails (T8) are their own task, because accept would otherwise carry two migrations and two features in one sitting.
- Password reset sits last because no triage task needs it and nothing in it needs triage; it can move up if the frontend asks for it first.

## Concepts hidden in the tasks

- T1: CI as the shared verdict, and service containers, which give a throwaway machine the same Postgres, Mailpit, and S3 store you run locally.
- T3: diagnosing nondeterminism, where the first job is to make the failure happen on demand with enough logs to see it.
- T6: `SELECT ... FOR UPDATE`, which makes the second of two simultaneous actions wait and then see the first one's result instead of overwriting it.
- T10b: a transaction as the unit of an action, where the state change, the audit event, the notification, and the email all commit together or not at all.
- T10b: snapshotting, which copies a setting onto the record at the moment it applies, so a later policy change cannot rewrite a promise already made (FR-1.5).
- T14: why a password reset ends every session: a reset is usually the reaction to someone else having the password.

## Tasks you write with me reviewing

- T1, because CI is infrastructure you tend to avoid, and from now on it decides whether your code merges, so you should be able to read and fix it.
- T10b, because accept is the worked example of codebase.md section 2, and every later command (move, approve, close, reassign) copies its shape.

## Where the two sides will most likely disagree

The handler picker (D3).
If the frontend builds it on `role=handler`, the GC can never assign to themselves, and nobody notices until the first time they try.
Check early: T4's handoff names `assignable=true` as the only supported way to fill the picker, and asks the frontend to confirm before T7 ships.
The second spot is the edit body: the contract says every field is sent, and a frontend that sends only the changed fields gets 422 on every edit.

## Risks

- Phase size: the roadmap sized this phase S, but it now carries three infrastructure tasks from the phase 1 retro (T1 to T3) and one endpoint pulled from phase 6 (D4).
  If it runs long, T3 is the task to stop at its 200-run limit, since it blocks nothing.
- T3 is open-ended by nature; the 200-run limit keeps it from eating the phase, at the cost of possibly closing it without a cause.
- CI minutes on a private repo are limited per month; one full run takes about 2 minutes 40 seconds (T1, 2026-11-23), and a loop like T3 must run locally, never in CI.
- FR-4.11 and NFR-2 disagree (D2); whichever way it goes, the PRD must be corrected so the next reader does not reopen it.
- Two accepts at once is the first real race in the product; the T10b concurrency test is the only proof the lock holds, so its mutation check (remove the lock, see the test fail) is part of the review.

## Retro (2026-11-24)

### Exit criteria

- Triage demo (downgrade, accept, handler sees the SLA due 2026-11-15, requester sees the handler and no clock): met, `test/demo/phase-2.test.ts`, green in CI on #10 and run by the owner.
- Reset demo (link works once, second use 400 `token_invalid`, earlier session 401): met, same file.
- Handler, section manager, IT-Admin, and Tenant-Admin get 404 on accept, edit, and reject, and the requester 403: met.
  The reject tests lacked the section manager and IT-Admin cases; they were added at the retro.
- Accept without a handler fails schema validation, and an ineligible handler is 422 `handler_not_eligible`: met, route tests.
- A later SLA policy change leaves an accepted request's deadline unchanged (FR-1.5): met, `accept-request.test.ts`.
- Every phase 2 endpoint refuses other tenants, and every reply validates against the contract: met, the cross-tenant sweep and the route tests.
- CI runs `pnpm check` on every PR into `dev`: met; advisory, since branch protection needs GitHub Pro.

### Changes versus plan

- T3 found three causes instead of one: Postgres as PID 1 restarting on an orphaned healthcheck (`init: true`), a leftover upload failing every later run (scoped to the test's tenant), and VS Code's zero realtime limit getting workers SIGKILLed (tests run outside VS Code).
- Contract v0.4.1 (#10 on the frontend) was added: a triage edit cannot make a request an investigation.
- T13 needed a follow-up: the hourly reset limit was kept per tenant, so the 429 told who has an account; migration 0014 counts by email alone.
- The slice C review added three fixes: a login whose password check overlapped a reset could still open a session, dead tokens cost a full scrypt, and rate-limit clean-ups made unrelated callers wait.
- Small additions: the tree test reporter (#8) and the demo server harness shared by both demos.

### Decisions

- D2 is applied: PRD FR-4.11 now says the email names only the reference and the event.
- The reset timing difference is an accepted risk, recorded under PRD FR-8.2.
- codebase.md section 7 gains two concurrency rules: re-check inside the write after a slow step, and `SKIP LOCKED` for shared clean-ups.
- design.md names the tenant-less rate-limit tables as the exception to "every table carries `tenant_id`".
- The roadmap moves `POST /notifications/{id}/read` from phase 6 to phase 2, where D4 built it.
- Dropped unless they recur: the login tests timing out under load, and the one full run where 23 files timed out at once.

### Carry-overs

- Phase 3: move the keyset cursor code, now in three list endpoints, into `platform/http` when history and messages add the fourth.
- Phase 3: open the "is live" handoff when each endpoint's task is ticked; three of six endpoint groups in this phase got theirs only at the retro.
- Phase 3: the owner writes the tests for one command (`moveRequestStage`) before its code, with Claude reviewing.
- Phase 9: `findAssignableUser` reads the user row `FOR SHARE`, and deactivate, role removal, and erasure lock it `FOR UPDATE` first.
- First deployment: from then on, a migration that removes a column waits one release (expand, then contract).

### Issues

- Opened: frontend #11, the "is live" handoff for the triage edit, notifications, and password reset.
- Open on the frontend, theirs to close: our handoffs #1 to #11, none answered yet.
- No issues from the frontend on this repo; nothing to close.
