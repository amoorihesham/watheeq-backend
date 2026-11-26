# Phase 5 - Log on behalf and reassign (backend)

Inputs: [roadmap.md](../roadmap.md) phase 5, [prd.md](../prd.md) J3, FR-3.1 to FR-3.7, FR-4.9, FR-4.10, FR-R10, FR-R11, NFR-2, [design.md](../design.md), [codebase.md](../codebase.md), [decisions/](../decisions/), [phase-4.md](phase-4.md) retro, [phase-1.md](phase-1.md) (sign-up completing a prepared account was pushed here), contract [openapi.yaml](../../contracts/openapi.yaml) v0.6.1 at `0c5bc40`.
Status: draft, waiting for the owner's answers to Q1 to Q4.

## Goal

Legal logs a request that arrived by email, WhatsApp, a call, or internal correspondence, for a requester who may not have an account yet.
That person is invited, completes the account, and finds the request in their list.
The GC moves open work to another handler without restarting or changing its clock, and the previous handler loses access at once.

## Exit criteria for this side

- Demo, run by `test/demo/phase-5.test.ts` against a listening server with the clock pinned: a handler logs a contract_review for a new address on the seeded domain with channel `whatsapp`; the person reads the `request_logged` email from Mailpit, accepts the invite, logs in, and finds the request in `GET /requests?queue=mine`.
- Demo, same file: the GC logs an investigation; a handler who is not assigned gets `404` on it and does not see it in any list or count.
- Rule: a handler logging an investigation is refused (403), and so is a handler setting `acceptNow`.
- Rule: after reassignment the old handler gets `404` on the request and on its messages and history, and `deadlineAt` is unchanged to the minute, including on a paused request and one in Approval.
- Rule: a handler who logged a request does not see it afterwards unless assigned to it (FR-R10).
- Rule: every phase 5 endpoint refuses another tenant's IDs and sessions, every phase 5 reply in the tests validates against the contract, and the internal note guard covers reassignment.
- Carry-over: sign-up on a prepared account's address completes that account, and its requests are already in the list (phase 1, FR-3.4 check).

## Issues from the other side

Sync result: no issues on this repo newer than `last_issue_seen: frontend=1`; nothing to add or defer.
Our handoffs #23 to #27 on the frontend remain open and unanswered.

## Open questions

Each one shapes the system; the owner writes the resolution under each.

- **Q1. What `POST /requests` returns when the caller cannot see what they created.**
  The contract answers 201 with `RequestDetail`, but FR-R10 says a handler who logs a request does not see it unless assigned, so the handler would receive a detail whose `GET` is 404.
  (a) 201 answers `RequestCreated: { id, reference }` for every caller; a caller who may see it then reads it with `GET /requests/{id}`.
  This teaches that a reply must not grant more than a read would: the create endpoint is not a side door around visibility.
  (b) 201 keeps `RequestDetail` for every caller, as a one-time receipt of what the logger typed.
  This teaches the cost of a reply that points at something the caller cannot open: the frontend links to it and gets 404.
  **Recommended: (a)**; one shape for every caller fits the "no shape exceptions" rule, and nothing in it leaks; it is a breaking change to the requester's submit screen, so v0.7.0 and a handoff call it out.
  Touches T1, T4.
  Resolution:
- **Q2. Invite links: how long they live and how many are live.**
  A prepared account gets a link in each `request_logged` email, and legal may log several requests for the same person before they act.
  (a) One live invite per account, valid 7 days; each new logging replaces it, so only the newest email's link works, and sign-up stays the fallback for an expired link.
  This teaches keeping one live secret per purpose, like the verification link, so an old email in a forwarded thread cannot open the account.
  (b) Every link lives its own 7 days, several at once.
  This teaches the trade the other way: fewer dead links for the person, more live secrets that each complete the account.
  **Recommended: (a)**; it mirrors `email_verifications`, which already works, and the cost (an older link says "expired, sign up instead") is small.
  Touches T1, T2, T4, T6.
  Resolution:
- **Q3. Is the old handler told when work is taken away?**
  FR-4.10 removes their access at once, so a request disappears from their list with no explanation.
  (a) A new in-app notification kind `unassigned` to the previous handler, no email, with `requestId` and `reference` only, like every kind.
  This teaches that a silent change to someone's workload reads as a bug to them.
  (b) No notification; the GC tells them.
  This teaches keeping the notification list to things a person can act on, since they can no longer open the request.
  **Recommended: (a)**; the reference is something they already knew, and it saves a support question per reassignment.
  Touches T1, T2, T8.
  Resolution:
