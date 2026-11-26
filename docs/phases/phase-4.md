# Phase 4 - Pauses (backend)

Inputs: [roadmap.md](../roadmap.md) phase 4, [prd.md](../prd.md) J5 steps 2-3, FR-5.4 to FR-5.7, FR-6.4, NFR-7, [design.md](../design.md), [codebase.md](../codebase.md), [decisions/](../decisions/), [phase-3.md](phase-3.md) retro and [phase-3.notes.md](phase-3.notes.md) (T17 moved here), contract [openapi.yaml](../../contracts/openapi.yaml) v0.5.6 at `53693ed`.
Status: approved 2026-11-25; the owner resolved Q1 to Q4 as (a) and Q5 as (b), so T9 moved to phase 6; the owner handed T5 and T11 to Claude and asked for the phase to ship without further gates, with a brief on where to look in T5 and T11.

## Goal

A question from the handler to the requester, or a wait on the court on a litigation_case, pauses the SLA clock.
The requester's answer resumes it automatically, and the handler resumes a court wait by hand.
Paused working time never counts toward the deadline, so the deadline moves by exactly the time legal spent waiting.

## Exit criteria for this side

- Demo, run by `test/demo/phase-4.test.ts` against a listening server with the clock pinned: a handler asks a question on working day 2, the requester answers on working day 5, and `deadlineAt` moves by exactly the working minutes between the two instants; while paused, the handler sees `deadlineAt: null` and `pause: { kind: requester, since }`, and the requester receives the `question_asked` email (read from Mailpit).
- Demo, same file: `court_wait` is in `allowedActions` for the handler of an open litigation_case and absent on a legal_opinion, and `POST /requests/{id}/court-wait` on the legal_opinion is refused; a court wait with a hearing date pauses until `court-resume`.
- Rule: every NFR-7 answer-key case with pauses gives the same deadline to the minute when its pauses are made by the real commands on a real request (T11).
- Rule: a requester pause cannot exist without a question: the only code path that opens one is `postMessage` with `question`, and the database refuses a requester pause row with no question message.
- Rule: at most one open pause per request, held by the database, with race tests for question against question, question against court wait, and answer against close.
- Rule: every phase 4 endpoint refuses another tenant's IDs and sessions, every phase 4 reply in the tests validates against the contract, and the internal note guard covers the new operations.
- Carry-over: the sweep cleans expired sessions, old login counters, and unlinked uploads with their stored files (phase 3 T17).

## Issues from the other side

Sync result: no issues on this repo newer than `last_issue_seen: frontend=1`; nothing to add or defer.
Our handoffs #3 to #22 on the frontend remain open on their side and unanswered.

## Open questions

Each one shapes the system; the owner writes the resolution under each.

- **Q1. Can a request have two pauses open at once?**
  A litigation handler waiting on the court may also need a document from the requester, but the clock engine assumes pauses never overlap, and `Clock.pause` holds one pause.
  (a) One open pause per request: a question during a court wait, or a court wait during an open question, is 409 `already_paused`; the handler uses a thread message meanwhile, which costs no SLA time since the clock is already stopped.
  This teaches enforcing a rule in the database with a partial unique index (one row per request where `ended_at IS NULL`), so two people acting at once cannot both win.
  (b) Overlapping pauses allowed: the engine merges them into their union before counting, and `Clock.pause` shows the earliest open one.
  This teaches interval union, the arithmetic of "covered by at least one stop", and the cost of a reply shape that holds one thing when the data holds many.
  **Recommended: (a)**, because it loses no SLA time, keeps the engine and contract unchanged, and turns the rule into one index instead of merge logic; (b) can come later without breaking stored data.
  Touches T1, T2, T5, T8.
  Resolution: (a) Resolved 2026-11-25: one open pause per request, held by a partial unique index; a second pause is 409 `already_paused`.
