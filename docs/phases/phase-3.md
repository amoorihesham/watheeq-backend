# Phase 3 - Work to closure (backend)

Inputs: [roadmap.md](../roadmap.md) phase 3, [prd.md](../prd.md) J5 and FR-5.x, [design.md](../design.md), [codebase.md](../codebase.md), [decisions/](../decisions/), [phase-2.md](phase-2.md) retro and [phase-2.notes.md](phase-2.notes.md), contract [openapi.yaml](../../contracts/openapi.yaml) v0.4.1 at `d0a22da`.
Status: approved 2026-11-24; the owner resolved Q1 to Q3 (with Q3's three sub-questions) and moved T17 to phase 4.

## Goal

The assigned handler moves a request through its stages, the GC approves or sends it back, and the request ends closed as completed or withdrawn.
Each request gets a thread between the requester and legal, and internal notes the requester never sees.
Files on a request can be downloaded through a short-lived link, and legal can read the request's record of changes.

## Exit criteria for this side

- Demo, run by `test/demo/phase-3.test.ts` against a listening server with the clock pinned: a litigation_case goes from Assigned to Closed, moving from Judgment straight to Enforcement and closing as completed (Q1: litigation has no Approval stage).
- Demo, same file: on a contract_review, a send-back from Approval returns the request to the stage before Approval, and the request then reaches Closed through a second approval.
- Demo, same file: the requester withdraws an accepted draft_contract, sees `state: closed`, `outcome: withdrawn`, `stageKey: closed`, and `clock: null`, and the handler sees it closed too.
- Rule: a table test in `core` covers every allowed and every refused move for all five service types, generated from the definitions, plus the FR-5.1 and FR-5.2 checks written out by hand.
- Rule: the requester never receives an internal note, its body, its ID, or its files from any endpoint: `listMessages`, `getRequest`, `listRequests`, `getRequestHistory`, `downloadAttachment`, `listNotifications`, or an email.
- Rule: every phase 3 endpoint refuses another tenant's IDs and sessions, and every phase 3 response in the tests validates against the contract.

## Issues from the other side

No issues are open on this repo newer than `last_issue_seen: frontend=1`; nothing to add or defer.
Our handoffs #1 to #11 on the frontend are still open on their side and unanswered.

## Resolved questions

Each one shapes the system; the owner's resolution is stated under each.

- **Q1. The litigation demo cannot have a send-back from Approval.**
  FR-4.12 gives litigation_case no Approval stage, and the contract's `closeRequest` already says litigation closes as completed from Enforcement, so the roadmap's exit demo asks for something the stage list forbids.
  (a) Keep the stages and fix the roadmap: the litigation demo closes from Enforcement with `close`, and the send-back demo runs on a contract_review in the same file.
  This teaches that an exit criterion is a claim about the product to check against the rules, not a script to force through.
  (b) Add Approval to litigation_case after Enforcement, changing FR-4.12, the close rule, and the contract.
  This teaches what a stage list change costs even before anything is deployed (ADR 0004: version 1 is still free to change, since no tenant has data).
  **Recommended: (a)**, because J5 step 4 reads as "work that needs sign-off goes through Approval", and the PRD's own stage list says a judgment needs no internal sign-off.
  Touches T1, T16, and the roadmap line.
  **Resolved 2026-11-24: (a)**, litigation_case keeps its stages and closes as completed from Enforcement; the send-back demo runs on a contract_review, and T1 fixes the roadmap's phase 3 exit line.
- **Q2. How "the GC may always approve" is checked without naming a role.**
  FR-5.9 to FR-5.11 give the GC powers a section manager lacks (always approve, approve investigations, self-approve), and FR-R2 forbids checking the role name; today `request.approve` is held by both.
  (a) A new permission `request.approve_any`, held only by the GC, amending ADR 0008 and the contract's `Permission` enum.
  This teaches that a permission names a power, so a new power gets a new name instead of borrowing another.
  (b) Treat `request.approve` plus `request.triage` as "is the GC".
  This teaches the cost of a proxy: the day triage is delegated, approval silently moves with it.
  **Recommended: (a)**, because phase 8 adds the section path on the same check, and a proxy would be rewritten then.
  Touches T1 and T4.
  **Resolved 2026-11-24: (a)**, a new permission `request.approve_any`, held only by the GC, amends ADR 0008 and the contract's `Permission` enum.
- **Q3. Where the send-back reason is kept.**
  ADR 0005 keeps free text out of the record of changes, so the optional `reason` of `sendBackRequest` needs a home.
  (a) The reason becomes an internal note by the approver, posted in the same transaction, and the audit event holds the note's ID.
  This teaches reusing an existing record type instead of adding a column per feature.
  (b) A `last_send_back_reason` column on the request, overwritten on each send-back.
  This teaches why overwriting loses history: the second send-back erases the first reason.
  **Recommended: (a)**; the reason is for the handler only, the internal note is exactly that audience, and it keeps every reason in order.
  Touches T1, T14, and puts T14 after T10.
  **Resolved 2026-11-24: (a)**, the reason is an internal note by the approver, posted in the same transaction as the stage change and the audit event, and `request.sent_back` holds the note's ID.
- **Q3.1. Who reads the send-back reason.**
  A draft_contract sent back from Approval returns to Requester review, so the requester sees it come back without the GC's reason.
  (a) Legal only; the handler tells the requester what they need in the thread, in their own words.
  (b) The approver picks per send-back whether the requester sees it.
  **Resolved 2026-11-24: (a)**, the reason is visible to legal only, because the handler already owns every message to the requester and a per-send-back switch adds a way to leak the GC's internal criticism.
- **Q3.2. How a client knows a note is a send-back reason.**
  (a) Every message carries a `sendBack` key: `{ fromStageKey, toStageKey }` on a send-back note and `null` on every other message.
  (b) Nothing on the message; the client joins the history's `request.sent_back` entry to the note by its ID.
  **Resolved 2026-11-24: (a)**, the notes list alone can show "Sent back from Approval to Negotiation: ...", without a second request and a join in the client.
- **Q3.3. Whether approve takes a comment.**
  (a) No; approve is one action, and the GC writes a note if they want to say more.
  (b) An optional comment, kept the same way as a send-back reason.
  **Resolved 2026-11-24: (a)**, approve takes no comment; (b) can be added later without breaking anything.
- **Q3.4. The send-back reason becomes required (default taken while writing the resolutions, owner to confirm at T1's review).**
  The contract made `reason` optional, but Q3.3's premise is that a send-back always needs one: the handler cannot fix what nobody told them.
  T1 makes `reason` a required non-empty string with the same length limit as a message body.

## Defaults taken in this plan (override any of them)

- Withdraw is allowed from triage and from any open stage (FR-2.10 says "at any time before it is closed"); a request withdrawn in triage is closed and was never accepted.
- Only the assigned handler moves and closes a request (FR-5.1); the GC acts as a handler only on requests assigned to them.
- `move` never enters or leaves Approval's exits: it may move into Approval, but Approval is left only by `approve` or `send-back`, and Closed only by `approve`, `close`, or `withdraw` (the contract already says so).
- A `toStageKey` that is not in the request's definition is 422 `invalid_value` on that field; a real stage that cannot be reached from here is 409 `invalid_transition`.
- A closed request shows `clock: null` to everyone, like a rejected one; phase 6 computes "closed late" from `closedAt` and the snapshotted facts when oversight needs it.
- Approve and close email the requester with a new `request_closed` template (FR-5.12, NFR-2: reference and event only); a requester who withdraws gets no email about their own action.
- One new notification kind, `request_sent_back`, in-app only and no email, tells the handler their request came back from Approval (owner decision 2026-11-24 at T1's review); no other new kinds, and a "withdrawn" alert for the handler is not in the PRD.
- `postMessage` with `question` or `answer` is 403 `forbidden` until phase 4 builds them, since `ask_question` and `answer` have no policy yet; the handoff says so.
- Messages can be posted while waiting for triage and while open, by the requester of the request, its assigned handler, and the GC; internal notes by the assigned handler and the GC only, never by the requester of that request whatever their role, and never by the outgoing GC, who reads (notes and history) but writes nothing (FR-8.9). A closed or rejected request refuses new messages with 409 `invalid_transition`.
- `RequestDetail.attachments` keeps listing only the files sent with the request; a message's files appear on that message.
- Approve takes no comment (Q3.3).
- A download link lives 5 minutes and forces download (`Content-Disposition: attachment` with the original filename); an upload not yet linked to anything is 404 to everyone.
- `getRequestHistory` is for callers holding `request.work` or `request.read_all` who see the request; the requester gets 403, since the request is visible to them.
- The presigner package `@aws-sdk/s3-request-presigner` is added in T11; ADR 0010 already approved it, so no new decision.

## Mini design

Data:
- `requests` gains `closed_at` and `outcome` (`completed` or `withdrawn`), with checks that a closed request has both and nothing else has either, that `stage_key` is `closed` exactly when the state is, that `completed` was accepted, and that `closed_at` is not before submission.
- `messages` is a new table: tenant, ID, request, author, `kind` (all four kinds, so phase 4 only writes rows), body, `answers_message_id`, `created_at`, indexed by request and time.
- The message reply carries `sendBack` (`{ fromStageKey, toStageKey }` or `null`, Q3.2), read from a nullable `send_back_from_stage_key` and `send_back_to_stage_key` pair on `messages`, both set or both null.
- `attachments` gains `message_id`; a message file also carries its `request_id`, so "which request does this file belong to" is always one column.
- `audit_events` gains an index on `(tenant_id, target_id, at, id)` for the history read.
- `email_template` gains `request_closed`, and the outbox check that ties request templates to a request includes it.

Contract (v0.5, T1):
- The closed shape, the withdraw states, the move refusal codes, the approve rule and its permission (Q2), the send-back reason (Q3: required, kept as an internal note) and the message's `sendBack` key (Q3.2), the history audience and every action code with its `data` keys, the phase 3 message kinds and the requester filter, and the download link's lifetime.
- Audit action codes added: `request.moved`, `request.approved` (with `selfApproval`), `request.sent_back`, `request.closed` (with `outcome`), `request.withdrawn`, `message.posted` (with `kind` and the message ID).

## Tasks

- [x] T1 Contract v0.5 and handoff - done when: every item of the mini design's contract list is written into `openapi.yaml`, ADR 0008 is amended for `request.approve_any` (Q2), `contract_sha` in `.product-sync` is updated, and a `handoff` issue is open on the frontend repo after the owner reviews T1 alone / test: `pnpm --package=@redocly/cli dlx redocly lint contracts/openapi.yaml` reports no errors; the contract test suite passes / learn: no / owner: claude / needs: Q1, Q2, Q3
- [x] T2 Closure schema - done when: a migration adds `closed_at`, `outcome`, the closed checks, `request_closed`, and the `request_sent_back` notification kind; `pnpm db:types` is rerun; `requestClock` returns `null` for a closed request instead of throwing; `getRequestDetail` returns `closedAt` and `outcome` from the row / test: the database refuses a closed row without an outcome, an open row with one, and `completed` on a never-accepted row; a unit test for the closed clock / learn: no / owner: claude / needs: T1
- [x] T3 Stage transition rules - done when: `requests/core/stage-rules.ts` answers, from a definition alone, whether a move from one stage to another is allowed (one step forward, skipping only optional stages; back to any earlier stage except New; never out of Approval or into Closed), which stage a send-back returns to, and whether `completed` may close from here / test: written first, a table test that walks every pair of stages for all five types and names each refusal, plus the PRD checks by hand (In review to Approval refused, Judgment to Enforcement allowed, Approval back to Drafting allowed, back to New refused) / learn: yes / owner: claude (handed over by the owner 2026-11-25) / needs: none
- [x] T4 Work policies - done when: `canMove`, `canClose`, `canWithdraw`, `canApprove`, `canSendBack`, `canPostMessage`, `canPostInternalNote`, and `canReadHistory` exist in `requests/core/policies.ts`, each a permission check then a relationship and state check, and the GC-only approval uses `request.approve_any` (Q2); each enters `ACTION_POLICIES` only with its route / test: the policy table test covers every new action against every role, relationship (requester, assigned handler, other legal user), and state / learn: no / owner: claude / needs: T1
- [x] T5 Move a request - done when: `moveRequestStage` locks the request, checks `canMove` and the T3 rule, sets the new stage, appends `request.moved` with both stage keys, and returns nothing like `acceptRequest` (the route returns `getRequestDetail`, agreed at review); `move` enters `ACTION_POLICIES`; the operation leaves `NOT_BUILT` with a route test and a cross-tenant case; the "is live" handoff for move is opened when ticked / test: you write the integration tests before the code (one per outcome: forward, skip Appeal, back, each refusal leaving no change, a 422 for an unknown key, two moves at once giving one 200 and one 409) / learn: yes / owner: me / needs: T2, T3, T4
- [x] T6 Close a request - done when: `closeRequest` locks, checks `canClose`, allows `completed` only where T3 says so and `withdrawn` from any open stage, sets state, stage, outcome, and time, writes `request.closed` and the `request_closed` email, and returns the detail; route, `NOT_BUILT`, cross-tenant case, and "is live" handoff as in T5 / test: one integration test per outcome; a litigation_case closes completed from Enforcement and is refused from Judgment; a contract_review cannot close completed from any stage / learn: no / owner: claude / needs: T5
- [x] T7 Withdraw a request - done when: `withdrawRequest` lets the requester close their own request from triage or any open stage as `withdrawn`, writes `request.withdrawn`, sends no email, and returns the detail; route, `NOT_BUILT`, cross-tenant case, and handoff as in T5 / test: withdraw from triage and from Drafting; a handler and the GC get 403 on a request that is not theirs; a closed request is 409; a withdraw racing a move gives one 200 and one 409 / learn: no / owner: claude / needs: T5
- [x] T8 Shared keyset cursor - done when: one cursor codec in `platform/http` replaces the three copies in `list-requests.ts`, `list-users.ts`, and `list-notifications.ts`, keeping the same `invalid_value` refusal (phase 2 carry-over) / test: the three list test files pass unchanged; a unit test for encode, decode, a tampered cursor, and a cursor from another list / learn: no / owner: claude / needs: none
- [x] T9 Messages schema - done when: a migration adds `messages` and `attachments.message_id` as in the mini design, with a check that a message file carries its request; `pnpm db:types` is rerun / test: the database refuses a message on another tenant's request and a message file whose `request_id` differs from its message's / learn: no / owner: claude / needs: T1
- [x] T10 Thread and internal notes - done when: `postMessage` accepts `thread` and `internal_note`, checks the matching policy, links the author's own unlinked uploads to the message, and writes `message.posted`; `listMessages` reads through the visibility builder, oldest first with the T8 cursor, and filters `internal_note` in the query for a caller without `request.work` or `request.read_all`; both leave `NOT_BUILT`; the "is live" handoff is opened / test: one integration test per outcome; a requester posting an internal note is 403; `question` is 403; a closed request refuses posts with 409; the requester's list has the thread and no note / learn: yes / owner: claude / needs: T8, T9, T4
- [x] T11 Download link - done when: `downloadAttachment` finds the file through its request's visibility, refuses an internal note's file to a caller who cannot read notes and an unlinked upload to everyone (404 both), and returns a 5-minute signed link that forces download; the presigner is added (ADR 0010) / test: the link fetches the file from the local S3 store and fails after 5 minutes of real time is skipped by signing at a pinned past instant; the requester gets 404 for a note's file; cross-tenant case / learn: yes / owner: claude / needs: T10
- [x] T12 Internal note guard - done when: `test/internal-note-guard.test.ts` builds a request with an internal note carrying a file, then calls every endpoint a requester can reach and asserts that no reply and no outbox row holds the note's ID, body, or file ID / test: the guard fails when the `internal_note` filter in `listMessages` or the note check in `downloadAttachment` is removed (shown in the review), and passes with both / learn: yes / owner: claude (handed over by the owner 2026-11-25, who reads it to learn the pattern) / needs: T11
- [x] T13 Approve - done when: `approveRequest` locks, checks `canApprove` (GC only, Approval stage), closes as `completed`, writes `request.approved` with `selfApproval` true when the GC is also the handler (FR-5.11), sends `request_closed`, and returns the detail; route, `NOT_BUILT`, cross-tenant case, and handoff as in T5 / test: one integration test per outcome; a section manager is refused; a request not in Approval is 409 `not_in_approval`; a GC self-approval appears in the audit row / learn: yes / owner: claude / needs: T6, Q2
- [x] T14 Send back - done when: `sendBackRequest` locks, checks `canSendBack`, moves the request to the stage T3 names, posts the required reason as an internal note by the approver with `sendBack` set (Q3, Q3.2), writes `request.sent_back` with both stage keys and the note ID, notifies the handler in-app with `request_sent_back` (no email), and returns the detail; route, `NOT_BUILT`, cross-tenant case, and handoff as in T5 / test: a contract_review returns from Approval to Negotiation; the handler sees the note with its `sendBack` stages and the requester does not; the handler gets one `request_sent_back` notification and no outbox row is written; a missing or blank reason is 422 and changes nothing; a send-back racing an approve gives one 200 and one 409 / learn: no / owner: claude / needs: T10, T13, Q3
- [x] T15 Request history - done when: `getRequestHistory` returns the request's audit events oldest first with the actor as a `PersonRef`, pages with the T8 cursor, and is 403 for the requester and 404 for anyone who cannot see the request; it leaves `NOT_BUILT` and gets its handoff / test: after a submit, accept, move, send-back, approve sequence the history lists those events in order with actor and time (FR-5.3); the requester gets 403; the reply validates; cross-tenant case / learn: no / owner: claude / needs: T14
- [x] T16 Phase demo - done when: `test/demo/phase-3.test.ts` runs the exit demos end to end against a listening server with the clock pinned, reading the `request_closed` email from Mailpit, as part of `pnpm check`; `NOT_BUILT` holds no phase 3 operation / test: the demo passes in CI, and you run it once yourself / learn: no / owner: claude / needs: T7, T12, T15, Q1

## Slices

Each slice is one branch and one PR into `dev`, reviewed as a whole.
Why: the whole phase touches about 65 files and would take two to three hours to review in one sitting, and phase 2 showed that a must-fix found after a handoff becomes a breaking change for the frontend.

| Slice | Branch | Tasks | Ends in |
|---|---|---|---|
| A. Stages and closure | `feat/phase-3a-stages` | T1 to T7 | The handler moves and closes a request, and the requester withdraws |
| B. Thread and files | `feat/phase-3b-messages` | T8 to T12 | The request page has a thread, internal notes, and downloads, with the guard proving notes never reach the requester |
| C. Approval and history | `feat/phase-3c-approval` | T13 to T16 | The GC approves or sends back, legal reads the history, and the phase demo runs in CI |

- T1 is reviewed alone before its handoff issue opens, because the contract is the expensive thing to get wrong.
- Slice C needs slice B, because the send-back reason is an internal note (Q3).
- T17 (sweep cleanup of expired sessions and stale uploads, a phase 1 carry-over) moved to phase 4 on 2026-11-24 to keep this phase on its goal.

## Endpoints this phase delivers, in order

The frontend can mock them all from T1; the order is for its switch to the real API, starting with the buttons on the request page.
1. `POST /requests/{id}/move` (T5), the handler's most used action.
2. `POST /requests/{id}/close` and `/withdraw` (T6, T7).
3. `GET` and `POST /requests/{id}/messages` (T10).
4. `GET /attachments/{id}/download-link` (T11), which also unlocks the files already shown since phase 1.
5. `POST /requests/{id}/approve` and `/send-back` (T13, T14).
6. `GET /requests/{id}/history` (T15).

## Why the tasks are sliced where they are

- The stage rules (T3) are pure and apart from the move command (T5), so the rules are proven over every pair of stages without a database, and the command's tests only prove the wiring, the lock, and the audit row.
- The policies (T4) are one task because all eight share one table test, as T6 did in phase 2.
- The cursor (T8) moves before the two new lists, so they are written once on the shared code instead of making copies four and five.
- The guard (T12) is its own task in `test/`, because a leak can come from any endpoint, and a test next to one endpoint only watches that one.
- Approve comes before send-back because send-back reuses its lock, policy, and "still in Approval" check, and adds the internal note on top.

## Concepts hidden in the tasks

- T3: a state machine, a fixed set of states with a rule for which moves are allowed, written as data plus one function, so a new service type adds data and no code.
- T5: tests first, where the test names the outcomes before the code exists, so the code is shaped by the cases and not the other way round.
- T10: filtering in the query instead of after it, so a note the requester may not see is never loaded into memory where a later change could return it.
- T11: a presigned URL, a link that carries its own short-lived permission, so the file goes from storage to the browser without passing through our server.
- T12: a cross-cutting guard test, which holds a rule across every endpoint at once, so a new endpoint cannot forget it.
- T13: the difference between a permission (may approve at all) and a relationship (may approve this one), and why self-approval is a relationship rule.

## Tasks you write with me reviewing

- T3, because the stage rules are the heart of the product's workflow, and writing the walk over every pair of stages is how you learn what a state machine is instead of reading one.
- T5, because the phase 2 retro decided you write the tests for `moveRequestStage` before its code, and this is where the T3 rules meet the lock and the transaction from T10b in phase 2.
- T12, because the learning is in listing every way out of the system a note could take and proving each one closed, then watching the guard fail when a filter is removed.

## Where the two sides will most likely disagree

The closed request's shape and the message files.
A frontend built on phase 2 examples expects `clock` on every legal reply and may show a stale deadline on a closed request, or look for message files in `RequestDetail.attachments`.
Check early: T1's handoff states both rules with an example of a closed request and a message with a file, and asks the frontend to confirm before slice A ships.
The second spot is `postMessage` with `question`: the schema allows it, but phase 3 answers 403, so the frontend should hide the question box until phase 4's handoff.

## Risks

- Phase size: 16 tasks against the roadmap's M after T17 moved to phase 4; the cursor move (T8) is the remaining carry-over.
- An internal note can leak through a path nobody thinks of (a file, a history event, a notification, an email); T12 is the only proof, so its mutation check is part of slice B's review.
- The signed link's host must be one the browser reaches; locally the API and the browser both use `127.0.0.1:58333`, but production may need a separate public storage address, which goes on the "before the first deployment" list if T11 confirms it.

## Retro (2026-11-25)

### Exit criteria

- Litigation demo (Judgment straight to Enforcement, closed as completed): met, `test/demo/phase-3.test.ts`, 15 of 15 looped runs green.
- Send-back demo on a contract_review (back to Negotiation, then a second approval): met, same file.
- Withdraw demo (closed, withdrawn, `clock: null`, seen by both sides, no email): met, same file.
- Stage table test over every pair of stages for all five types, plus the FR-5.1 and FR-5.2 checks by hand: met, T3.
- The requester never receives an internal note, its body, ID, or file, nor a send-back reason, from any endpoint or email: met, `test/internal-note-guard.test.ts`, mutation-checked on the message filter, the download check, and visibility, with a completeness check over every built operation.
- Every phase 3 endpoint refuses other tenants, and every reply validates against the contract: met, the cross-tenant sweep and the route tests.

### Changes versus plan

- T3, T5, and T12 were handed from the owner to Claude; the owner read T12 to learn the guard pattern and asked for the unassigned-handler case.
- The dropped-database flake was found and fixed: each test run now holds a Postgres advisory lock (`b106ef7`).
- Contract went from v0.5.2 to v0.5.6, wording plus D1: the unassigned-handler 404, the send-back note recorded only by `request.sent_back`, empty text answering `too_short`, D1, and D2.
- The slice B and C reviews found no must-fix in the code; the two must-fixes in slice C were contract text.

### Decisions

- D1: a request's requester can never be its handler (`handler_not_eligible` at accept), and `selfApproval` counts the requester as well as the handler.
- D2: one refusal order for every command (404, state 409, 403, input 409, 422), written into codebase.md section 5.
- One action writes one audit event: a send-back note gets no `message.posted`.

### Carry-overs

- Phase 4: T17, the sweep clean-up of expired sessions and stale uploads (moved here 2026-11-24).
- When the picker gets request context: `GET /users?assignable=true` still lists a request's requester; the frontend leaves them out (contract v0.5.6).
- Before the first deployment: a browser-reachable storage host for presigned links.
- Watch: load-related test timeouts, and one phase 3 demo run that read an empty verification link (not reproduced in 15 runs).

### Issues

- Opened on the frontend this phase: #12 to #21 (contract, the "is live" handoffs), plus the v0.5.4 to v0.5.6 handoff with this PR; none answered yet.
- No issues from the frontend on this repo; nothing to close.