- **Q4. Capturing the FR-7.3 fact now.**
  FR-7.3 (phase 6) reports the share of logged requests whose requester already had an active account, and nothing stored today can tell that later: `users` has no activation date and the status changes.
  (a) `requests.requester_had_account` (boolean, null for self-submitted) written at logging, and the same value in `request.logged` audit data.
  This teaches that some facts are only cheap at the moment they happen; a report cannot be backfilled from data that was never kept.
  (b) Leave it to phase 6.
  This teaches keeping a phase to its roadmap line, at the price of phase 5's logged requests never counting in the figure.
  **Recommended: (a)**; it is one column and one check, and the pilot's passwordless trigger (prd.md section 6) is measured with this figure.
  Touches T1, T2, T4.
  Resolution:

## Defaults taken in this plan (override any of them)

- Resolving `onBehalfOf.email`: an account of this tenant that is active, pending verification, invited, or prepared is the requester, and its name is never overwritten; no account and a registered domain creates a prepared account with the requester role (`onBehalfOf.name` then required, 422 `required`); no account on an unregistered domain is 422 `domain_not_registered` on `onBehalfOf.email`.
- A deactivated or erased account, an account in another tenant, an account with no `request.submit` (an IT-Admin or Tenant-Admin only), and the caller's own email are each 422 `requester_not_eligible`, one code for all, so the field never reveals that an address is held by another tenant.
- Refusal order for create (D2, nothing to 404 or 409 on): 403 first (no `request.log_on_behalf`, a handler logging an investigation, a non-GC setting `acceptNow`), then 422.
- `acceptNow` follows accept's rules: the handler must be eligible and not the requester (422 `handler_not_eligible`); the request is created open at the `assigned` stage with the notice clock ended at the same instant; audit writes `request.logged` then `request.accepted` at one instant; the handler gets `assigned` in-app; the requester gets one email, `request_logged`, not a second `request_accepted`.
- The `request_logged` email holds the reference and one link only (NFR-2): `/requests/{id}` for an account that can log in, `/accept-invite?token=...` for a prepared one.
- Audit: a self-submission still writes `request.submitted`; logging writes `request.logged` with `serviceType`, `priority`, `attachmentIds`, `channel`, `requesterId`, `requesterHadAccount` (Q4).
- Attachments on a logged request are the logger's own uploads, as today.
- Accept-invite: the token is stored hashed and is single use; it sets name, locale, password, status `active`, and email verified, and opens no session (204, then login); a token whose account is no longer prepared is 400 `token_invalid`.
- Sign-up on a prepared address turns the account into `pending_verification` with the usual verify email, and kills its invite, so exactly one path completes it.
- Reassign: GC only (`request.triage`); open requests only, otherwise 409 `invalid_transition`; the new handler must be eligible and not the requester (422 `handler_not_eligible`); the current handler again is 422 `invalid_value` on `handlerId`.
- Reassign changes `handler_id` and nothing else: `accepted_at`, `sla_minutes`, the stage, and any open pause stay; an open question stays open and its answer notifies the new handler.
- Reassign writes `request.reassigned` with `fromHandlerId` and `toHandlerId` (the "record shows both handlers" check), and the new handler gets `assigned` in-app, no email (FR-4.11).
- FR-6.6 (alert a new handler at once when the request is past 70%) moves to phase 6 with the escalations it depends on.

## Mini design

Data (migration 0019, T2):
- `invitations`: tenant, ID, user, `token_hash` (unique), `expires_at`, `used_at`, `created_at`; one row per prepared user (Q2 (a)), replaced on each logging, shaped like `email_verifications`.
- `requests.requester_had_account` boolean, with a check that it is null exactly when `logged_by` is null (Q4).
- `email_template` gains `request_logged`; the notification kind gains `unassigned` (Q3).
- Reassign needs no new column: the existing check that ties `handler_id` to `accepted_at` already stops a reassign from un-accepting a request.