- **Q2. How the client finds the open question to answer.**
  The contract requires `answersMessageId` of the open question, but messages page oldest first, so the open question may sit on a page the client has not loaded, and the requester's `clock` is always null.
  (a) `RequestDetail` gains `openQuestion: { messageId, askedAt } | null`, shown to the requester and legal alike.
  This teaches designing a reply for the screen's first question ("is someone waiting on me?") instead of making the client search for it.
  (b) The server links the answer to the open question itself, and `answersMessageId` becomes null-or-the-open-question.
  This teaches the cost of an input the server could infer: a field the client must fill but cannot easily know.
  **Recommended: (a)**; it fits the owner's "every key present" rule, the requester's page can say "legal is waiting on you" without loading messages, and the answer stays explicit about what it answers.
  Touches T1, T3.
  Resolution: (a) Resolved 2026-11-25: `RequestDetail.openQuestion: { messageId, askedAt } | null`.
- **Q3. Is the handler told when the requester answers?**
  FR-5.5 resumes the clock on the answer, but no FR says anyone is notified, so the handler learns of the answer only by opening the request.
  (a) A new in-app notification kind `question_answered` to the assigned handler, no email (like `request_sent_back`).
  This teaches that a resumed clock is only useful if the person whose time is running knows it is running again.
  (b) No notification; the handler watches the request.
  This teaches the cost of silent state changes on someone else's deadline.
  **Recommended: (a)**; the clock restarts against the handler, and in-app only keeps NFR-2 untouched.
  Touches T1, T2, T6.
  Resolution: (a) Resolved 2026-11-25: the handler gets an in-app `question_answered` notification, no email.
- **Q4. The court moves the hearing while the clock waits on it.**
  FR-5.7 requires the next hearing date; courts postpone hearings often.
  (a) `court-wait` on a request already waiting on the court updates `nextHearingDate` on the open pause and writes `request.court_wait_updated`.
  This teaches an idempotent-looking command that changes one field without touching the clock.
  (b) 409 `already_paused`; the handler resumes and pauses again at the same instant, which costs no working time.
  This teaches that two commands at one instant can model an edit, at the price of two audit events and a gap the oversight view must not count as a new pause.
  **Recommended: (a)**; it is one action for one real event, and the pause's `since` stays honest for "paused how long" in phase 6.
  Touches T1, T8.
  Resolution: (a) Resolved 2026-11-25: calling `court-wait` again updates the hearing date on the open court pause.
- **Q5. The paused queues in `GET /requests`.**
  `paused_requester` and `paused_court` answer an empty page today, marked for phase 6, but once pauses are stored they are a plain SQL filter on the open pause, with no clock computation.
  (a) Build them now (T9).
  This teaches the difference between a filter on a stored fact (cheap, pageable in SQL) and one on a derived value like `at_risk` (needs the clock, phase 6).
  (b) Leave them to phase 6 with the oversight view.
  This teaches keeping a phase to its roadmap line.
  **Recommended: (a)**; it is one small task, the handler's "what am I waiting on" list is part of FR-5.6, and the frontend can show it as soon as pauses exist; it is growth beyond the roadmap line, so it is the first thing to cut.
  Touches T1, T9.
  Resolution: (b) Resolved 2026-11-25: the paused queues stay empty and move to phase 6 with the oversight view; T9 is dropped from this phase.

## Defaults taken in this plan (override any of them)

- Pauses exist only on open requests; the notice clock never pauses (FR-4.7), so a question or court wait while waiting for triage is 409 `invalid_transition`.
- Only the assigned handler asks a question or starts and ends a court wait (contract and FR-5.7); the GC acts only on requests assigned to them, and the outgoing GC writes nothing.
- One open question per request, already in the contract as 409 `question_already_open`; under Q1 (a) this is the same open-pause rule.
- Only the requester's answer ends a requester pause (FR-5.5, FR-5.6); the handler cannot cancel a question, and no endpoint resumes it by hand.
- An `answersMessageId` that is not the request's open question is 422 `invalid_value`; an answer when no question is open is 409 `invalid_transition`; the answer may carry the requester's own uploads.
- A thread message from the requester never resumes the clock; only `answer` does.
- Stage moves, send-back, and approval stay allowed while paused; time in Approval counts only while the clock runs (FR-6.10 with FR-6.4).
- Close, withdraw, and approve end any open pause at the closing instant, so a closed request has no open pause and phase 6 can compute "closed late".
- A hearing date before today in Riyadh is 422 `invalid_value`; reaching the hearing date does not resume the clock (FR-5.7: "stays until the handler resumes it").
- Court wait on any service type other than litigation_case is 409 `invalid_transition` (the request's state decides it, whoever asks, per D2's refusal order).
- Audit: a question writes `message.posted` with `kind: question` and an answer `message.posted` with `kind: answer` (one action, one event); court wait writes `request.court_wait_started` with `nextHearingDate`, and resume `request.court_wait_ended`.
- The `question_asked` email holds the reference and the event only (NFR-2); no email on the answer or on court waits.
- The sweep deletes unlinked uploads older than 24 hours, the stored file first and then the row, so a failure leaves a row to retry rather than an orphan file nobody tracks.

