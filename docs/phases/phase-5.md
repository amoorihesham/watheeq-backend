# Phase 5 - Log on behalf and reassign (backend)

Inputs: [roadmap.md](../roadmap.md) phase 5 and section 2, [prd.md](../prd.md) J3, FR-3.1 to FR-3.7, FR-4.9, FR-4.10, FR-7.3, FR-R10, FR-R11, NFR-2, NFR-3, [design.md](../design.md), [codebase.md](../codebase.md), [decisions/](../decisions/) (ADR 0008 and 0012 most), [test-profile.md](../test-profile.md), [phase-4.md](phase-4.md) retro (there is no phase-4.notes.md), [phase-1.md](phase-1.md) (sign-up completing a prepared account was pushed here), contract [openapi.yaml](../../contracts/openapi.yaml) v0.12.0 at `1f3874b`.
Status: approved 2026-11-30; refreshed the same day after PRs #23 to #40 (first written 2026-11-26 against v0.6.1 at `0c5bc40`); the owner resolved Q1, Q2, and Q4 as (a) and Q3 as (a) with the reference shown, handed every task (T7 and T9 included) to Claude, approved the two-slice split, and asked for each slice's PR to be merged once its CI is green, continuing until the phase is done.

## What the refresh changed

- Built since the draft, so gone from the tasks: the address rule `canBeLoggedFor`, its loader `onBehalfAddressOf`, and the policy `canLogOnBehalf`, all from `GET /requesters/lookup` (#20, PR #28).
- Changed by later work: this phase's contract is v0.13.0 (dev is at v0.12.0), and its migration is 0020 (0019 is the lookup's).
- History now shows every person inside an event's data as a `PersonRef` under a key with no `Id` suffix (#19), so the new audit events follow that naming.
- Problem codes and field codes are closed lists that the frontend translates (#22), so the new field code goes into the contract before any code sends it.
- The e2e test profile promises every email's link path (#21, #30, #39), so the new email is a profile change with its own handoff (T11).
- Fixed in the defaults: the draft gave another tenant's address `requester_not_eligible` while an unknown address on the same domain got `domain_not_registered`, so the code alone told a handler that someone at another tenant holds that address; both now get `domain_not_registered`, as the lookup answers.
- New tasks: T2 (issue #37) and T11 (test profile).
- Q1, Q2, and Q4 changed in their details and Q3 gained one line; none is settled.

## Goal

Legal logs a request that arrived by email, WhatsApp, a call, or internal correspondence, for a requester who may not have an account yet.
That person is invited, completes the account, and finds the request in their list.
The GC moves open work to another handler without restarting or changing its clock, and the previous handler loses access at once.

## Exit criteria for this side

- Demo, run by `test/demo/phase-5.test.ts` against a listening server with the clock pinned: a handler checks a new address on the seeded domain with `GET /requesters/lookup` (`account: null`, `canBeLogged: true`), logs a contract_review for it with channel `whatsapp`; the person reads the `request_logged` email from Mailpit, accepts the invite, logs in, and finds the request in `GET /requests?queue=mine`.
- Demo, same file: the GC logs an investigation; a handler who is not assigned gets `404` on it and does not see it in any list or count.
- Rule: a handler logging an investigation is refused (403), and so is a handler setting `acceptNow`.
- Rule: `POST /requests` accepts an `onBehalfOf.email` exactly when `GET /requesters/lookup` answers `canBeLogged: true` for it, and refuses every other address with the code that matches the lookup's answer (new since the draft: #20 made the lookup the one rule).
- Rule: after reassignment the old handler gets `404` on the request and on its messages and history, and `deadlineAt` is unchanged to the minute, including on a paused request and one in Approval.
- Rule: a handler who logged a request does not see it afterwards unless assigned to it (FR-R10).
- Rule: every phase 5 endpoint refuses another tenant's IDs and sessions, every phase 5 reply in the tests validates against the contract, and the internal note guard covers reassignment.
- Carry-over: sign-up on a prepared account's address completes that account, and its requests are already in the list (phase 1, FR-3.4 check).

## Issues from the other side

Sync result: `last_issue_seen: frontend=39`; issues #17 to #39 on this repo are closed except #37.
- #37 (`question`): add a line to roadmap.md section 2's "Before the first deployment" list, saying that when the web app gets a Content-Security-Policy, the SHA-256 hash of the inline theme script in `index.html` must be listed under `script-src`.
  T2 adds it and closes #37 with a comment.
- Closed before this phase, and shaping it: #20 built the address rule `POST /requests` must call; #19 sets the data keys of the new audit events; #21, #30, and #39 make the new email a test profile promise; #17 and #38 are the "every listed choice is accepted" pattern T5 follows; #22 closed the code lists.
- Closed and not touching this phase: #18, #29, #32.
- Deferred: #41 (`contract-request`, opened 2026-11-30 during this phase): optimistic concurrency, so a triage edit based on a stale copy is refused instead of silently undoing another GC's edit.
  Its choices (a `version` field or an `ETag` header, 409 or 412, required or optional, and which commands carry it) shape every command's contract and are hard to reverse, so they wait for the owner and an ADR; reassign (T9) is on the list of commands it will cover.
  Commented on #41 on 2026-11-30.
- Our handoffs on the frontend still open: #13 to #15, #17 to #21, #24 to #27 (the "is live" notes) and #46 (v0.12.0); none blocks this phase.

## Carry-overs into this phase

- The phase 4 retro's carry-overs belong to phase 6 (the rule for a request already overdue when a pause opens, the paused queues) or to the pre-deployment list, so none lands here.
- The watch on load-related test timeouts continues under Risks.
- Roadmap section 2's pre-deployment list is not phase scope; this phase only adds #37's line to it.

## Open questions

Each one shapes the system; the owner writes the resolution under each.

- **Q1. What `POST /requests` returns when the caller cannot see what they created.**
  The contract answers 201 with `RequestDetail`, but FR-R10 says a handler who logs a request does not see it unless assigned, so the handler would receive a detail whose `GET` is 404.
  (a) 201 answers `RequestCreated: { id, reference }` for every caller; a caller who may see it then reads it with `GET /requests/{id}`.
  This teaches that a reply must not grant more than a read would: the create endpoint is not a side door around visibility.
  (b) 201 keeps `RequestDetail` for every caller, as a one-time receipt of what the logger typed.
  This teaches the cost of a reply that points at something the caller cannot open: the frontend stores it as the request's cached detail, and the next refetch of that page is a 404.
  It also shows the requester's stored name, which tells the handler that an account already existed, outside the 60-per-hour limit the lookup puts on that fact.
  **Recommended: (a)**; one shape for every caller, nothing in it leaks, and the logging screen already knows the requester from the lookup.
  It is a breaking change: the frontend's `useCreateRequest` seeds its detail cache from the 201 body and the new-request page navigates with `detail.id`, and our `test/profile/check-profile.ts` reads `submittedAt` and `clock.deadlineAt` from it; v0.13.0, the T1 handoff, and T5 call that out.
  Changed since the draft: the version is v0.13.0, not v0.7.0; the breaking cost is now known file by file; the lookup (#20) added the stored-name point against (b).
  Touches T1, T5.
  Resolution: **Resolved 2026-11-30: (a)**, `POST /requests` answers 201 `RequestCreated: { id, reference }` for every caller, and a caller who may see the request reads it with `GET /requests/{id}`; the create never builds a detail outside the visibility builder.
- **Q2. Invite links: how long they live and how many are live.**
  A prepared account gets a link in each `request_logged` email, and legal may log several requests for the same person before they act.
  (a) One live invite per account, valid 7 days, held by the table's primary key like `email_verifications`; each new logging replaces it, so only the newest email's link works, and sign-up stays the fallback for an expired link.
  This teaches keeping one live secret per purpose, like the verification link, so an old email in a forwarded thread cannot open the account.
  (b) Every link lives its own 7 days, several at once.
  This teaches the trade the other way: fewer dead links for the person, more live secrets that each complete the account.
  **Recommended: (a)**; it is the `email_verifications` pattern that already works, and the cost (an older link says "expired, sign up instead") is small.
  Changed since the draft: the recommendation stands; under (a) the test profile (#30) must also say that only the newest `request_logged` link for an address works, so the frontend's e2e picks it by Mailpit's `Created` time, not by result order.
  Touches T1, T3, T5, T7, T11.
  Resolution: **Resolved 2026-11-30: (a)**, one live invite per account, valid 7 days, replaced by each newer logging, so only the newest `request_logged` link works; sign-up stays the fallback for an expired link.
- **Q3. Is the old handler told when work is taken away?**
  FR-4.10 removes their access at once, so a request disappears from their list with no explanation.
  (a) A new in-app notification kind `unassigned` to the previous handler, no email, with `requestId` and `reference` like every kind; the contract says this kind opens no request page, since that page is now a 404 for them.
  This teaches that a silent change to someone's workload reads as a bug to them.
  (b) No notification; the GC tells them.
  This teaches keeping the notification list to things a person can act on, since they can no longer open the request.
  **Recommended: (a)**; the reference is something they already knew, and it saves a support question per reassignment.
  Changed since the draft: nothing from later work; (a) gained the line that this notification must not link to the request.
  Touches T1, T3, T9.
  Resolution: **Resolved 2026-11-30: (a)**, the previous handler gets an in-app `unassigned` notification, no email; it carries and displays the request's `reference` (and `requestId`, like every kind), and the contract says this kind is shown without a link to the request page, since that page is now a 404 for them.
- **Q4. Capturing the FR-7.3 fact now.**
  FR-7.3 (phase 6) reports the share of logged requests whose requester already had an active account, and nothing stored today can tell that later: `users` has no activation date and the status changes.
  (a) `requests.requester_was_active` (boolean: true when the requester's account was `active` at the moment of logging, null for a self-submitted request) written at logging, and the same value in the `request.logged` audit data.
  This teaches that some facts are only cheap at the moment they happen; a report cannot be backfilled from data that was never kept.
  (b) Leave it to phase 6.
  This teaches keeping a phase to its roadmap line, at the price of phase 5's logged requests never counting in the figure.
  **Recommended: (a)**; it is one column and one check, and issue #20 named this figure as the pilot's trigger for passwordless login (prd.md section 6), the reason the lookup exists to keep typos out of it.
  Changed since the draft: the column was `requester_had_account`; it is now `requester_was_active`, because FR-7.3 counts active accounts, and a prepared or unverified account exists without being active.
  Touches T1, T3, T5.
  Resolution: **Resolved 2026-11-30: (a)**, `requests.requester_was_active` is written at logging (true when the requester's account was `active` at that instant, null for a self-submitted request) and the same value goes into the `request.logged` audit data.

## Defaults taken in this plan (override any of them)

- `POST /requests` judges `onBehalfOf.email` with the lookup's own functions, `onBehalfAddressOf` then `canBeLoggedFor` (#20), so the check and the submit cannot disagree.
- An account of this tenant that is not deactivated and holds `request.submit` is the requester, and its name is never overwritten; a new address on a registered domain gets a prepared account with the requester role (`onBehalfOf.name` then required, 422 `required`).
- Refusals follow the lookup's answer.
  An answer of `{ account: null, canBeLogged: false }` (an unregistered domain, or an address another tenant holds) is 422 `domain_not_registered` on `onBehalfOf.email`.
  An account of this tenant that cannot be logged for (deactivated, or without `request.submit`, such as an IT-Admin and nothing else) is 422 `requester_not_eligible`.
  Changed: the draft gave another tenant's address `requester_not_eligible`, which revealed that the address is held elsewhere (NFR-3).
- The caller's own email is accepted when the lookup accepts it, and the request is then theirs as its requester, like a self-submission with a channel.
  Changed: the draft refused it, which would make the create refuse what the lookup offers; refusing it means changing the lookup too.
- Refusal order for create (D2, nothing to 404 or 409 on): 403 first (no `request.log_on_behalf`, or a caller without `request.triage` logging an investigation or setting `acceptNow`), then 429 (the shared limit below), then 422.
- `acceptNow` follows accept's rules: the handler must be eligible and not the requester (422 `handler_not_eligible`); the request is created open at the `assigned` stage with the notice clock ended at the same instant; audit writes `request.logged` then `request.accepted` at one instant; the handler gets `assigned` in-app; the requester gets one email, `request_logged`, not a second `request_accepted`.
  At the profile's pinned instant its deadline is the value in the test profile's SLA table.
- The `request_logged` email holds the reference and one link only (NFR-2): `/accept-invite?token=...` for a `prepared` account and `/requests/{id}` for an account in any other status (decided 2026-11-30 in the owner's absence, T1 review).
  Why: every status gets one defined answer, and only a prepared account has an invite to carry.
- Audit: a self-submission still writes `request.submitted`; logging writes `request.logged` with `serviceType`, `priority`, `attachmentIds`, `channel`, `requester`, and `requesterWasActive` (Q4), the person stored as an ID and shown as a `PersonRef` (#19).
- Attachments on a logged request are the logger's own uploads, as today.
- The create's 201 never says whether the account existed before (Q1 (a) holds only `id` and `reference`), but its 422 answers do (`requester_not_eligible` says an account exists, `required` on `onBehalfOf.name` says none does), and a refused create writes nothing and has no limit.
  Every `POST /requests` that carries `onBehalfOf` therefore counts one unit against the same per-hour limit as `GET /requesters/lookup` (the same limiter and key, 60 an hour) and answers 429 past it; a create without `onBehalfOf` does not count (decided 2026-11-30 in the owner's absence, T1 review).
  Why: one rule, one limit; the create must not reveal more than the rate-limited lookup.
- The created request is readable by the GC (`request.read_all`) and by its requester (the caller in a self-submission, otherwise the person at `onBehalfOf.email`); `src/requests/visibility.ts` is the rule, and the frontend asks `GET /requests/{id}` after the 201 and treats a 404 as "logged, reference X", instead of copying the rule.
- `acceptNow` without `onBehalfOf` is 422 `invalid_value` on `acceptNow` (decided 2026-11-30 in the owner's absence, T1 review).
  Why: log-and-accept is a logging feature (FR-3.7), and a GC self-submission that needs an owner is out of scope; a section manager holds `request.log_on_behalf` but not `request.triage`, so `acceptNow` is 403 for them.
- `requesterWasActive` is true only when the requester's account was `active` at that moment, and false for every other status (`prepared`, `invited`, `pending_verification`, `deactivated`, or prepared by this very call) (decided 2026-11-30 in the owner's absence, T1 review).
  Why: Q4's figure counts requests logged for people who could already log in, so every other status needs one defined answer.
- `onBehalfOf.name` has `minLength: 1, maxLength: 200` like the other name inputs, and a name of only spaces is 422 `required`; `domain_not_registered` is also used on `onBehalfOf.email` (not this tenant's domain, or another tenant holds the address).
- Accept-invite has the shape of `verifyEmail`: the token is stored hashed and works once; it sets name, locale, password, status `active`, and email verified, and opens no session (204, then login); it completes an account that is `prepared` or `invited`, and any other status is 400 `token_invalid`; two emails carry the link, `request_logged` and `inviteUser`'s (decided 2026-11-30 in the owner's absence, T1 review).
  Why: the contract already promises invited accounts, and the check costs one status in a list.
- Sign-up on a prepared address turns the account into `pending_verification` with the usual verify email, and deletes its invite, so exactly one path completes it.
- Reassign: GC only (`request.triage`); refusals in D2 order: 404 when not visible, 409 `invalid_transition` unless open, 403, then 422 `handler_not_eligible` for an ineligible handler or the requester, and 422 `invalid_value` on `handlerId` for the current handler.
- Reassign changes `handler_id` and nothing else: `accepted_at`, `sla_minutes`, the stage, and any open pause stay; an open question stays open and its answer notifies the new handler.
- Reassign writes `request.reassigned` with `fromHandler` and `toHandler` (the "record shows both handlers" check), and the new handler gets `assigned` in-app, no email (FR-4.11).
- FR-6.6 (alert a new handler at once when the request is past 70%) moves to phase 6 with the escalations it depends on, and the reassign summary in the contract stops citing it until then.

## Mini design

Data (migration 0020, T3):
- `invitations`: the shape of `email_verifications` (migration 0003): tenant and user as the primary key, so one live invite per user (Q2 (a)), `token_hash` (unique, 32 bytes), `expires_at`, `created_at`; a new logging replaces the row and accepting deletes it.
  Changed: the draft gave it its own ID and a `used_at` column; deleting on use, as verification does, makes a used link and an unknown link the same, with no row.
- `requests.requester_was_active` boolean, with a check that it is null exactly when `logged_by` is null (Q4).
- `email_template` gains `request_logged`; `notification_kind` gains `unassigned` (Q3).
- Reassign needs no new column: `requests_accept_all_or_none` (migration 0011) already stops a reassign from un-accepting a request.

Contract (v0.13.0, T1):
- `createRequest`: the logging rules and refusal codes above, each stated as the lookup answer it matches; `RequestCreated` as the 201 body (Q1); a `gcLogsAndAccepts` example beside `handlerLogsFromWhatsapp`; the `request_logged` email.
- `lookupRequester`: "will apply" becomes "applies"; nothing else changes.
- `acceptInvite`: prepared accounts, the 7-day single-use link replaced by newer loggings (Q2), and how it relates to sign-up; the email link list at the top names `request_logged` under both pages.
- `signup`: the prepared-account sentence made exact.
- `reassignRequest`: who, which states, refusal codes in D2 order, the unchanged clock, the notifications, and `request.reassigned`.
- `RequestAction` gains the rule for `reassign`; `AuditEvent` gains `request.logged` and `request.reassigned` with their `data` keys.
- `FieldErrorCode` gains `requester_not_eligible`; `Notification.kind` gains `unassigned` (Q3).

## Tasks

- [x] T1 Contract v0.13.0 and handoff - done when: every item of the mini design's contract list is in `openapi.yaml`, a `handoff` issue is open on the frontend after the owner reviews T1 alone, naming the breaking 201 change, the new field code, and the lookup answer each create 422 matches, and `contract_sha` moves in a sync commit on `dev` once slice A merges / test: `pnpm --package=@redocly/cli dlx redocly lint contracts/openapi.yaml` reports no errors; the contract test suite and `pnpm typecheck` pass / learn: no / owner: claude / needs: Q1 to Q4
- [x] T2 Roadmap line for issue #37 - done when: roadmap.md section 2's "Before the first deployment" list has the line #37 asks for, ending "(frontend phase 2a, T4)", and #37 is closed with a comment naming the commit once it reaches `dev` / test: `git diff dev -- docs/roadmap.md` shows one added line, with no em dash / learn: no / owner: claude / needs: #37
- [x] T3 Schema - done when: migration 0020 adds `invitations`, `requester_was_active` with its check, `request_logged`, and `unassigned`; `pnpm db:types` is rerun; design.md's data model shows the invitation / test: the database refuses a second invite for one user, a duplicate token hash, `requester_was_active` on a self-submitted request, and a logged request without it / learn: no / owner: claude / needs: T1
- [x] T4 Logging and reassign policies - done when: `canLogInvestigation` and `canAcceptNow` sit beside the existing `canLogOnBehalf` in `requests/core/on-behalf.ts`, and `canReassign` is in `requests/core/policies.ts`, entering `ACTION_POLICIES` only with its route (T9) / test: the policy table tests list the allowed combinations by hand for each function against every role, every state for reassign, and every service type for the investigation rule / learn: no / owner: claude / needs: T1
- [x] T5 Log on behalf - done when: `createRequest` judges `onBehalfOf.email` with `onBehalfAddressOf` and `canBeLoggedFor`, refuses with the code matching the lookup's answer, creates a prepared account and its invite when needed, stores `channel`, `logged_by`, and `requester_was_active` (true only for an `active` account), queues `request_logged`, writes `request.logged` (with `requester` added to history's person keys), and answers per Q1 (the 201 `{ id, reference }` is already done in T1: `createRequest` returns it and the route sends it, with the route test and the phase 1 demo); counts every create that carries `onBehalfOf` against the lookup's per-hour limit (same limiter and key) and answers 429 past it; the phase 1 "403 until phase 5" guard is gone; `check-profile.ts` already reads `submittedAt` and the notice deadline through `GET /requests/{id}` (done in T1); an "is live" handoff is opened / test: a table test runs every address case (this tenant's account active, pending, prepared, deactivated, IT-Admin only; a new address on a registered domain; an unregistered domain; another tenant's address) through both the lookup and the create, and each 201 matches `canBeLogged: true` and each 422 code matches the lookup's answer; each refusal leaves no rows; the 61st call in the hour across the lookup and creates with `onBehalfOf` is 429, and a create without `onBehalfOf` does not count; two loggings for one new address at once create one prepared account, two requests, and one live invite; the logging handler then gets 404 on the request / learn: yes / owner: claude / needs: T3, T4
- [x] T6 Log and accept in one step (FR-3.7) - done when: `acceptNow` creates the request open and assigned in the same transaction, with accept's handler rule (the function `acceptRequest` calls), and `acceptNow` without `onBehalfOf` is 422 `invalid_value` on `acceptNow`, its `request.accepted` event, and the handler's `assigned` notification; the requester gets one `request_logged` email and no `request_accepted` / test: one integration test per outcome; at the pinned instant a normal contract_review's `deadlineAt` is `2026-11-15T07:00:00.000Z` (the test profile's table) and equals a separate accept at the same instant; a handler's `acceptNow` is 403, a section manager's is 403, `acceptNow` without `onBehalfOf` is 422, and each leaves no rows / learn: no / owner: claude / needs: T5
- [x] T7 Accept invite - done when: `POST /auth/accept-invite` follows `verifyEmail`: a cheap check that the token is live before hashing the password, the hash outside the transaction, then in one transaction the invite row taken by `DELETE ... RETURNING` and the account completed only if it is still `prepared` or `invited` (any other status is 400 `token_invalid`); `acceptInvite` leaves `NOT_BUILT` with a route test and a cross-tenant case; an "is live" handoff: its handoff body is written, and the issue opens on the frontend when slice B merges to dev (decided 2026-11-30 in the owner's absence: an "is live" note is true only once the code is on dev) / test: you write the integration tests first: success, then unknown, expired, used, replaced by a newer logging, an account that signed up meanwhile, and an account in any other status, each 400 `token_invalid` with nothing changed; a common password is 422 and leaves the link usable; two accepts of one token at once give one 204 and one 400, mutation-checked by turning the delete into a read / learn: yes / owner: claude (handed over 2026-11-30) / needs: T5
- [x] T8 Sign-up completes a prepared account (phase 1 carry-over) - done when: `signup` on a prepared address moves it to `pending_verification` with this call's name and locale, sends the verify email, and deletes its invite; after verifying, the logged requests are in `mine` / test: an integration test per path; the old invite link is 400 after sign-up; the reply stays 202 and identical to every other sign-up / learn: no / owner: claude / needs: T7
- [x] T9 Reassign - done when: `reassignRequest` locks the row with `findVisibleRequestForUpdate`, checks state, then `canReassign`, then the new handler (D2 order), changes `handler_id` only, writes `request.reassigned` (with `fromHandler` and `toHandler` added to history's person keys), sends `assigned` to the new handler and `unassigned` to the old one (Q3), and answers the detail; `reassign` enters `ACTION_POLICIES`; `reassignRequest` leaves `NOT_BUILT` with a route test, a cross-tenant case, and the internal note guard's completeness check; the "is live" handoff: its handoff body is written, and the issue opens on the frontend when slice B merges to dev (decided 2026-11-30 in the owner's absence: an "is live" note is true only once the code is on dev) / test: you write the integration tests first: `deadlineAt` is the same to the minute before and after on a running, a paused, and an in-Approval request; the old handler gets 404 on the request, its messages, and its history; a requester's answer after reassignment notifies the new handler; a reassign racing the old handler's move gives one order and no move by a handler who no longer holds it, mutation-checked by removing the lock / learn: yes / owner: claude (handed over 2026-11-30) / needs: T3, T4
- [x] T10 Visibility proof for logged requests - done when: tests show a GC-logged investigation absent from every list, count, and notification an unassigned handler or section manager can read, and a handler-logged request absent from the logger's lists / test: the new cases in `test/internal-note-guard.test.ts` and `src/requests/visibility.test.ts` fail when the visibility filter is removed / learn: no / owner: claude / needs: T5, T6
- [x] T11 Test profile promises - done when: `docs/test-profile.md` lists the `request_logged` email with its two links (`/accept-invite?token=<token>` for a prepared account, and `/requests/<request id>` for every other status), says only the newest invite link for an address works (Q2), says a request logged with `acceptNow` at the pinned instant gets the SLA table's deadline, and gains a Changes line; `test/profile/check-profile.ts` checks each over HTTP; a `handoff`: its handoff body is written, and the issue opens on the frontend when slice B merges to dev (decided 2026-11-30 in the owner's absence: an "is live" note is true only once the code is on dev); seed, clock, ports, and deadlines stay as they are / test: the `e2e-profile` CI job passes, and fails when the expected invite link path is changed / learn: no / owner: claude / needs: T6, T7
- [x] T12 Phase demo - done when: `test/demo/phase-5.test.ts` runs the exit demos end to end against a listening server with the clock pinned, checking the address with the lookup first and reading `request_logged` from Mailpit, as part of `pnpm check`; `NOT_BUILT` holds no phase 5 operation / test: the demo passes in CI, and you run it once yourself / learn: no / owner: claude / needs: T8, T9, T10

## Slices

Each slice is one branch and one PR into `dev`, reviewed as a whole.
Why: about 40 files in total, and slices of about 20 files keep each review to one sitting (phases 3 and 4).

| Slice | Branch | Tasks | Ends in |
|---|---|---|---|
| A. Logging | `feat/phase-5-log-on-behalf` | T1 to T6 | Legal logs a request, with or without an account behind the address, and the GC can log and assign at once |
| B. Invite and reassign | `feat/phase-5b-invite-reassign` | T7 to T12 | The invited person gets in, the GC moves work, the profile promises the new email, and the demo runs |

- Slice A uses the branch this plan is on, so the plan and the first slice merge together.
- T1 is reviewed alone before its handoff issue opens, because the 201 change (Q1) is breaking.
- T2 needs nothing and rides in slice A, so #37 closes early.
- T9 needs only T3 and T4, so it can start while slice A waits on review.

## Endpoints this phase delivers, in order

The frontend can mock them all from T1; the order is for its switch to the real API.
`GET /requesters/lookup` has been live since v0.11.0, so the logging form's address check waits on nothing here.
1. `POST /requests` with `onBehalfOf` and the new 201 body (T5), because the requester's submit screen breaks on the new body and the logging screen is the phase's main work.
2. `POST /auth/accept-invite` (T7), the page behind the email link.
3. `POST /requests/{id}/reassign` (T9).
4. `POST /requests` with `acceptNow` (T6) rides on the first, with no new screen beyond a handler picker.

## Why the tasks are sliced where they are

- Logging (T5) and log-and-accept (T6) are apart because T6 reuses accept's rules and is easy to review against them, while T5 carries the address rule and the prepared account.
- Accept-invite (T7) and sign-up (T8) are apart because both complete the same account, and T8's job is to prove the two paths cannot both succeed.
- Visibility (T10) is its own task because FR-R10 and FR-R11 are about what is absent, which no command test checks.
- The profile (T11) is its own task because it is a promise to the frontend's e2e suite (ADR 0012), reviewed with the check that enforces it, not buried in a command's diff.

## Concepts hidden in the tasks

- T5: one rule, two callers.
  The lookup and the create call the same functions, and a table test runs each address through both, the pattern #17 and #38 used for allowed moves and types; a rule copied into two places drifts, a rule called from two places cannot.
- T5: an insert that two people race on the same unique email, solved with `INSERT ... ON CONFLICT DO NOTHING` and a re-read, as sign-up already does, so the loser links to the winner's account instead of failing.
- T7: a bearer token, a secret that works for whoever holds it; it is stored hashed so a leaked database row cannot open an account, and taken by `DELETE ... RETURNING`, so a second accept of the same link waits on the row, then finds nothing.
- T7: slow work before the lock; the password hash takes about a quarter second, so it runs before the transaction and no pooled connection waits on it.
- T9: a fact that is computed, not stored: the deadline is derived from `accepted_at`, the SLA minutes, and the pauses, so reassignment keeps the clock by not touching those columns, and the test proves it by comparing before and after.
- T9: access that follows the current link, not a history: visibility reads `handler_id`, and Postgres re-checks the query's filter on the new row after waiting for a lock, so an old handler's command queued behind the reassign finds nothing and answers 404.

## Tasks you write with me reviewing

- T7, because token handling is the first security code you write end to end: a hashed secret, an expiry, and single use, where the delete that claims the row is the only thing between one link and two account takeovers; read `verifyEmail` first, it is the model.
- T9, because the roadmap's rule "without touching the clock" is a lesson in derived state: you write the before-and-after deadline tests first, then the command, and see that the right change is the smallest one.
- Handed to Claude on 2026-11-30, as in phase 4: Claude writes both tests-first, and the phase report points to the files and lines where each concept lives.

## Where the two sides will most likely disagree

The 201 body of `POST /requests` (Q1), and how a create refusal maps to the lookup answer the form already showed.
The frontend's submit seeds its detail cache from the 201 body and routes to it; after v0.13.0 the handler who logs must stay on a "logged as reference X" screen, since the request is not theirs to open.
A form that trusts `canBeLogged` may still meet a 422 when an account changes between the check and the submit, so it must handle `domain_not_registered` and `requester_not_eligible` on `onBehalfOf.email`.
Check early: T1's handoff includes the handler's 201, the GC's `acceptNow` 201, and both 422 codes beside the lookup answer each matches, and asks the frontend to confirm before slice A ships.

## Risks

- Cross-tenant leak through the codes: another tenant's address must get exactly the unregistered-domain answer from both the lookup and the create; T5's table test is the guard.
- The create as an unlimited lookup: the lookup is held to 60 calls an hour, so the create's replies must reveal no more than it does; Q1 (a) and the 422 mapping alone do not keep that, since the 422 answers reveal the lookup's answer; the shared per-hour limit on creates with `onBehalfOf` does (T5), and Q1 (b) would not.
- Account takeover through the invite: a long-lived or reusable link opens someone's account; T7's race and replacement tests are the guard.
- Profile drift: the new email and link path are promises to the frontend's e2e suite; T11 changes the page and `check-profile.ts` together and opens a handoff, and any task that finds it must change the seed, the clock, the ports, or a deadline opens a handoff too.
- Phase growth: 12 tasks against the roadmap's S; the growth is T8 (phase 1 carry-over), T11 (profile), T2 (#37), and Q4's column; T8 is required by FR-3.4's check, so if anything goes it is Q4 (b).
- Reassign races: an old handler acting while the GC reassigns is new; the race test must be mutation-checked, since phase 3 showed a race test can pass without the lock.
- Load-related test timeouts: the cheap test password cost (`86802cd`) removed the login cost behind the last sighting, but accept-invite and the demo still hash at production cost, so the demo keeps `DEMO_TEST_TIMEOUT`; capture the failing file names on any sighting.

## Retro (2026-11-30)

Written while the owner was away: nothing below was asked of them, and the roadmap is untouched (see "Proposed for the owner").

### Exit criteria

- Demo, logging for a new address (lookup, `whatsapp` contract_review, `request_logged` from Mailpit, accept the invite, login, `queue=mine`): met, `test/demo/phase-5.test.ts` (first case); the newest invite is picked by Mailpit's `Created`, per the test profile.
- Demo, the GC's investigation is 404 and in no list for an unassigned handler: partly.
  The demo (`test/demo/phase-5.test.ts`, second case) checks the 404, the plain list, and the notifications, and `test/internal-note-guard.test.ts` ("requests logged on behalf") and `src/requests/visibility.test.ts` (R3, R4, R5) check every list and notification door.
  "Count" is not shown: no count endpoint exists yet, so there is nothing to read; the criterion's word stays open until phase 6 builds one.
- Rule, a handler logging an investigation or setting `acceptNow` is 403: met, `src/requests/commands/create-request-on-behalf.test.ts`, `create-request-accept-now.test.ts` (handler and section manager, nothing created), and the demo's fourth case.
- Rule, `POST /requests` accepts `onBehalfOf` exactly when the lookup says `canBeLogged: true`, with the matching code: met, the address table in `create-request-on-behalf.test.ts` runs each case through both; the shared 60-per-hour budget is tested in the same file (the 61st call is 429, a create without `onBehalfOf` does not count).
- Rule, after reassignment the old handler gets 404 and `deadlineAt` is unchanged, including paused and in Approval: met, `src/requests/commands/reassign-request.test.ts` (running, open question, court wait, Approval; 404 on the request, messages, and history) and the demo's second and third cases.
- Rule, a handler who logged a request does not see it unless assigned (FR-R10): met, `src/requests/visibility.test.ts` (R4) and `test/internal-note-guard.test.ts`, with `create-request-on-behalf.test.ts` for the logger's 404.
- Rule, tenant refusals, contract-validated replies, and the note guard over reassignment: partly.
  Tenancy is met (`test/tenant-isolation.test.ts` covers `acceptInvite` and `reassignRequest`), contract validation is met in each route test, and `NOT_BUILT` holds no phase 5 operation (`test/contract-coverage.test.ts`).
  The note guard covers reassignment only as a listed door with a reason (GC only, the reply is the request detail, the notifications carry the ID and reference); there is no case that plants a note and reads reassign's reply or the `unassigned` notification for it.
  T9 asked for the completeness check, which is met; the stronger reading of the exit line is not.
- Carry-over, sign-up on a prepared address completes that account: met, `src/auth/commands/signup-prepared.test.ts` and the demo's fifth case (the old invite link is dead, the logged requests are in `mine` after verifying).

### Changes versus plan

- No task added, dropped, or resized; T1 to T12 are ticked.
- Contract went from v0.12.0 to v0.13.0; `contract_sha` stays `1f3874b` on this branch and moves in a sync commit on `dev` after the merge.
- Slice A merged as PR #42 with green CI (merge `7104653`); slice B is `feat/phase-5b-invite-reassign`.
- The owner handed every task to Claude, including T7 and T9, so the two learn tasks were done tests-first by Claude, and the phase report points to the files.
- T1 review decisions, taken in the owner's absence (each is in "Defaults" above): creates with `onBehalfOf` share the lookup's 60-per-hour budget; `acceptNow` needs `onBehalfOf`; accept-invite also completes `invited` accounts; the `request_logged` link is `/accept-invite?token=...` for a prepared account and `/requests/<id>` for every other status.
  The planner also fixed a cross-tenant leak in the old draft's codes: another tenant's address now gets `domain_not_registered`, as the lookup does.
- Slice A review fix: the invite race.
  Two loggings for one new address could commit in either order, and the one that waited on the row lock could overwrite the live token while its email carried an older time, leaving the newest email with a dead link.
  A logging now stamps its user, invite, request, and email with one instant, an older logging never replaces a newer invite, and its email links to `/requests/<id>` (`925f766`).
- Slice A review fix: the accept-now rollback test counted a hand-written list of templates and skipped `request_logged`; it reads `REQUEST_TEMPLATES` and counts users, grants, invites, and counters (`9ebec26`).
- Slice A review fix: `createRequest` returned the new request through a separate read outside `visibility.ts`; it now returns `{ id, reference }` itself (`4d98367`, `902bfe4`).
- Slice B review fix: T9's race test guarded the wrong lock.
  The mutation (removing the lock) removed `.forUpdate()` from `findVisibleRequestForUpdate`, which every command shares, so the move's own lock was what was left to prove, not reassign's.
  The tests now race reassign against reassign and reassign behind a close (`d407807`), which fail only when reassign's own guard goes.
- Slice B review fix: a visibility case repeated the Lina handler case and was dropped (`57748d9`); the demo picks the newest invite by `Created` and checks the plain list and notifications (`58930d4`).

### What the build taught us

One lesson, seen three times: a race test can pass without the guard it names, and a mutation check can remove the wrong thing.
- Phase 3 found a race test that passed without its lock.
- Slice A's T8 first race test passed without its guard because an earlier lock hid it.
- Slice B's T9 race test passed with the mutation applied, because the mutation edited a function shared with another command, so the lock it removed was the move's, and reassign's own lock was never reached.
- The reasonable assumption was that "remove the lock and see the test fail" is a complete check.
  It is complete only if the lock lives in code only this command runs; the signal that would have caught it earlier is the mutation's diff touching a file another command imports.
- The fix is a rule, written into codebase.md section 8 (see Edits below), and the habit of naming in the test which guard it removes and from which file.

### Edits to design and codebase docs

- `docs/codebase.md` section 8: new bullet, "a race test must fail with only this command's guard removed; a mutation check that edits a function another command shares proves nothing about this command".
- `docs/design.md`: no edit; the invitation (data model and the one-live-invite line) was added in T3.
- `docs/codebase.md` line 43 (commands may return the reference they allocated) was already updated in slice A.
- No edit for "only the owning feature writes its tables": it held.
  `requests` does not write `users` or `invitations`; it calls `prepareRequester` and `issueInvitation` from `auth`, whose `commands/` is that feature's public surface, and `signup` deletes the invite inside `auth`.

### Decisions

- Q1 to Q4 (a), as written under each question above.
- The owner-absence decisions listed in "Changes versus plan" stand until the owner overrides them; each already sits in "Defaults" with its reason.
- An "is live" handoff opens only when its code is on `dev` (decided 2026-11-30 in the owner's absence), so T7, T9, and T11 handoffs open after the slice B merge.

### Notes decided

- T4's failed run (4 tests in 9 files, one file named): drop as a separate item; it is the same flake as the next three and joins the bugfix below.
- After T6, the loop's failed run 4 of 30 (three files at once, "Hook timed out in 10000ms" in the per-file database clone): next phase, as a `/bugfix` before phase 6.
- T7, the load average of 18 to 29 came from the frontend repo's suite running on the same machine: kept as the bugfix's reproduction, run both suites together.
- T8, `src/auth/commands/login.test.ts` ("limits an email nobody holds exactly like a real one", 5 s) at load 22.9: next phase, same bugfix.
- One `/bugfix`, proposed to run before phase 6: clones and the login test time out when another repo's suite loads the machine.
  Root cause so far: the per-file clone and the full-cost dummy hash both need CPU the other suite is taking; it is not a defect in this repo's code.
  The bugfix decides how clones are made or limited, and whether the login test should use a cheap dummy hash like the other logins.

### Carry-overs

- `/bugfix` before phase 6: the clone and login timeouts under load (above).
- Phase 6: a count endpoint, so "no count" can be shown for a logged investigation; FR-6.6 (alert a new handler past 70%) with the escalations; the overdue-at-pause rule from phase 4; the paused queues.
- Deferred to the owner: #41 (optimistic concurrency); an ADR is needed before any contract work, and reassign is on the list of commands it covers.
- Not done, small: a note guard case that plants a note and reads reassign's reply and the `unassigned` notification (see the criteria).

### Issues

- #37 (`question`, CSP hash line): closed by PR #42 with a comment, T2.
- #41 (`contract-request`, optimistic concurrency): opened 2026-11-30 during the phase, deferred to the owner with a comment on the issue; stays open.
- Handoffs opened on the frontend: #49 (v0.13.0 contract) and #50 (logging is live); both open.
- Handoffs still to open after the slice B merge, bodies already written: accept-invite and sign-up (T7), reassign (T9), test profile (T11).
  The backend handles these after the merge; this retro opens and closes nothing.
- Contract changes this phase: v0.13.0 only; its handoff is #49, so none is missing.

### Proposed for the owner

- Roadmap, phase 6: add a count endpoint for the queues (or name which queue count FR-4 expects), since two exit lines mention "list or count" and none exists.
- Roadmap, phase 6: keep FR-6.6 there, with the escalations (moved by this phase's plan).
- Roadmap, before phase 6: a `/bugfix` for the load timeouts above.
- Decide #41 with an ADR (field or `ETag`, 409 or 412, required or optional, which commands) before phase 6 adds commands that it would have to cover.
- Make a note guard case for reassign's reply a phase 6 task, or say the listed-door reason is enough.

### Learning

Left for the owner and the launching agent: not written to `~/notes/learning-log.md`.
Search term for the lesson: "mutation testing".
Next likely integration mistake: promising the frontend an "is live" behaviour before it is on `dev`, and a form that trusts `canBeLogged` without handling a 422 when the account changes between the check and the submit.