Contract (v0.7.0, T1):
- `createRequest`: the logging rules and refusal codes above, `RequestCreated` as the 201 body (Q1), a `handlerLogsFromWhatsapp` and a `gcLogsAndAccepts` example, and the email.
- `acceptInvite`: prepared accounts, 7-day single-use link, replaced by newer loggings, and how it relates to sign-up.
- `signup`: the prepared-account wording made exact.
- `reassignRequest`: who, which states, refusal codes, the unchanged clock, the notifications, and `request.reassigned`.
- Audit codes `request.logged` and `request.reassigned` with their `data` keys; field code `requester_not_eligible`; notification kind `unassigned`; `reassign` in the `RequestAction` description.

## Tasks

- [ ] T1 Contract v0.7.0 and handoff - done when: every item of the mini design's contract list is in `openapi.yaml`, `contract_sha` in `.product-sync` is updated, and a `handoff` issue is open on the frontend after the owner reviews T1 alone, naming the breaking 201 change / test: `pnpm --package=@redocly/cli dlx redocly lint contracts/openapi.yaml` reports no errors; the contract test suite passes / learn: no / owner: claude / needs: Q1 to Q4
- [ ] T2 Schema - done when: migration 0019 adds `invitations`, `requester_had_account` with its check, `request_logged`, and `unassigned`; `pnpm db:types` is rerun / test: the database refuses a second live invite per user, a duplicate token hash, and `requester_had_account` set on a self-submitted request / learn: no / owner: claude / needs: T1
- [ ] T3 Logging and reassign policies - done when: `canLogOnBehalf` (with the investigation rule), `canAcceptNow`, and `canReassign` exist in `requests/core/policies.ts`, and `reassign` enters `ACTION_POLICIES` only with its route / test: the policy table test lists the allowed combinations by hand for each action against every role, service type, and state / learn: no / owner: claude / needs: T1
- [ ] T4 Log on behalf - done when: `createRequest` resolves `onBehalfOf` by the defaults, creates a prepared account and its invite when needed, stores `channel`, `logged_by`, and `requester_had_account`, queues `request_logged`, writes `request.logged`, and answers per Q1; the phase 1 "403 until phase 5" guard is gone / test: one integration test per resolution outcome and refusal, each refusal leaving no rows; two loggings for the same new address at once create one prepared account and two requests; the logging handler then gets 404 on the request / learn: yes / owner: claude / needs: T2, T3
- [ ] T5 Log and accept in one step (FR-3.7) - done when: `acceptNow` creates the request open and assigned in the same transaction, with accept's handler rules, events, and notification / test: one integration test per outcome; `deadlineAt` equals the one a separate accept at the same instant gives; a handler's `acceptNow` is 403 and leaves no rows / learn: no / owner: claude / needs: T4
- [ ] T6 Accept invite - done when: `POST /auth/accept-invite` checks the hashed token, its expiry, and that the account is still prepared, completes the account, and marks the token used, all under one lock; `acceptInvite` leaves `NOT_BUILT` with a route test and a cross-tenant case / test: you write the integration tests first: success, unknown, expired, used, replaced by a newer logging, and an account that signed up meanwhile are each 400 `token_invalid` with nothing changed; two accepts of one token at once give one 204 and one 400, mutation-checked by removing the lock / learn: yes / owner: me / needs: T4
- [ ] T7 Sign-up completes a prepared account (phase 1 carry-over) - done when: `signup` on a prepared address moves it to `pending_verification`, sends the verify email, and deletes its invite; after verifying, the logged requests are in `mine` / test: an integration test per path; the old invite link is 400 after sign-up; the reply stays 202 and identical to every other sign-up / learn: no / owner: claude / needs: T6
- [ ] T8 Reassign - done when: `reassignRequest` locks the row, checks `canReassign` and the new handler, changes `handler_id` only, writes `request.reassigned`, notifies both handlers (Q3), and answers the detail; `reassignRequest` leaves `NOT_BUILT` with a route test, a cross-tenant case, and the internal note guard's completeness check / test: you write the integration tests first: `deadlineAt` is the same to the minute before and after on a running, a paused, and an in-Approval request; the old handler gets 404 on the request, its messages, and its history; a requester's answer after reassignment notifies the new handler; a reassign racing the old handler's move gives one order and no move by a handler who no longer holds it, mutation-checked by removing the lock / learn: yes / owner: me / needs: T3
- [ ] T9 Visibility proof for logged requests - done when: tests show a GC-logged investigation absent from every list, count, and notification an unassigned handler or section manager can read, and a handler-logged request absent from the logger's lists / test: the new cases in `test/internal-note-guard.test.ts` and `src/requests/visibility.test.ts` fail when the visibility filter is removed / learn: no / owner: claude / needs: T4, T5
- [ ] T10 Phase demo - done when: `test/demo/phase-5.test.ts` runs the exit demos end to end against a listening server with the clock pinned, reading `request_logged` from Mailpit, as part of `pnpm check`; `NOT_BUILT` holds no phase 5 operation / test: the demo passes in CI, and you run it once yourself / learn: no / owner: claude / needs: T7, T8, T9