## Mini design

Data:
- `clock_pauses` is a new table: tenant, ID, request, `kind` (`requester` or `court`), `started_at`, `ended_at` (null while open), `next_hearing_date` (date), `question_message_id`.
- Checks: `court` has a hearing date and no question; `requester` has a question and no hearing date; `ended_at` is not before `started_at`.
- A composite key `(tenant_id, request_id, question_message_id)` to `messages` keeps the question inside its own request.
- A partial unique index on `(tenant_id, request_id) WHERE ended_at IS NULL` holds one open pause per request (Q1 (a)); an index on `(tenant_id, request_id, started_at)` serves the clock read.
- `email_template` gains `question_asked`; the notification kind gains `question_answered` (Q3).

Clock:
- `requestClock` takes the request's pauses and returns `pause: { kind, since, nextHearingDate }` for the open one; the engine already counts pauses (phase 1 T7), so only the wiring is new.
- `getRequestDetail` loads one request's pauses; `listRequests` loads the pauses of the whole page in one query, never one per row.

Contract (v0.6, T1):
- `postMessage`: `question` and `answer` become live, with who, when, refusal codes, the email, and the resumed clock; the "403 until a later phase" text goes.
- `startCourtWait` and `endCourtWait`: litigation only, hearing date rules, Q4's update, refusal codes (`already_paused`, `invalid_transition`, `invalid_value`).
- `RequestDetail.openQuestion` (Q2), `question_answered` notification kind (Q3), the four audit codes and their `data` keys and `ask_question`, `answer`, `court_wait`, `court_resume` listed in `allowedActions`.
- `already_paused` joins the 409 codes.

## Tasks

