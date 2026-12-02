# Phase 6 - Alerts and oversight (backend)

Inputs: [roadmap.md](../roadmap.md) phase 6 and sections 2 and 4, [prd.md](../prd.md) J6, J7, FR-5.6, FR-5.13, FR-6.1 to FR-6.10, FR-7.1, FR-7.3, NFR-2, NFR-3, NFR-7, NFR-8, [design.md](../design.md) (escalation table, sweep loop, growth paths), [codebase.md](../codebase.md), [decisions/](../decisions/) (ADR 0002, 0003, 0008, 0012 most), [test-profile.md](../test-profile.md), [phase-4.md](phase-4.md) and [phase-5.md](phase-5.md) retros, [phase-5.notes.md](phase-5.notes.md), contract [openapi.yaml](../../contracts/openapi.yaml) v0.13.0 at `925f766`.
Status: done 2026-12-02 (approved by the owner 2026-12-02 with Q1 to Q4 resolved and three slices; merged as PRs #45, #46, and #47; retro below).

## Goal

Late work alerts the right person on time and exactly once: the handler at 70% of the SLA, the GC at breach, the GC again one working day later, and the GC twice during triage.
The GC opens one view and sees waiting, open, at-risk, overdue, and paused work, the workload per handler, the median time to accept, and the logged-on-behalf share.
Each figure opens the matching list in `GET /requests`, and the list holds exactly the requests the figure counts.

## Exit criteria for this side

- Demo, run by `test/demo/phase-6.test.ts` against a listening server with `SWEEP_ENABLED=false` and the clock pinned and moved forward: one contract_review alerts its handler at 70%, the GC at breach (in-app and email), and the GC again one working day later (in-app and email), each once across repeated sweep passes.
- Demo, same file: the two triage alerts reach the GC at 70% of the notice time (in-app) and at notice breach (in-app and email).
- Demo, same file: `GET /oversight` as the GC over the fixed 20-request seed answers exactly the counts written in the seed's description, and each count equals the length of the matching `GET /requests` queue.
- Rule: every alert fires within 5 minutes of its threshold (NFR-8): one sweep pass at threshold plus one minute fires it, one pass at threshold minus one minute does not.
- Rule: a request paused at 69% does not alert, and alerts once the clock runs again and crosses 70% (FR-6.4).
- Rule: no level fires twice for one request, including across reassignment; a request reassigned past 70% alerts its new handler once (FR-6.6).
- Rule: `GET /oversight` refuses a caller without `oversight.tenant` (403), counts nothing from another tenant, and its reply validates against the contract; `getOversight` leaves `NOT_BUILT`.
- Carry-over: `paused_requester`, `paused_court`, `at_risk`, and `overdue` stop answering an empty page.

## Issues from the other side

Sync result: `last_issue_seen: frontend=41`; no issue on this repo is newer than #41, and every issue up to #41 is closed.
- #41 (`contract-request`, optimistic concurrency): closed by the owner as deferred; it comes back with triage delegation or triage by section managers, so nothing lands here.
- Our handoffs still open on the frontend: #49 to #53 (v0.13.0 and the phase 5 "is live" notes); none blocks this phase.
- The frontend's oversight screen is mocked from the v0.1 `Oversight` schema, which this phase sharpens (T1); that is where the two sides will most likely disagree (see below).

## Carry-overs into this phase

- Phase 4 retro: a request already overdue when a pause opens reads `status: overdue` with `deadlineAt: null`; the alerts and figures need a rule (Q1).
- Phase 4 Q5 (b): the paused queues (former phase 4 T9), now T8.
- Phase 5 retro: FR-6.6 (alert a new handler past 70%), now T6.
- Phase 5 retro: "count" in its exit line has an endpoint now; T11 proves a GC-logged investigation is in no count a handler can read (a handler has no `/oversight` at all).
- Phase 5 retro, small: a note guard case that plants a note and reads reassign's reply and the `unassigned` notification, now inside T11.
- `.product-sync` already says `phase: 6` in the working tree (with `contract_sha: 925f766`); it is committed with this plan.

## Open questions

Each one shapes the system; the owner writes the resolution under each.

- **Q1. Which clock the breach levels and the "one working day later" level run on, and what a request overdue at its pause counts as.**
  FR-6.4 says only unpaused working time counts toward 70% and breach; FR-6.3 says the GC level fires one working day after the deadline; the phase 4 retro found a request can be overdue and paused at once.
  (a) Every SLA level is a point on the same counted-time axis: 70% of the SLA, 100%, and 100% plus one working day of counted time; a paused request moves along no axis, so it fires nothing new while paused; an overdue request that pauses stays `overdue` in `clock.status`, in the `overdue` count and queue, and also in its paused count and queue.
  This teaches that one measuring stick for every threshold keeps the rules from contradicting each other: "late" and "how late" are both measured in time legal could actually work.
  (b) 70% and breach on counted time, the GC level on calendar working time after the deadline, pauses ignored.
  This teaches the other reading of FR-6.3: the GC hears about stale overdue work even while it waits on someone, at the price of a second clock model that NFR-7 does not test.
  **Recommended: (a)**; it reuses `clockAt` and `reachedAt` unchanged, and a pause after breach is legal waiting on the requester or the court, which the GC already sees in the paused figures.
  Touches T1, T3, T7, T9.
  Resolution: (a), owner 2026-12-02. All three SLA levels run on counted time, so a request that breached and then paused fires its level 3 alert only after it resumes and runs one more working day; while paused it stays overdue and also counts as paused.
- **Q2. How the sweep finds what is due.**
  NFR-8 allows 5 minutes and the sweep runs every 60 seconds; design.md names `next_check_at` as the growth path for sweep cost.
  (a) Each pass recomputes the clock of every open and waiting-triage request, one tenant calendar at a time, and fires what is due; the pass logs its escalation duration, and the trigger to store `next_check_at` is a pass over 1 second (design.md section 7).
  This teaches deriving instead of storing: nothing goes stale when the calendar changes in phase 7, because nothing about the threshold is stored.
  (b) Store `next_check_at` per request now, rewrite it on every accept, pause, resume, reassign, and calendar edit, and sweep only due rows.
  This teaches the cost of a stored derived value: every write path must keep it right, and one forgotten path is a missed alert with no error.
  **Recommended: (a)**; pilot scale is tens of open requests per tenant, and (b) is exactly the "fewer ways to fail" trade the owner ranks above speed.
  Touches T4, Risks.
  Resolution: (a), owner 2026-12-02. Each pass recomputes every open clock and logs its duration; a pass over 1 second triggers storing `next_check_at`, with an ADR. To keep that switch small, T3's rule also returns when the next level becomes due, so a stored time would come from the same function.
- **Q3. Where the fixed 20-request seed lives.**
  The exit demo needs 20 requests whose figures are written down in advance.
  (a) A test fixture, `test/support/oversight-seed.ts`, built through the real commands with the clock moved between steps, with a table of expected figures beside it; the e2e test profile stays empty at start.
  This teaches that a seed is a promise: a fixture only our tests read can change freely, while the profile's seed is a contract with the frontend (ADR 0012).
  (b) The same 20 requests also seeded into the e2e test profile, so the frontend's oversight e2e sees non-zero figures.
  This teaches the cost of moving a promise: the profile's "no requests exist at start, the first reference is `2026-0001`" breaks, which needs a handoff and a frontend change.
  **Recommended: (a)**; the frontend has not asked, and (b) can come later as a `contract-request` with an opt-in seed that leaves the default profile empty.
  Touches T12, T13.
  Resolution: (a), owner 2026-12-02. The 20 requests live in a test fixture only; the e2e test profile stays empty at start until the frontend asks for a seed.
- **Q4. The `at_risk` and `overdue` queues.**
  The roadmap names only the paused queues, but the contract says each figure's list comes from `GET /requests`, and `at_risk` and `overdue` answer an empty page today (phase 4 left them).
  (a) Build both here (T9), read like `triage`: the visible open set is loaded, each clock derived, filtered, and paged in the app.
  This teaches why a derived filter cannot page in SQL, and why the figure and the list must come from one function.
  (b) Leave them empty until a later phase.
  This teaches keeping the phase to its roadmap line, at the price of a GC who taps "4 at risk" and sees an empty list.
  **Recommended: (a)**; it is one task, and the figure and the list share the code that classifies a request.
  Touches T9, T10.
  Resolution: (a), owner 2026-12-02. Build the `at_risk` and `overdue` queues in this phase, sharing one classifying function with the figures.

## Defaults taken in this plan (override any of them)

- Levels and recipients, for a tenant without sections:
  `sla_at_risk` to the handler in-app at counted fraction 0.7 (FR-6.1); `sla_breached` to the GC in-app and by email once `clock.status` is `overdue` (FR-6.2, FR-6.8); `sla_breached_escalated` to the GC in-app and by email at the Q1 threshold (FR-6.3); `notice_at_risk` to the GC in-app at 0.7 of the notice time and `notice_breached` in-app and by email at notice breach (FR-6.9).
  Why: these five notification kinds have been in the contract since v0.1, so no new kind is added.
- Thresholds use `clockAt` exactly: at risk from fraction 0.7, breach strictly after the deadline instant, as `clock.status` shows it.
  Why: the alert and the screen must never disagree about whether a request is late.
- "One working day" is `workingDaysToMinutes(1, calendar)` of counted time, the conversion the SLA days already use.
- Each level fires at most once per request, guarded by a unique row per request and level; a pass that finds several passed levels (the server was down) fires each once, in threshold order.
- A level whose only recipient is the person whose work is late is skipped (FR-6.7); with no sections and nobody above the GC, a breach on a request the GC handles alerts nobody, and the level is still recorded as fired so it never fires later.
  Why: FR-6.7 forbids the self-alert and there is no next level; the GC still got the 70% alert as handler and sees the request in the overdue figure.
- The GC is the user holding the tenant's one `gc` grant (`role_grants_one_gc_per_tenant`); the outgoing GC gets no alert (phase 9 owns handover).
- A request that leaves the triage queue or closes stops firing at once: the sweep re-reads it under its row lock before firing.
- Reassignment past 70% (FR-6.6): reassign records `sla_at_risk` as fired if it is not yet, and sends `sla_at_risk` to the new handler once, in the same transaction; a level already fired is never fired again.
- The three escalation emails name the reference and the event, with one link to `/requests/<id>` (NFR-2), in Arabic and English.
- The test profile does not change: its clock never moves, so no alert fires there, which the page already promises ("Nothing becomes overdue, escalates, or expires during a run").
- Oversight figures, GC scope only in this phase; a caller without `oversight.tenant` (a section manager) is 403 until phase 8 builds section scope.
- `atRisk` and `overdue` are exclusive, as `clock.status` is: an overdue request is not also counted at risk; `open` includes paused requests (FR-7.1).
- `triageOverdue` counts waiting-triage requests whose notice clock is `overdue`.
- The period (`from`, `to`) is in calendar dates of the tenant's time zone, both inclusive; the default is the 90 days ending on and including `to` (`from` is `to` minus 89 days, `to` is today in the tenant zone), and a period longer than 731 days inclusive (two years) is refused like `from` after `to` (owner 2026-12-02); `from` after `to` is 422 `invalid_value` on `from`; buckets start on Sunday for `week` (the Saudi working week) and on the first for `month`, every bucket in the period is present, and an empty one has `medianMinutes: null`, `count: 0`.
- `timeToAccept` is wall-clock minutes from submission to acceptance, by the bucket of the acceptance date, excluding requests accepted at the instant they were logged (`acceptNow`), since that is no triage wait.
- `closedCompleted` and `closedWithdrawn` count by closing date in the period; `loggedOnBehalf` counts by submission date in the period, with `fromActiveAccounts` from `requester_was_active` (phase 5 Q4).
- `workload` has one row per user who may be assigned work and has at least one open request, ordered by name then ID; a handler with nothing open has no row.
- `paused_requester` and `paused_court` are a SQL filter on the open pause's kind, newest first like every list but triage; `at_risk` and `overdue` are newest first too, paged in the app (Q4).
- No new dependency: the median is Postgres `percentile_cont`, and nothing else is needed.
- No ADR: the fire-once table is already in design.md, and nothing else here is hard to reverse; if Q2 goes to (b), that choice gets one.

## Mini design

Data (migration 0021, T2):
- `escalation_level` enum: `notice_at_risk`, `notice_breached`, `sla_at_risk`, `sla_breached`, `sla_breached_escalated`.
- `escalations`: `tenant_id`, `request_id` (composite foreign key to `requests`), `level`, `fired_at`; primary key `(tenant_id, request_id, level)`, so a second firing of a level is refused by the database (FR-6.5).
- `email_template` gains `sla_breached`, `sla_breached_escalated`, `notice_breached`.
- design.md's `EscalationFired` becomes `Escalation`, with the recipient rule in one line.

Contract (v0.14.0, T1):
- `getOversight`: the definition of every figure (the defaults above), the period and bucket rules, 403 for section scope until phase 8, an example consistent with its own numbers.
- `listRequests`: what each of `at_risk`, `overdue`, `paused_requester`, `paused_court` holds, including the overdue-and-paused case (Q1), and their order.
- `Notification.kind`: who receives each of the five escalation kinds, when, and over which channels; the FR-6.6 reassign rule.
- `reassignRequest`: the new handler's `sla_at_risk` past 70%.
- The email link list at the top gains the three escalation emails under `/requests/<id>`.

## Tasks

- [x] T1 Contract v0.14.0 and handoff - done when: every item of the mini design's contract list is in `openapi.yaml`, the owner reviews T1 alone, and a `handoff` issue opens on the frontend naming each figure's definition, the queue each one opens, and the escalation kinds; `contract_sha` moves in a sync commit on `dev` after slice A merges / test: `pnpm --package=@redocly/cli dlx redocly lint contracts/openapi.yaml` reports no errors; the contract tests and `pnpm typecheck` pass / learn: no / owner: claude / needs: Q1 to Q4
- [x] T2 Schema - done when: migration 0021 adds `escalation_level`, `escalations`, and the three email templates; `pnpm db:types` is rerun; design.md's data model shows `Escalation` / test: the database refuses a second row for one request and level, and a row pointing at another tenant's request / learn: no / owner: claude / needs: T1
- [x] T3 Escalation rule in core - done when: a pure function in `requests/core/` takes a request's clock facts, its fired levels, the calendar, the GC's ID, and `now`, and returns the levels to fire, in order, each with recipient and channels, and the instant the next unfired level becomes due (null when none, or while paused), per the defaults and Q1 and Q2 / test: a unit table with each threshold at one minute before, at, and one minute after; a request paused at 69% that resumes; an overdue request that pauses; a Ramadan day; the GC as handler; every level already fired returns nothing; the next-due instant equals the instant at which the next level would fire / learn: yes, a threshold is a point on the counted-time axis, not a wall-clock date / owner: claude / needs: T2, Q1
- [x] T4 Fire escalations in the sweep - done when: a command lists open and waiting-triage requests per tenant, and for each one, in its own transaction, locks the row, re-reads its state and clock, inserts each due level with `ON CONFLICT DO NOTHING RETURNING`, and writes the notification and outbox email only for rows it inserted; the sweep runs it before the emails, each request inside its own try/catch, and logs the pass's escalation duration (Q2 trigger) / test: you write the integration tests first: two passes fire once; a pass at threshold plus one minute fires and at minus one minute does not (NFR-8); a request closed between the listing and the lock fires nothing; a failure after the insert rolls back so the next pass fires it; mutation-checked by removing `ON CONFLICT` from this command's insert and the row lock from this command's own query / learn: yes / owner: me / needs: T3
- [x] T5 Escalation emails - done when: `sla_breached`, `sla_breached_escalated`, and `notice_breached` render in Arabic and English with the reference and one `/requests/<id>` link, and the sweep's sender sends them / test: the sender test reads each from Mailpit; a test fails if any of them contains a name, subject, or description (NFR-2) / learn: no / owner: claude / needs: T4
- [x] T6 Reassign past 70% (FR-6.6) - done when: `reassignRequest` records `sla_at_risk` as fired if missing and alerts the new handler once when the request is at or past 0.7, and never refires a passed level / test: reassign at 80% alerts the new handler once and a following sweep pass adds nothing; reassign at 50% alerts nobody; reassign after breach sends no breach alert again; reassign racing a sweep pass gives exactly one `sla_at_risk`, mutation-checked on reassign's own insert / learn: no / owner: claude / needs: T4
- [x] T7 Paused queues (former phase 4 T9) - done when: `paused_requester` and `paused_court` list visible open requests with an open pause of that kind, newest first, paged in SQL, and leave `UNBUILT_QUEUES` / test: each queue lists exactly its paused requests through visibility; an ended pause drops out; a requester is 403; an overdue paused request is listed (Q1) / learn: no / owner: claude / needs: T1
- [x] T8 At-risk and overdue queues - done when: both are read like `triage`: the visible open set is loaded, each clock derived by one shared classifier, filtered, and paged in the app with a `(submittedAt, id)` cursor; `UNBUILT_QUEUES` is gone / test: each queue lists exactly the requests whose `clock.status` matches, across a pause and a Ramadan day; paging returns every item once / learn: yes, why a derived filter pages in the app and a stored one pages in SQL / owner: claude / needs: T1, Q4
- [x] T9 Oversight live figures - done when: `src/oversight/` answers `getOversight`'s `counts` (except the period ones) and `workload` from the visible open and triage sets through the T8 classifier; the route refuses a caller without `oversight.tenant` (403); `getOversight` leaves `NOT_BUILT` with a route test and a cross-tenant case / test: each count equals the length of its `GET /requests` queue over the same data; workload rows sum to `open` / learn: no / owner: claude / needs: T7, T8
- [x] T10 Oversight period figures - done when: `closedCompleted`, `closedWithdrawn`, `timeToAccept` (median per bucket with `percentile_cont`, in the tenant's time zone, every bucket present), and `loggedOnBehalf` come from SQL per the defaults; `from` after `to` is 422 / test: a table of hand-computed figures first: an odd and an even count, an empty bucket, a request accepted at 23:59 and one at 00:01 Riyadh on a bucket boundary, an `acceptNow` request excluded, a withdrawn request counted but not in the median / learn: yes / owner: claude (handed over by the owner 2026-12-02) / needs: T9
- [x] T11 Visibility and note-guard proof - done when: tests show another tenant's requests absent from every figure, a handler and a requester 403 on `/oversight`, and (phase 5 carry-over) a note planted on a request absent from reassign's reply and the `unassigned` notification / test: the new cases fail when the visibility filter is removed from the oversight read / learn: no / owner: claude / needs: T9, T10
- [x] T12 The 20-request seed - done when: `test/support/oversight-seed.ts` builds 20 requests through the real commands with the clock moved between steps (triage, open on track, at risk, overdue, paused on each side, overdue then paused, closed both ways, logged on behalf, one other tenant), with a table of expected figures in its header comment / test: a test reads `GET /oversight` and every queue over it and matches the table / learn: no / owner: claude / needs: T10, Q3
- [x] T13 Phase demo and handoffs - done when: `test/demo/phase-6.test.ts` runs the exit demos against a listening server, moving the pinned clock and calling the sweep's `tick`, reading the emails from Mailpit, as part of `pnpm check`; `NOT_BUILT` holds no phase 6 operation; the "is live" handoff bodies are written and open on the frontend when slice B merges to `dev` / test: the demo passes in CI, and you run it once yourself / learn: no / owner: claude / needs: T5, T6, T11, T12

## Slices

Each slice is one branch and one PR into `dev`, reviewed as a whole.
Why: about 40 files in total; the owner chose three slices so each review stays near 30 minutes, and the contract ships first so the frontend can mock against it.

| Slice | Branch | Tasks | Ends in |
|---|---|---|---|
| A. Contract | `feat/phase-6a-contract` | T1 | Contract v0.14.0 and its handoff, with this plan |
| B. Alerts | `feat/phase-6b-alerts` | T2 to T6 | Late work alerts the right person once, by the sweep and on reassignment |
| C. Oversight | `feat/phase-6c-oversight` | T7 to T13 | The GC's figures and the lists behind them, proven over the seed, and the demo |

- Slice A carries this plan and the `.product-sync` update, so the plan and the contract merge together.
- T1 is reviewed alone before its handoff opens, because the frontend's oversight mock is built on the v0.1 schema.
- Slice B branches from `dev` after slice A merges; slice C branches from `dev` after slice B merges, because T13's demo needs the alerts.

## Endpoints this phase delivers, in order

The frontend can mock them all from T1; the order is for its switch to the real API.
1. `GET /notifications` already serves every kind; the escalation kinds start arriving with slice A (T4, T6), so the bell needs no new endpoint.
2. `GET /requests?queue=paused_requester|paused_court|at_risk|overdue` (T7, T8), the lists behind the figures.
3. `GET /oversight` (T9, T10), the GC's screen.

## Why the tasks are sliced where they are

- The rule (T3) is apart from the firing (T4) because the rule is pure and tested by a table, while the firing is about transactions and repeats; mixing them hides which one a failing test is about.
- Live figures (T9) are apart from period figures (T10) because the first are derived by the clock engine in the app and the second are plain SQL over stored facts, two different ways of being wrong.
- The queues (T7, T8) come before the figures, so each figure can be tested against its own list.

## Concepts hidden in the tasks

- T4: idempotency, meaning the same work run twice has the effect of running it once; here the unique row is the receipt, and only the transaction that inserted it may notify, so a retried or doubled pass sends nothing twice.
- T4: at-least-once work, meaning a job that crashes is simply run again; it is safe only because of the receipt above, and the "failure after the insert" test proves the receipt and the notification commit or roll back together.
- T8: paging a derived value; the database cannot filter on a status it does not store, so the whole visible open set is read once and the app pages it, with a stated trigger to store it.
- T10: a median is not an average; one request that waited a week moves an average a lot and a median barely, which is why FR-7.1 asks for it, and `percentile_cont` computes it inside the database per bucket.
- T10: dates in a time zone; a bucket is a Riyadh calendar day or week, not a UTC one, so a request accepted at 00:30 Riyadh belongs to that day though UTC says the day before.

## Tasks you write with me reviewing

- T4, because it is the first background job you write: no user is waiting, nobody sees an error, and the only proof it works is a test that runs it twice and kills it halfway; read `sendOutboxEmail` and `removeStaleUpload` first, they are the sweep's existing pattern.
- T10 was listed here for the same reason; the owner handed it to Claude on 2026-12-02, who wrote the hand-computed table first and then the query.

## Where the two sides will most likely disagree

The meaning of each oversight figure: whether an overdue request also counts as at risk, whether a paused late request counts as overdue (Q1), and which period each figure covers.
The frontend's mock was written from the v0.1 schema with no definitions, so it may add `atRisk` and `overdue`, or show a paused request only under paused.
Check early: T1's handoff gives one worked example of six requests with the figure each lands in, and asks the frontend to confirm before slice B ships.

## Risks

- Missed or doubled alerts: the guard is T4's tests (twice, half-way failure, closed under the lock) with mutation checks on this command's own insert and lock, per codebase.md section 8.
- Figure and list drift: a count computed one way and its list another; T9 tests every count against its queue, and both use one classifier.
- Sweep cost (Q2 (a)): every pass recomputes every open clock; the logged escalation duration is the trigger, at 1 second per pass.
- Phase growth: 13 tasks against the roadmap's M; the growth is T8 (the derived queues, Q4) and T11's phase 5 carry-over; if anything goes, it is T8, with Q4 (b).
- Contract churn on the frontend: the `Oversight` schema keeps its keys, but definitions change what the mock should show; T1's worked example is the guard.
- Load-related test timeouts: fixed on 2026-12-02 except S3 under a synthetic disk flood; no phase 6 task uploads in a loop, so watch only, and capture file names on any sighting.

## Retro (2026-12-02)

Drafted for the owner from the merged code on `dev` at `cd5158b`; nothing was committed, and no issue was opened or closed.

### Exit criteria

- Demo, one contract_review alerts its handler at 70%, the GC at breach, and the GC again one working day later, in-app and by email, each once across repeated passes: met, `test/demo/phase-6.test.ts` (first case), run on 2026-12-02 outside VS Code, 7 of 7 passed in 12.4 s.
- Demo, the two triage alerts at 70% of the notice time (in-app) and at notice breach (in-app and email): met, same file (second case), with `src/requests/commands/fire-escalations.test.ts` ("alerts the GC twice during triage").
- Demo, `GET /oversight` over the 20-request seed answers the written table and each count equals its queue's length: met, same file (sixth case), and `test/oversight-seed.test.ts` (counts, workload, time to accept by week and month, each live count against its queue, no other tenant's request in any queue).
- Rule, every alert within 5 minutes (NFR-8), a pass at threshold plus one minute fires and minus one minute does not: met, the demo's third case (70% and breach) and `fire-escalations.test.ts` ("fires at 70% of the SLA counted in working time, with a pause taken out"); the per-minute edges of all five levels are in `src/requests/core/escalation-rule.test.ts`.
- Rule, paused at 69% does not alert, and alerts once after it resumes and crosses 70% (FR-6.4): met, the demo's fourth case and the rule table in `escalation-rule.test.ts`.
- Rule, no level twice, including across reassignment, and a request reassigned past 70% alerts its new handler once (FR-6.6): met, the demo's fifth case and the `reassignRequest past 70%` block of `fire-escalations.test.ts` (one minute either side of 70%, paused before and after 70%, after breach, and both orders of the race with the sweep).
- Rule, `GET /oversight` 403 without `oversight.tenant`, nothing from another tenant, a contract-valid reply, `getOversight` out of `NOT_BUILT`: met, `src/oversight/routes.test.ts` (handler and requester 403, contract-valid replies, the 422 period cases), `test/tenant-isolation.test.ts` (`getOversight`), and the demo's last case for `NOT_BUILT`.
- Carry-over, `paused_requester`, `paused_court`, `at_risk`, and `overdue` stop answering an empty page: met, `src/requests/paused-reads.test.ts` ("the paused queues", including the request overdue when it paused) and `src/requests/derived-queues.test.ts`; `UNBUILT_QUEUES` is gone.

### Changes versus plan

- Slices: the owner chose three PRs instead of the planned two, contract first (#45), alerts (#46), and oversight (#47), so each review stayed near 30 minutes and the frontend could mock against v0.14.0 before any code landed.
- T4 was written by the owner as planned; at the owner's request the implementer then applied six review fixes: a per-request isolation test, a hand-computed NFR-8 instant, a comment on why the withdraw race waits (`FOR KEY SHARE`), a tenant with no GC logged once per pass instead of once per request, a `warn` log for a pass over 1 second, and a compile-time map from emailed level to template.
- T10 was handed to Claude by the owner; the hand-computed table was written first, then the query.
- T3 added `reachedAfterCounted` to `src/core/clock-engine/deadline.ts`, because 70% of an SLA can fall between two whole minutes and `reachedAt` takes whole minutes only.
- Slice B review: `hasReached` was extracted from the rule (`254fc71`), so reassign asks "is this past 70%" directly instead of calling `dueEscalations` with a made-up GC ID and no fired levels.
- Slice B review: the escalation listing reads each tenant inside its own try/catch (`c7fe4a7`), because one tenant's unreadable calendar stopped every tenant's alerts.
- Slice C review, must-fix (`f21908e`): the period queries read through `visibleRequests` instead of their own tenant filter (design.md, "the only way to read tenant data"), and `listRequests` reads `now()` once per call, so a queue and its items cannot disagree when time moves between two reads.
- Contract v0.14.1 (`f25f561`, owner 2026-12-02): the default period is exactly 90 days counting `to` (it was 91), and a period over 731 days is 422 `invalid_value` on `from`.
- T7 reported typecheck green but it was red; T8 fixed it in `src/requests/paused-reads.test.ts`.
  The cause is a report written without the command's output; the habit already in CLAUDE.md ("show the output") is the fix.
- One full run in slice B exited 1 with every test passing; it did not come back in three or more runs (see notes below).

### What the build taught us

One lesson: a second way to read tenant data appears quietly when a query is "just SQL".
- The period figures were plain SQL over stored facts, so they got their own `tenant_id` filter, which is correct today and wrong in phase 8, where a section manager's scope is narrower than the tenant.
- The assumption was reasonable: the GC sees the whole tenant, so tenant filter and visibility are the same rows now.
- The signal that would have caught it earlier: a query in a feature other than `requests` that names `requests` in `FROM` without `visibleRequests`.
- The sweep is the one deliberate exception: it lists live requests of every tenant with no actor, then scopes each later read and write to the row's tenant; design.md now says so.

### Edits to design and codebase docs

- `docs/design.md` section 2: the sweep is the one reader outside the visibility builder, and what it recomputes each pass.
- `docs/design.md` section 5: the escalation step of each pass (every live clock, one transaction per request, one tenant at a time).
- `docs/design.md` section 7: the sweep cost trigger is now logged (`warn` over 1 second), and the derived-list cost covers `at_risk`, `overdue`, and the oversight figures as well as triage.
- `docs/codebase.md` section 4: `live-requests.ts` is a public read file of `requests`, since `oversight` counts its figures from it.
- `docs/codebase.md` section 5: the escalation listing catches per tenant, a third catch point beside the error handler and the sweep's per-item catch.
- `docs/codebase.md` section 7: the sweep's system-wide listings are the exception to "every query takes `tenantId`"; a list filtered by a derived value pages in the app, a stored one in SQL.
- `docs/codebase.md` section 10: the sweep pass fires escalations before it sends emails.
- No ADR: Q2 stayed at (a), so nothing hard to reverse was decided.

### Decisions

- Q1 to Q4 (a), as written under each question above.
- Three slices instead of two (owner).
- Contract v0.14.1 period rules (owner): exactly 90 days by default, at most 731.

### Notes decided (proposed, for the owner to confirm)

- (a) A GC who handles a request gets no `sla_breached` (FR-6.7), but may get `sla_breached_escalated` if the request is reassigned before that level: phase 8, because phase 8 rewrites who receives each level once section managers exist, and the rule for "who was the handler when the level was due" belongs there.
- (b) The full run that exited 1 with every test passing: later, as a watch item; on the next sighting keep the whole output and the vitest exit reason, since three clean runs leave nothing to reproduce.
- (c) Workload rows for handlers who may no longer be assignable (deactivated or role removed with work still open): phase 9, which owns deactivation and handover; today a row only appears while the handler has open work, which is the truth the GC needs.
- (d) `acceptNow` is detected by `accepted_at = submitted_at`: later, with a trigger; it holds while `createRequest` is the only command that writes both in one transaction, and a stored flag replaces it if a second such path appears.
- (e) The "open pause of this kind" rule lives in JS (`live-requests.ts`) and SQL (`list-requests.ts`): drop, because `test/oversight-seed.test.ts` compares each paused count with its queue, so a drift fails a test.
- (f) Q2 trigger, a pass over 1 second logs `warn`: later, standing trigger; when it fires, store `next_check_at` with an ADR, computed by the same `dueEscalations`, which already returns the next due instant.
- (g) Frontend confirmation of the worked example in #54: next phase, checked in phase 7's sync before planning; no reply yet.

### Carry-overs

- Phase 7: read #54 to #56 for a reply on the worked example and the figure definitions before planning.
- Phase 8: the escalation recipient rule for a request the GC handled (note a), section scope for `GET /oversight` (403 today).
- Phase 9: workload rows for handlers no longer assignable (note c).
- Standing triggers: sweep pass over 1 second (note f), a second same-instant accept path (note d).
- `.product-sync`: `contract_sha` is still `e4b593e` (v0.14.0); it moves to the v0.14.1 commit in a sync commit on `dev`.

### Issues

- From the frontend on this repo: none newer than #41 this phase; `last_issue_seen: frontend=41` stays.
- Handoffs opened on the frontend this phase: #54 (contract v0.14.0), #55 (escalation alerts live), #56 (oversight live and v0.14.1); all open, no comments yet.
- Older handoffs still open on the frontend: #24 to #27 (phase 3 and 4 commands live) and #49 to #53 (phase 5); the frontend closes them, so this retro closes nothing.
- Contract changes this phase: v0.14.0 (handoff #54) and v0.14.1 (covered in #56); none is missing a handoff.

### Learning

Left for the owner: not written to `~/notes/learning-log.md`.
Search term for the lesson: "idempotency key receipt pattern" (the escalation row as receipt).
Next likely integration mistake: the frontend's oversight screen counting an overdue paused request only once, under paused, if it skipped #54's worked example.