## Slices

Each slice is one branch and one PR into `dev`, reviewed as a whole.
Why: about 35 files in total, and slices of 15 to 25 files keep each review to one sitting (phase 3 and 4).

| Slice | Branch | Tasks | Ends in |
|---|---|---|---|
| A. Logging | `feat/phase-5a-log-on-behalf` | T1 to T5 | Legal logs a request, with or without an account behind the address, and the GC can log and assign at once |
| B. Invite and reassign | `feat/phase-5b-invite-reassign` | T6 to T10 | The invited person gets in, the GC moves work, and the demo runs |

- T1 is reviewed alone before its handoff issue opens, because the 201 change (Q1) is breaking.
- T8 needs only T3, so it can start while slice A waits on review.

## Endpoints this phase delivers, in order

The frontend can mock them all from T1; the order is for its switch to the real API.
1. `POST /requests` with `onBehalfOf` and the new 201 body (T4), because the requester's submit screen breaks on the new body and the logging screen is the phase's main work.
2. `POST /auth/accept-invite` (T6), the page behind the email link.
3. `POST /requests/{id}/reassign` (T8).
4. `POST /requests` with `acceptNow` (T5) rides on the first, with no new screen beyond a handler picker.

## Why the tasks are sliced where they are

- Logging (T4) and log-and-accept (T5) are apart because T5 reuses accept's rules and is easy to review against them, while T4 carries the account resolution.
- Accept-invite (T6) and sign-up (T7) are apart because both complete the same account, and T7's job is to prove the two paths cannot both succeed.
- Visibility (T9) is its own task because FR-R10 and FR-R11 are about what is absent, which no command test checks.

## Concepts hidden in the tasks

- T4: an insert that two people race on the same unique email, solved with `INSERT ... ON CONFLICT DO NOTHING` and a re-read, so the loser links to the winner's account instead of failing.
- T6: a bearer token, a secret that works for whoever holds it; it is stored hashed so a leaked database row cannot open an account, and used under a row lock so it works once.
- T8: a fact that is computed, not stored: the deadline is derived from `accepted_at`, the SLA minutes, and the pauses, so reassignment keeps the clock by not touching those columns, and the test proves it by comparing before and after.
- T8: access that follows a link, not a history: visibility reads the current `handler_id`, so the old handler's 404 comes for free, and the test is there to keep it that way.

## Tasks you write with me reviewing

- T6, because token handling is the first security code you write end to end: hashing, expiry, single use, and a race where the lock is the only thing standing between one link and two account takeovers.
- T8, because the roadmap's rule "without touching the clock" is a lesson in derived state: you write the before-and-after deadline tests first, then the command, and see that the right change is the smallest one.
- In phase 4 you handed your tasks to Claude; if you do again, the fallback is the phase 3 T12 split: Claude writes the arrange part, you write the test names, the expected values, and the asserts.

## Where the two sides will most likely disagree

The 201 body of `POST /requests` (Q1) and who appears as the requester.
A frontend built on v0.6 reads a full detail from the create reply and may route to it; after v0.7.0 the handler who logs must stay on a "logged as reference X" screen, since the request is not theirs to open.
Check early: T1's handoff includes the handler's 201, the GC's `acceptNow` 201, and the 422 `requester_not_eligible` case, and asks the frontend to confirm before slice A ships.

## Risks

- Cross-tenant leak through the email lookup: email is unique system-wide, so the resolution must answer the same `requester_not_eligible` for another tenant's address, and T4 tests it.
- Account takeover through the invite: a long-lived or reusable link opens someone's account; T6's race and replacement tests are the guard.
- Phase growth: T7 (phase 1 carry-over) and Q4's column are beyond the roadmap line; T7 is required by FR-3.4's check, so if anything goes it is Q4 (b).
- Reassign races: an old handler acting while the GC reassigns is new; the race test must be mutation-checked, since phase 3 showed a race test can pass without the lock.
- Load-related test timeouts from phase 3 remain open; capture the failing file names on any sighting.