- [x] T1 Contract v0.6 and handoff - done when: every item of the mini design's contract list is in `openapi.yaml`, `contract_sha` in `.product-sync` is updated, and a `handoff` issue is open on the frontend after the owner reviews T1 alone / test: `pnpm --package=@redocly/cli dlx redocly lint contracts/openapi.yaml` reports no errors; the contract test suite passes / learn: no / owner: claude / needs: Q1 to Q5
- [x] T2 Pauses schema - done when: a migration adds `clock_pauses` with its checks and indexes, `question_asked`, and `question_answered`; `pnpm db:types` is rerun / test: the database refuses a second open pause on one request, a requester pause with no question, a court pause with no hearing date, a question from another request, and an end before the start / learn: no / owner: claude / needs: T1
- [x] T3 The clock reads pauses - done when: `requestClock` takes pauses and fills `pause`; `getRequestDetail` and `listRequests` load them (one query per page) and return `openQuestion`; rows inserted by hand show a paused clock with `deadlineAt: null` / test: unit tests for an open and a closed pause on the SLA clock; an integration test that a list page of 20 paused requests issues one pause query; replies validate / learn: yes / owner: claude / needs: T2
- [x] T4 Pause policies - done when: `canAskQuestion`, `canAnswer`, `canStartCourtWait`, `canEndCourtWait` exist in `requests/core/policies.ts`; `PolicyRequest` gains `serviceType` and `openPause`; each enters `ACTION_POLICIES` only with its route / test: the policy table test covers each action against every role, relationship, state, service type, and open-pause kind / learn: no / owner: claude / needs: T1
- [x] T5 Ask a question - done when: `postMessage` with `question` locks the request, checks `canAskQuestion`, inserts the message and the open requester pause at the same instant, writes the `question_asked` email and `message.posted`, and returns the message; `ask_question` enters `ACTION_POLICIES`; the "is live" handoff is opened / test: you write the integration tests first: one per outcome, each refusal leaving no rows, and two races (two questions at once give one 201 and one 409; a question racing a court wait gives one winner), each mutation-checked by removing the row lock to show the partial unique index still holds / learn: yes / owner: claude (handed over 2026-11-25; the owner reviews the result) / needs: T3, T4
- [x] T6 Answer - done when: `postMessage` with `answer` checks `canAnswer` and the open question, ends the pause at the answer's instant, links the requester's uploads, notifies the handler with `question_answered` (Q3), writes `message.posted`, and returns the message / test: one integration test per outcome; the clock resumes at the answer with no handler action (FR-5.5); an answer to a non-open question is 422; an answer racing a close gives one winner and no open pause / learn: no / owner: claude / needs: T5
- [x] T7 Closing ends the open pause - done when: `closeRequest`, `withdrawRequest`, and `approveRequest` end any open pause at the closing instant in the same transaction / test: each of the three, run on a paused request, leaves no open pause row and the closed request shows `clock: null` / learn: no / owner: claude / needs: T5
- [x] T8 Court wait and resume - done when: `startCourtWait` (with Q4's date update) and `endCourtWait` lock, check their policies, open, update, or end the court pause, write their audit events, and return the detail; both leave `NOT_BUILT` with route tests, cross-tenant cases, the internal note guard's completeness check, and "is live" handoffs / test: one integration test per outcome; legal_opinion is 409; a past hearing date is 422; resume with no court pause is 409; a court wait racing a question gives one winner / learn: no / owner: claude / needs: T4, T5
- [-] T9 Paused queues - moved to phase 6 by Q5 (b). Was: done when: `paused_requester` and `paused_court` list open requests with an open pause of that kind, newest first, paged in SQL, and leave `UNBUILT_QUEUES` / test: each queue lists exactly its paused requests through visibility; an ended pause drops out; a requester is 403 / learn: no / owner: claude / needs: T3, Q5
- [x] T10 Sweep clean-up (phase 3 T17) - done when: each sweep pass deletes expired sessions, login counters past their window, and unlinked uploads older than 24 hours with their stored file, using `FOR UPDATE SKIP LOCKED` and re-checking "still unlinked" inside the delete / test: one test per kind; an upload linked during the pass survives; a storage failure leaves the row for the next pass; two sweeps at once delete each row once / learn: yes / owner: claude / needs: none
- [x] T11 NFR-7 pauses on real requests - done when: `test/nfr7-real-requests.test.ts` replays every answer-key case with pauses through the real commands at pinned instants (question and answer, or court wait and resume) and checks `deadlineAt` from `getRequestDetail`; you add two new answer-key cases worked out by hand: a question asked before Eid and answered after it, and a pause that starts in Ramadan hours and ends on a normal day / test: every case matches to the minute; each new case also passes the pure engine test / learn: yes / owner: claude (handed over 2026-11-25; the owner reviews the result) / needs: T6, T8
- [x] T12 Phase demo - done when: `test/demo/phase-4.test.ts` runs the exit demos end to end against a listening server with the clock pinned, reading `question_asked` from Mailpit, as part of `pnpm check`; `NOT_BUILT` holds no phase 4 operation / test: the demo passes in CI, and you run it once yourself / learn: no / owner: claude / needs: T7, T11

## Slices

Each slice is one branch and one PR into `dev`, reviewed as a whole.
Why: the phase touches about 45 files, and phase 3 showed that slices of 15 to 25 files keep each review to one sitting.

| Slice | Branch | Tasks | Ends in |
|---|---|---|---|
| A. Pause data and clock | `feat/phase-4a-pause-clock` | T1 to T4 | The clock shows a pause, and the four pause actions have rules |
| B. Questions | `feat/phase-4b-questions` | T5 to T7 | A handler asks, the requester answers, the clock stops and restarts |
| C. Court, queues, clean-up | `feat/phase-4c-court` | T8, T10 to T12 | Court waits, the sweep clean-up, NFR-7 on real requests, and the demo |

- T1 is reviewed alone before its handoff issue opens, because the contract is the expensive thing to get wrong.
- T10 needs nothing from this phase and can be picked up whenever a slice waits on review.

## Endpoints this phase delivers, in order

The frontend can mock them all from T1; the order is for its switch to the real API.
1. `GET /requests/{id}` with `clock.pause` and `openQuestion` (T3), since every pause screen reads it.
2. `POST /requests/{id}/messages` with `question` and `answer` (T5, T6), the frontend's main wait.
3. `POST /requests/{id}/court-wait` and `/court-resume` (T8).
4. `GET /requests?queue=paused_requester|paused_court` moved to phase 6 (Q5 (b)).

## Why the tasks are sliced where they are

- The clock wiring (T3) comes before any command, so the read is proven with rows inserted by hand, and each command's tests only prove that it writes the right row.
- Ask (T5) and answer (T6) are separate, because the ask carries the concurrency lesson and the answer carries the visibility and notification rules.
- Closing ends the pause (T7) is its own task, because it changes three finished commands and is easy to forget once questions work.
- T11 sits apart from the demo, because the demo proves one story and T11 proves the arithmetic over every stored case.

## Concepts hidden in the tasks

- T2 and T5: a partial unique index, a uniqueness rule that applies only to rows matching a condition, so "one open pause" holds even when two transactions race past the code's check.
- T3: the N+1 query problem, where loading one extra thing per row turns one list read into 21 queries; fixed by loading the whole page's pauses at once.
- T5: defence in depth, the row lock serialises the normal case and the index catches what the lock does not cover.
- T10: `SKIP LOCKED` and re-checking inside the delete, so a clean-up never waits on or deletes an upload a submit is linking at that moment.
- T11: working-time arithmetic by hand, where a pause over a weekend or Eid moves the deadline by zero minutes for the days nobody worked.

## Tasks you write with me reviewing

- T5, because the core lesson of pauses is concurrency: you write the race tests first, then remove the lock and watch the partial unique index still refuse the second pause, which is how you learn why the database, not the code's `if`, is the last word.
- T11, because the arithmetic is the product's riskiest part (roadmap section 1): working out a deadline by hand across Eid and Ramadan hours is how you learn what "paused working time" means, and the two cases you add become permanent guards.
- In phase 3 you handed T3, T5, and T12 to Claude; if you hand these over too, the fallback is the T12 split: Claude writes the arrange part, you write the test names, the expected values, and the asserts.

## Where the two sides will most likely disagree

The paused clock and the requester's view of a question.
A frontend built on phase 2 and 3 examples always has `deadlineAt` on an open request and may show "overdue" or a blank where a pause should show; and the requester has no clock, so it must learn of the open question from `openQuestion` (Q2), not from `clock.pause`.
Check early: T1's handoff includes a paused handler detail, a requester detail with `openQuestion`, and a question and answer pair, and asks the frontend to confirm before slice B ships.

## Risks

- Phase size: 11 tasks against the roadmap's M; the T10 carry-over is the growth.
- Clock correctness on real data: the engine is proven pure, but a pause row read with the wrong instant, time zone, or a forgotten closed pause moves every deadline silently; T11 is the only proof on real requests.
- List cost: every list item now needs its pauses; a per-row load would slow the triage and open lists, so T3's one-query test is part of slice A's review.
- Race windows: question against court wait, answer against close, and sweep against link are all new; each race test must be mutation-checked, since phase 3 showed a race test can pass without the lock it claims to test.
- Load-related test timeouts from phase 3 remain open; capture the failing file names on any sighting.

## Retro (2026-11-26)

### Exit criteria

- Question demo (asked on working day 2, answered on day 5, `deadlineAt` moves by exactly the paused working minutes, `deadlineAt: null` and `pause: { kind: requester }` while paused, `question_asked` read from Mailpit): met, `test/demo/phase-4.test.ts`.
- Court demo (`court_wait` offered on a litigation_case and not on a legal_opinion, the legal_opinion refused, a court wait with a hearing date holds until `court-resume`): met, same file; the refusals are asserted exactly (409 `invalid_transition`, 403 for the requester's resume).
- NFR-7 on real requests: met, `test/nfr7-real-requests.test.ts` replays every answer-key case with pauses through the real commands, including the two new cases (a question across Eid, a pause from Ramadan hours into a normal day), and checks that every holiday and Ramadan range the case touches is seeded.
- A requester pause cannot exist without a question: met, `src/requests/clock-pauses-schema.test.ts` (no question, a message that is not a question, a question from another request, a second pause on one question) and the demo's "pausing without a question is impossible" case.
- At most one open pause per request: met, the partial unique index in `clock-pauses-schema.test.ts`, with races in `post-message.test.ts` (two questions, question against court wait, two answers, each order of answer against close) and `start-court-wait.test.ts` (each order of question against court wait), and `end-court-wait.test.ts` (two resumes).
- Tenancy, contract replies, and the note guard: met, `test/tenant-isolation.test.ts` covers `startCourtWait` and `endCourtWait`, `test/internal-note-guard.test.ts` covers question, answer, court wait, and resume, and `test/contract-coverage.test.ts` holds `NOT_BUILT` free of phase 4 operations.
- Carry-over sweep clean-up (phase 3 T17): met, `src/attachments/commands/clean-up-uploads.test.ts` (linked during the pass, a hung or failing store, two sweeps at once) and `src/auth/commands/purge-expired.test.ts`.

### Changes versus plan

- T9 moved to phase 6 by Q5 (b); the paused queues still answer an empty page.
- T5 and T11 were handed from the owner to Claude, and the owner asked for the phase to ship without further gates.
- Contract went from v0.5.6 to v0.6.0, then v0.6.1 (examples only); `contract_sha` is `0c5bc40`.
- Slice A review fixes: `canAnswer` and `canPostMessage` lacked the permission check of ADR 0008, so an outgoing GC who filed a request could write and resume its clock; the pause's question is now held by a generated `question_kind` column and a unique question, so a pause points at a real question used once; `openQuestion` shows only on open requests; the policy table test computed its expected values with the policy's own formula and now lists the allowed combinations by hand.
- Slice B review fixes: a race test had a dead "close wins" branch, because Postgres grants row locks in arrival order, so each order is now forced; a test flaked one run in 16 because `replace(/.$/, '0')` sometimes returned the same ID; the close's lock on the pause is redundant, because `updateRequestClosed` already queues behind the question's request lock, so a test guards that `endOpenPause` runs after the row update instead.
- Slice C review fixes: the S3 client had no timeout while the sweep held a row lock, a transaction, and the sweep lock, and smithy's `requestTimeout` only warns unless `throwOnRequestTimeout` is set, so both are now 5 seconds and throw; a `SWEEP_ENABLED` switch lets the demo run the pass itself instead of racing the server's own first pass.

### Decisions

- Q1 to Q4 (a) and Q5 (b), as written under each question above.
- A command that forgets the row lock surfaces as a 500 (unique violation `23505` from the partial unique index), not a mapped 409, so the defect stays visible; written into codebase.md section 5.

### Carry-overs

- Phase 6, owner question: a request already overdue when a pause opens shows status `overdue` with `deadlineAt: null`; the alerts need a rule for whether such a request still alerts, counts as overdue, or shows "paused" first.
- Phase 6: the paused queues (former T9).
- Before the first deployment: `SWEEP_ENABLED` must stay true in production, and the S3 timeouts are fixed constants to check against the real store (added to roadmap.md).
- Watch: load-related test timeouts; none were sighted this phase.
  Sighted 2026-11-26 after the phase, during #17: a full `pnpm check` at load average 5.2 timed out `src/requests/routes.test.ts` (messages, "GET gives the requester the thread without notes") and `src/auth/commands/login.test.ts` (lockout, "resets the account count", and the next test failing on its leftover attempt); both files passed alone.

### Issues

- Opened on the frontend this phase: #23 (contract v0.6.0 handoff, with a comment for v0.6.1) and #24 to #27 (the "is live" handoffs); none answered yet.
- No issues from the frontend on this repo; nothing to close.
