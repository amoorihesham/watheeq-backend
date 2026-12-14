# Phase 8 - Sections (backend)

Inputs: [roadmap.md](../roadmap.md) phase 8 and section 4, [prd.md](../prd.md) J1 step 4, J5 to J7, FR-R6, FR-R10a, FR-R11, FR-R12, FR-1.8, FR-1.9, FR-5.9 to FR-5.11, FR-6.2, FR-6.7, FR-6.8, FR-7.2, [design.md](../design.md), [codebase.md](../codebase.md), [decisions/](../decisions/) (ADR 0003, 0005, 0008 most), [test-profile.md](../test-profile.md), [phase-7.md](phase-7.md) retro and [phase-7.notes.md](phase-7.notes.md), phase 6 retro note (a), contract [openapi.yaml](../../contracts/openapi.yaml) v0.16.13 at `0fe9906`.
Status: gate 1 approved 2026-12-14 (Q1 to Q6 answered); away mode not set; slices A (#54), B1 (#55), B2 (#56) merged; building slice C.

## Goal

Sections and their managers work everywhere they matter: who sees a request, who approves it, who is told it waits for approval, who is alerted when it breaches, and a scoped oversight view.
A request belongs to the section its handler was in when it was accepted or last reassigned, and that stored section decides every section rule.
A tenant with no sections keeps working exactly as today (FR-1.8).

## Exit criteria for this side

- Demo, run by `test/demo/phase-8.test.ts` against a listening server: a section manager approves a contract_review stamped with their section, is refused (404) one stamped with another section, and gets 404 for an investigation handled by a handler of their own section.
- Demo, same file: with the clock pinned past the deadline, a breach on a contract_review stamped with a section alerts its manager in-app and by email, and the same breach on an investigation alerts the GC instead (FR-6.8).
- Rule: nothing a section manager sees includes or counts an investigation they do not handle themselves: no request read, list, queue, oversight figure, or workload row (FR-R11, FR-7.2), proven by a test that walks every request operation as a section manager.
- Rule: adding a handler who already belongs to a section to a second one is refused with 409 `handler_in_other_section` (FR-1.9).
- Rule: moving a handler to another section leaves their requests with the old section; reassigning a request stamps it with the new handler's section.
- Rule: a tenant with no sections receives, assigns, approves, and escalates exactly as before (FR-1.8 check); the existing phase 3 and phase 6 tests pass unchanged.
- Rule: every new operation is 403 for a role without its permission, never reaches another tenant's data (NFR-3), answers contract-valid replies, and has left `x-status: planned`.

## Issues from the other side

Sync result: `last_issue_seen: frontend=41`; no issue on this repo is newer than #41, and every issue up to #41 is closed.
- Nothing the frontend asked for belongs to this phase.
- Our handoffs #58 and #59 (phase 7) and the older #24 to #27 and #49 to #56 are still open on the frontend, for them to close; no reply blocks this phase.
- `contract_sha` is `0fe9906` (v0.16.13) and the contract has not changed since.

## Carry-overs into this phase

- Phase 7 note (h): `section_manager` is grantable and acts as a plain handler; this phase gives it a section, the section path of approval, the approval notice, and the section oversight view (T4, T9 to T15).
- Phase 6 note (a): the escalation recipient rule for a request the GC handles; T13 settles it with the section rules (default below).
- Phase 6 carry-over: section scope for `GET /oversight`, which answers 403 to a section manager today (T15).
- Phase 7 promoted lessons that apply here: lock a row other tables point at with `FOR NO KEY UPDATE`, never `FOR UPDATE`; a guard with more than one caller gets a race or refusal test per caller, each mutation-checked at that caller; every request number, string, and array has a bound in the contract.
- Standing triggers: sweep pass over 1 second (phase 6 note f), watched in T13 because the escalation pass gains one section read per tenant; phase 7 notes (a) and (b) unchanged.
- Phase 7 note (g), the private actor helper copies: folded into `test/support/actors.ts` only if one of those three test files is touched.
- Phase 7 note (f): `handOverOpenWork` now also clears the section stamp (T8), so phase 9's deactivation inherits it.
- Phase 9 (the handover to a new GC, which replaces `appointGc`'s 409 `gc_already_appointed`): the new GC leaves their section in the same step, as T7 makes `appointGc` do; recorded for the phase 9 plan, not built.
- `.product-sync` moves to `phase: 8` with this plan; `contract_sha` moves in a sync commit after slice A merges.

## Open questions

Each one shapes the system; the owner writes the resolution under each.

- **Q1. What happens to a section when its manager loses the section manager role.**
  Scenario: the Tenant-Admin removes the section manager role from Mona, who manages "Commercial" with three handlers and two requests waiting in Approval.
  (a) Refuse the removal with 409 `manages_section` until the GC names a new manager or deletes the section. Cost: the Tenant-Admin is stuck until the GC acts, a new code, and phase 9's deactivation cannot reuse it, because a leaver's deactivation must never be refused.
  (b) Delete the section in the same step; its handlers become section-less, so their approvals and breaches go to the GC. Cost: the GC loses the grouping and must rebuild it by hand.
  (c) Keep the section without a manager; until the GC names one, the section behaves as "no section" for approval and breaches (they go to the GC), and the section list shows `manager: null`. Cost: `Section.manager` becomes nullable in the contract (not yet built, so not breaking), and every section rule handles a missing manager.
  Pick: (c); people leave, the grouping survives, nothing waits on a person, and phase 9's deactivation calls the same step. I'd switch to (a) if the owner reads FR-1.8's "each with one manager" as a rule that may never be broken, even for a day.
  Resolution: (c), owner 2026-12-14. When a manager loses the section manager role, the section stays without a manager; its approvals, approval notices, and breaches go to the GC until the GC names a new manager, and `Section.manager` is nullable in the contract.
- **Q2. What a section manager may do on a section request they do not handle.**
  Scenario: Sara, in Mona's section, moves a contract_review to Approval; an earlier send-back reason sits in an internal note, and Mona opens the request to decide.
  (a) Read everything legal reads (thread, internal notes, history, attachments), write internal notes, approve, and send back; no stage moves, no thread messages to the requester, no pauses. Cost: one more relationship in four policies (`canReadInternalNotes`, `canReadHistory`, `canPostInternalNote`, approve and send-back).
  (b) Read the thread and approve or send back only. Cost: Mona cannot see why the request was sent back last time, which is an internal note, so she approves blind.
  (c) Every right the assigned handler has. Cost: two people can move and pause the same request, and the requester gets messages from someone they never dealt with.
  Pick: (a); approval needs the internal record, and the work itself stays with one handler. I'd switch to (c) if the pilot's section managers routinely step in to finish their handlers' work.
  Resolution: (a), owner 2026-12-14. On a request of their section that they do not handle, a section manager reads everything legal reads (thread, internal notes, history, attachments), posts internal notes, approves, and sends back; they do not move stages, write thread messages to the requester, or pause the clock.
- **Q3. Whether section figures follow people or stay with the section.**
  Scenario: in March, Omar moves from "Commercial" to "Disputes" with 4 open requests and 20 closed this quarter; the Commercial manager reopens the quarter's oversight view.
  (a) Figures follow current membership: Omar's open and closed requests now count under Disputes, and Commercial's quarter shrinks. Cost: a section's past figures change when people move; nothing new is stored.
  (b) Store the section on each request when it is accepted or reassigned, and count past figures by that. Cost: a new column, written by accept, reassign, and the handover, and a mismatch with visibility, which FR-R10a defines by the current section.
  Pick: (a); visibility already follows current membership, and one rule for "what is in my section" is easier to trust. I'd switch to (b) if the GC compares sections' performance across quarters.
  Resolution: (b), refined as "the stamp wins everywhere", owner 2026-12-14. Each request stores its section when it is accepted (accept, and logging with `acceptNow`), equal to the handler's section at that moment, or none for a section-less handler. That stored section alone decides section manager visibility, approval and send-back rights, the approval notice, the breach recipient, the section queues, and every section oversight figure, live and period. Moving a handler to another section does not move their requests; a reassignment stamps the request with the new handler's section at that moment, and phase 7's handover to the GC clears it, since the GC is never in a section. FR-R10a in prd.md and the data model in design.md change to say so (T1).
- **Q4. Whether the approver is told that work is waiting for them.**
  Scenario: Sara moves a contract_review into Approval on Sunday at 10:00; today nobody is notified, and the SLA keeps running in Approval (FR-6.10).
  (a) Nothing new; the approver finds it in their open list. Cost: the contract has no Approval filter, so Mona scans her whole section, and an approval can wait until breach.
  (b) A notification `approval_requested` to the approver (the section manager, or the GC for an investigation, a section-less handler, or a manager handling or having filed the request). Cost: a notification kind (migration), one write in `moveRequestStage`, and the frontend renders one more kind.
  (c) A new queue `awaiting_approval` in `GET /requests`. Cost: a contract addition and a list the frontend must place; nothing pushes the approver.
  Pick: (b); approval moves from the GC to a new person in this phase, and a quiet hand-off is where requests go late. I'd switch to (a) to keep the phase at the roadmap's size, recording (b) as a follow-up.
  Resolution: (b), in-app and by email, owner 2026-12-14. Each move into Approval sends `approval_requested` in-app and by email (like `sla_breached`) to the manager of the request's stamped section, or to the GC for an investigation, a request with no section, a section with no manager, or a request the manager handles or filed (the cases where the manager's own approval would be `self_approval`); the email carries one link to the request, and the test profile page lists it.
- **Q5. Whether a new approver is told about requests already waiting in Approval.**
  Scenario: two contract_reviews of "Commercial" sit in Approval, and Mona was told about both (Q4); on Tuesday the GC names Ali the new manager (or Mona loses the role under Q1 (c), or the section is deleted and both fall back to the GC); Ali can now approve them, but nothing tells him they exist, and no queue filters Approval.
  (a) Tell nobody; the new approver finds them in the section's `open` list. Cost: nothing to build; an approval can wait unseen until it breaches, which is the late hand-off Q4 was chosen to prevent.
  (b) When the approver of a request in Approval changes (a manager replaced or named for a section that had none, a manager removed, a section deleted, or the request reassigned to a handler of another section), send the new approver one `approval_requested` per waiting request, in-app and by email, in the same transaction. Cost: one call from `updateSection`, `deleteSection`, `removeRole`, and `reassignRequest` into the notice of T12 (task T12b, about 8 files), and a burst of emails when a large section changes manager.
  (c) Send the new approver one summary notification per change, naming the count. Cost: a second notification kind and email template, and the count is stale the moment one is approved.
  Pick: (b); it reuses Q4's notice and closes the gap Q1 (c) and Q3 (b) open, at pilot sizes of a few requests in Approval. I'd switch to (a) if the owner prefers to keep the phase at its current size and accept the gap until an Approval queue exists.
  Touches T12b only; nothing else waits on it.
  Resolution (2026-12-14): (b). When the approver of a request in Approval changes (manager replaced, manager removed, section deleted), the new approver gets one `approval_requested` per waiting request, in-app and by email; T12b is in, in slice D.
  Slice A review (2026-12-14), same intent, two more triggers: a manager named for a section that had none moves the approver from the GC to that manager (`updateSection`), and a reassignment of a request in Approval that changes its approver (`reassignRequest`) notifies the new approver.
  `appointGc` of a section's manager changes no one's inbox (the appointee was the approver and stays it), so it is not a trigger.
- **Q6. Which validation code a list with too many items gets.**
  Scenario: the GC builds "Commercial" and sends 101 `handlerIds`; the contract caps the list at 100 (the contracts standard bounds every array), and the validation has no code for a list that is too long.
  (a) Add two codes to `FieldErrorCode`, `too_many` (more items than `maxItems`) and `too_few` (fewer than `minItems`), and map the two Ajv keywords to them. Cost: two new values the frontend translates; additive, so not breaking; every later array bound reuses them.
  (b) Reuse `too_long`. Cost: the code now means "text too long" and "list too long", so the frontend cannot word the message without knowing the field's type.
  (c) Reuse `too_large`. Cost: it means a number out of range, and the same ambiguity.
  Pick: (a); one code should mean one thing. I'd switch to (b) only if the frontend wants no new strings.
  Resolution (2026-12-14): (a). `too_many` for maxItems and `too_few` for minItems; one code means one thing.

## Defaults taken in this plan (override any of them)

Sections and membership:
- Sections are managed with `team.manage` (GC, Tenant-Admin), reads included.
  Why: ADR 0008 and the phase 7 default already chose `team.manage` over FR-R6's "the GC"; flagged again, not reopened.
- `listSections` lists every section for `team.manage`, and only the caller's own section for a section manager (`oversight.section`); anyone else is 403.
  Why: the section oversight screen needs its section's name, and a section manager has no reason to see the others.
- Data: a `sections` table (name, created at) and a `section_members` table keyed by `(tenant_id, user_id)` with an `is_manager` flag and a partial unique index on one manager per section.
  Why: the primary key enforces FR-1.9 (one section per person) in the database; membership stays out of `users`, which `auth` and `users` own (codebase.md section 4); a managerless section (Q1 (c)) is simply one with no manager row. design.md's `section_id?` on `User` changes to match (T1).
- A person is in at most one section, as its manager or as a handler; a manager listed in another section, or a handler already in one, is 409 `handler_in_other_section`.
  Why: `Me.sectionId` and `User.sectionId` are single values, and one code covers FR-1.9 for both.
- The manager must be an active user holding `section_manager` and not `gc`; each handler must be an active user holding `handler` and not `gc`; otherwise 422 `handler_not_eligible` on `managerId` or `handlerIds`, which also covers an unknown or another tenant's user ID.
  Why: same eligibility words as accept; the GC never being in a section is what lets the handover clear the stamp (Q3).
- `managerId` stays required in `SectionInput`: naming a manager is how a managerless section gets one back; only the `Section` reply's `manager` is nullable (Q1).
- The manager may not appear in `handlerIds` (422 `invalid_value`); `handlerIds` has `uniqueItems` and `maxItems: 100`; `name` is trimmed, 1 to 100 characters, with a pattern that refuses control characters.
  Why: the contracts standard (bounds, and a pattern on text that reaches an audit event).
- Section names are unique per tenant, compared case-insensitively after trimming; a repeat is 409 `section_name_taken`, a new code.
  Why: two sections called "Commercial" make every picker ambiguous.
- `updateSection` replaces the name, manager, and handler set as given (PUT); anyone left out leaves the section, and their requests keep the section's stamp (Q3).
- Membership goes only when the person loses `request.work` (phase 7's handover): the membership row is deleted in the same transaction.
  A manager who loses `section_manager` but keeps `handler` stays a member with `is_manager` cleared (`User.sectionId` unchanged), and the section becomes managerless (Q1 (c)); a manager with no other work role loses `request.work` too, so they leave and their open requests are handed over to the GC with the stamp cleared.
  Decided 2026-12-14 (tech lead): a member must stay eligible for their position, so a handler member (not the manager) who loses `handler` leaves the section even if `section_manager` keeps them working, and a manager who loses `section_manager` without holding `handler` leaves; a manager who loses `handler` but keeps `section_manager` stays the manager.
  The `role.removed` event is the only event written; one change, one event.
- The GC is never in a section (the reason the handover can clear the stamp): `appointGc` removes the appointee's membership in the same transaction (a section they managed becomes managerless), and their open requests, handled like any GC's, carry no stamp; T7 builds it, since `appointGc` is already live.
  Why: slice A review; appointGc exists today, so slice B is the first moment a GC could otherwise sit in a section.
  `section.updated` is not written for it; `gc.appointed` is the only event.
- Audit codes `section.created` and `section.deleted` (`name`, `manager`, `handlers`), and `section.updated` (`fromName`, `toName`, `fromManager`, `toManager`, `fromHandlers`, `toHandlers`), `targetType` `section`; people are IDs stored and `PersonRef`s at read time, per the phase 7 Q4 shape; `manager` may be null.
  Why: FR-R12 asks for every team change; the section name is a team label like a calendar day's label, not personal data.

The section stamp (Q3):
- `requests.section_id` is written by exactly three queries: `updateAcceptedRequest` (accept), `insertRequest` (logging with `acceptNow`), and `updateRequestHandler` (reassign and the handover); each takes the section as a required parameter.
  Why: a new path that sets a handler cannot compile without deciding the stamp, so no writer is forgotten silently.
- Investigations are never stamped: a database `CHECK (service_type <> 'investigation' OR section_id IS NULL)`, and the stamping read returns null for an investigation.
  Why: the null stamp sends every investigation down the GC path (approval, notice, breach) with no extra rule, and a check in the database is the one guard no writer can skip (FR-R11, FR-5.10, FR-6.8). Visibility does not repeat the condition, so the check is mutation-testable on its own (T2) and T16 proves the whole rule.
- Deleting a section clears the stamp of every request that carried it (`section_id` set to null), open and closed alike; those requests then go to the GC for approval and breaches, and leave every section figure.
  Why: the owner's expectation, and it needs no "deleted section" state anywhere.
- The foreign key `(tenant_id, section_id) REFERENCES sections ON DELETE SET NULL (section_id)` is the backstop; `deleteSection` itself first clears the stamps (locking those request rows), then deletes the members, then the section.
  Why: requests first, then sections, is the order every request command already follows (request row, then the section it reads), so a delete racing a reassign waits instead of deadlocking.
- Reading the handler's section for a stamp takes `FOR KEY SHARE` on the section row.
  Why: the stamp's foreign key takes that lock anyway; taking it in the read means a section deleted at the same instant either waits for the stamp and then clears it, or is gone and the stamp is null, never a 500 from the foreign key.
- No other lock guards membership for the stamp: a handler moved at the same instant as an accept gets a stamp of the section they were in when the accept read it, which is a valid order of the two actions.
- Backfill: none is needed; migration 0026 adds the column as nullable, and no section exists before it, so every existing request's "current handler's section" is null; T8's schema test asserts every existing row is null after the migration.
- `RequestDetail` gains no `sectionId` field this phase.
  Why: no exit criterion needs it; it is an additive field the frontend can ask for.

Contract text for behaviour built in a later slice:
- Every sentence of the contract that describes behaviour a later slice builds carries a marker sentence "Arrives in a later version; until then <current behaviour>.", and the task that builds the behaviour removes the marker in its own patch bump (`grep -n "Arrives in a later version" contracts/openapi.yaml` lists what is not live).
  Why: the frontend learns what is live by comparing contract versions, so a described but unbuilt rule must not read as live; operations still marked `x-status: planned` need no marker.

Rights, notices, and alerts (all read the stamp):
- Visibility (FR-R10a as reworded in T1): a section manager also sees each request stamped with the section they currently manage; the check is a subquery exported by `legal-team/section-membership.ts` and used inside `visibleRequests`, behind `oversight.section`.
  A former manager loses that access at once, and a new manager sees the section's whole history, open and closed.
- Request policies stay pure: `RequestFacts` gains `sectionManagerId`, the current manager of the request's stamped section (null when the stamp is null or the section has no manager), loaded with the request row by `request-detail.ts`, the request list, and each command.
- Approval (FR-5.9 to FR-5.11): the GC keeps `request.approve_any`; a section manager approves and sends back with `request.approve` when they are `sectionManagerId`.
  Refusal order: 404, 409 `not_in_approval`, 403, then 409 `self_approval` when that manager is the request's handler or requester; `allowedActions` never offers an approve the server would refuse.
- Approve and send-back take no lock beyond the request row they already lock.
  Why: the right now comes from the request's stamp, which only commands holding that same row lock change; the manager row is read once, and a manager change committed before the read is seen, while one committed after it orders the approval first, which is a valid outcome. The phase's earlier `FOR SHARE` default on the membership is dropped; T11 keeps a test that an approval after the manager change has committed is refused.
- A section manager who filed a request is its requester there: the requester rules win, so they get no internal notes on it.
- The approver, for the approval notice (Q4) and the self-approval rule: the current manager of the stamped section; the GC when the stamp is null, the section has no manager, or the manager is the request's handler or requester (the same cases where the manager's own approval is `self_approval`).
  One `approval_requested` per entry into Approval, in-app and email; a send-back and a second move into Approval notify again.
- Escalation recipients (FR-6.2, FR-6.7, FR-6.8), judged when the level fires from the current handler and the stamp:
  - `sla_at_risk`: the handler, as today.
  - `sla_breached`: the current manager of the stamped section; the GC when the stamp is null (section-less handler, investigation, deleted section), the section has no manager, or the manager is the handler; skipped when that recipient is the handler.
    A manager who only filed the request still gets the breach alert; the requester rule applies to approval, not to breach.
  - `sla_breached_escalated`: the GC, skipped when the GC is the handler.
  Why: phase 6 note (a) asked "who was the handler when the level was due"; the receipt row already makes each level fire once, so judging at fire time is enough, and a request reassigned away from the GC before the last level alerts the GC correctly.

Oversight and lists (all read the stamp):
- Oversight scope: a caller with `oversight.tenant` gets `scope: tenant` (the GC, even if also a section manager); otherwise a caller with `oversight.section` who manages a section gets `scope: section` with its `sectionId`; anyone else, a manager of no section included, is 403.
- The section set is "requests stamped with the section"; every section figure, live and period, counts it; `waitingTriage` and `triageOverdue` are always 0 (a request in triage has no stamp); workload rows are the handlers of open requests in the set, which can include a handler who has since moved to another section.
- For a caller whose oversight scope is a section, the figure queues of `GET /requests` (`triage`, `open`, `at_risk`, `overdue`, `paused_requester`, `paused_court`, `closed`) hold exactly the section set; the manager's own investigations stay in `assigned_to_me`, and requests they filed stay in `mine`.
  Why: the contract promises each list holds exactly what its figure counts, and FR-7.2 excludes investigations from every list.
- A section manager has no triage powers this phase; routing and triage by section managers stay on the PRD's Later list (with issue #41's optimistic concurrency).

Locks, each with its own mutation check at its own caller:
- Section commands lock the section row `FOR NO KEY UPDATE` (members and requests point at it; `deleteSection` uses `FOR UPDATE`, since it removes the row), then read each named user `FOR SHARE`, then write members; `removeRole` keeps its user lock, then deletes the membership row; users are always locked before member rows, so no cycle forms.
- A handler added to two sections at once: the `section_members` primary key is the guard, written with `ON CONFLICT DO NOTHING`, and no returned row is 409.
- Two sections created with one name at once: the unique name index is the guard, the same way.

Other:
- Section reads (`listSections`) and the membership read live in `legal-team/`, the folder codebase.md reserved for sections; the stamp writers stay in `requests/`, which owns the `requests` table, and read the section through `legal-team/section-membership.ts`.
- The test profile seeds one section, "Commercial", with a new manager `manager@acme.sa` and a new handler `commercial@acme.sa`; the two existing handlers stay section-less, so every deadline and alert the profile promises today is unchanged.
  Why: the frontend needs a section manager to test against, and a promise that silently changes recipients would break their e2e tests.
- No new dependency and no ADR: the stamp is a nullable column and every answer is reversible within the contract's versioning; the stamp's semantics are written in design.md instead.

## Mini design

Data:
- Migration 0024 (T2): `sections (tenant_id, id, name, created_at)`, primary key `(tenant_id, id)`, unique index on `(tenant_id, lower(name))`; `section_members (tenant_id, user_id, section_id, is_manager)`, primary key `(tenant_id, user_id)` (FR-1.9), composite foreign keys to `users` and `sections` (members deleted with the section), unique index on `(tenant_id, section_id) WHERE is_manager`.
- Migration 0026 (T8): `requests.section_id uuid NULL`, foreign key `(tenant_id, section_id) REFERENCES sections (tenant_id, id) ON DELETE SET NULL (section_id)`, `CHECK (service_type <> 'investigation' OR section_id IS NULL)`, and an index on `(tenant_id, section_id) WHERE section_id IS NOT NULL` for the section reads.
- Migration 0027 (T12): `notification_kind` and `email_template` gain `approval_requested`; the email is a request email, so `outbox_emails_request_matches_template` includes it.
- `AuditEvent.targetType` in `record-audit-event.ts` gains `section` (T2).

Contract (v0.17.0, T1; minor, nothing breaking):
- `listSections`, `createSection`, `updateSection`, `deleteSection`: permissions, the refusal order, `section_name_taken`, `handler_in_other_section`, `handler_not_eligible` on `managerId` and `handlerIds`, bounds on `SectionInput` (`name` pattern, `handlerIds` `uniqueItems` and `maxItems: 100`), and what delete does to stamped requests.
- `Section.manager` becomes nullable (Q1 (c)); not breaking, since no section operation is built yet.
- `removeRole`: removing `handler` drops the membership; removing `section_manager` leaves the section without a manager (Q1).
- `acceptRequest`, `createRequest` (`acceptNow`), `reassignRequest`, `removeRole` (handover): the request takes its handler's section at that moment, and investigations take none (Q3).
- `getRequest` and the request list: the section manager's visibility by stamp and what they may do (Q2).
- `approveRequest`, `sendBackRequest`, `RequestAction`: the section path by stamp and the live 409 `self_approval`.
- `moveRequestStage`: the `approval_requested` notice and who receives it (Q4).
- `getOversight`: the section scope, its 403 rule, the stamped set, zero triage figures, and workload rows that may include a handler now in another section; `listRequests`: what the figure queues hold for a section-scope caller.
- `Notification.kind`: `approval_requested` (in-app and email) and `sla_breached` going to a section manager; the email link list gains `approval_requested` (`/requests/{id}`).
- `AuditEvent`: the three `section.*` codes and their keys.
- `Me.sectionId` and `User.sectionId`: the section the person manages or belongs to now (membership, not the stamp).
- `FieldErrorCode` gains `too_many` and `too_few` (Q6); `ProblemCode` gains `section_name_taken`; `self_approval` and `handler_in_other_section` leave the "reserved" list.
- The `legal-team` tag table gains the four section operations and the roles allowed.

Product and design docs (T1):
- prd.md FR-R10a: "requests whose section, set when the request was accepted or last reassigned, is the section the manager leads, other than investigations"; its check keeps the same two cases; FR-7.2 and FR-6.2 gain one line on the stored section.
- design.md: `Section ─< SectionMember → User` instead of `User.section_id`; `Request ── section?` stamped at accept and reassign; the "copied versus read live" line names the section as copied, like the SLA.

## Tasks

Every endpoint task also: registers the operation in `legal-team/routes.ts` with `registerOperation`, adds a route test that validates the reply against the contract, adds its case to `CASES` in `test/tenant-isolation.test.ts`, removes the operation's `x-status: planned`, and bumps the contract's patch version.
Every refusal test asserts that no row and no audit event was written.
Every task is ticked only after `pnpm check` passes, run outside VS Code, with its last lines in the report.

- [x] T1 Contract v0.17.0, docs, and handoff - done when: every item of the mini design's contract list is in `openapi.yaml` with `info.version` 0.17.0, prd.md and design.md carry the changes listed above, the owner reviews T1 alone, and only then a `handoff` issue opens on the frontend with the section operations by role, the stamp rule with one worked example (Omar moves section, his open request stays), what a section manager sees and may do, the queue rule for section scope, the new code and notification kind, and one `data` example per `section.*` code / test: `pnpm --package=@redocly/cli dlx redocly lint contracts/openapi.yaml` reports no errors; `pnpm vitest run src/platform/contract src/core/refusal.test.ts test/contract-coverage.test.ts` and `pnpm typecheck` pass / needs: Q1 to Q4
  Contract and docs committed e4535da and 59a8b4e (review fixes); owner approved the contract 2026-12-14; merged in #54; handoff watheeq-front#60 opened 2026-12-14.
  Slice A review findings fixed in the commit after e4535da.
  Handoff notes beyond the done-when list: (1) behaviour change without a schema change: a section manager's figure queues hold the stored set, so a request they handle that has no section, or another section's, leaves `open` and the other figure queues and appears only in `assigned_to_me`; (2) the frontend must update exhaustive switches for the new `Notification.kind` `approval_requested`, the new field codes `too_many` and `too_few`, and the new problem code `section_name_taken`; (3) a screen shows approve from `allowedActions` only; (4) every `Arrives in a later version` sentence in the contract marks behaviour not live yet, and is removed by the task that builds it.
- [x] T2 Sections schema - done when: `migrations/0024_sections.sql` creates `sections` and `section_members` per the mini design, `pnpm db:migrate` and `pnpm db:types` are rerun, and `targetType` gains `section` / test: `test/sections-schema.test.ts`: a second membership row for one user is refused; a second manager row for one section is refused; a member in another tenant's section is refused by the composite key; deleting a section removes its members; `pnpm check` passes with the regenerated schema / needs: T1
  Slice B review: migration 0025 (`0025_section_name_bounds.sql`) adds `CHECK (char_length(name) <= 100)` and the contract's control-character pattern as a Postgres regular expression, with schema cases for each; the stamp migration is now 0026 and the notice migration 0027.
  The comment in 0024 that the partial one-manager index also serves member lookups is wrong (it holds managers only; `section_members_section_idx` serves them); 0024 has run and is not edited, and 0025's header says so.
  Migration 0024 and `test/sections-schema.test.ts` (six cases); mutations checked: primary key, one-manager index, and cascade each turn one case red.
- [x] T3 Section rules in core - done when: `legal-team/core/section-rules.ts` normalises and checks a `SectionInput` (trimmed name, manager not among handlers), `legal-team/core/policies.ts` holds `canManageSections` and `canListSections`, and `legal-team/core/section-events.ts` builds the three `section.*` events with exactly the contract's keys, `manager` nullable / test: hand-written tables for the rules and the policies (each role); a test that runs every event builder and fails on any value other than an ID, a code, null, or the section name / needs: T2
  Files in `src/legal-team/core/`: `section-rules.ts`, `policies.ts`, `section-events.ts`, each with its table test; mutations checked: `canManageSections` always true, `canListSections` without `oversight.section`, and the manager-among-handlers check each turn tests red.
  Event data stores `manager` and `handlers` as IDs under the contract's own keys; `listAuditEvents`' `PERSON_KEYS` resolves one string per key, so T5 must teach it a nullable `manager` and a `handlers` array when it makes `section.*` readable.
  Name rule (contract, slice A review): a name of only spaces is `required` (core, after trimming); the empty string is `too_short` from the schema's `minLength` before core runs, so T5's route test must send `""` and `"   "` and expect both codes.
- [x] T4 Membership read and `sectionId` - done when: `legal-team/section-membership.ts` exports the section a user manages or belongs to and a section's current manager; `GET /me` and every `User` reply fill `sectionId` from it / test: `section-membership.test.ts`: a manager, a member, a section-less user, and a managerless section; `me.test.ts` and `get-user.test.ts` gain a member's `sectionId`; `list-users.test.ts` passes / needs: T2
  `legal-team/section-membership.ts` holds `findSectionIdOf`, `findSectionIdsOf` (one read for a page of users), and `findSectionManagerId`; tests in `section-membership.test.ts`, with a member's `sectionId` added to `me.test.ts`, `get-user.test.ts`, and `list-users.test.ts`; mutations checked: the tenant filter and the `is_manager` filter each turn one case red.
  No visibility subquery here: the plan's T9 owns it, and T4's line asks for none, so no mismatch.
- [x] T5 Create and list sections - done when: `createSection` and `listSections` are live per the defaults (permissions, eligibility 422s, `section_name_taken`, `handler_in_other_section` with the `ON CONFLICT` guard, `section.created` in the same transaction), `legal-team/routes.ts` is new and registered in `app.ts` / test: `create-section.test.ts`: success writes the section, members, and one event; each refusal leaves nothing; a handler already in a section is 409 (FR-1.9 check); two sections taking one handler at once end with one 201 and one 409 (mutation: a plain insert in the membership query makes the loser 500); two sections with one name at once end with one 409 (mutation: a plain insert in the section query); a handler and a requester get 403; `list-sections.test.ts`: the GC lists all, a section manager only their own, a managerless section shows `manager: null` / needs: T3, T4
  `createSection` and `listSections` live, contract 0.17.2 (one patch each); files: `legal-team/routes.ts`, `queries.ts`, `list-sections.ts`, `commands/create-section.ts`, `core/section-eligibility.ts`; `PersonKeys` in `core/audit-event-people.ts` now takes `{ shown, shape: 'nullable' | 'list' }` so `section.*` events read back as `PersonRef`s.
  Mutations checked: the `ON CONFLICT` of the member insert, the `ON CONFLICT` of the section insert, the 403 in `createSection`, the scope branch and the 403 in `listSections`, and the tenant filter of `findSections` (the isolation case) each turn tests red.
  Slice B review: per-caller mutation of the `ON CONFLICT` in `insertSectionMembersIfFree`: a plain insert at `create-section.ts` turns only the createSection race test red, and at `update-section.ts` only the updateSection one (see T6).
  Resolved 2026-12-14 (tech lead): the pattern of `SectionInput.name` ends in `*` instead of `+`, contract 0.17.3, so an empty name answers `too_short` alone and `"   "` answers `required` alone; the route test asserts both lists exactly.
- [x] T6 Update and delete sections - done when: `updateSection` and `deleteSection` are live, locking the section row per the lock default and named users `FOR SHARE`, writing `section.updated` with before and after and `section.deleted`; delete removes members and the section (stamps arrive in T8) / test: replacing the manager and handlers moves memberships and writes one event; naming a manager for a managerless section restores it; another tenant's section ID is 404; two updates at once write two events, the second's before equal to the first's after (mutation: drop the section row lock in update-section's own query) / needs: T5
  `updateSection` and `deleteSection` live, contract 0.17.5 (one patch each); files: `commands/update-section.ts`, `commands/delete-section.ts`, helpers in `queries.ts`, routes, and tests.
  Order is 404 (a plain read), 403, then the transaction; update locks the section `FOR NO KEY UPDATE`, then the users `FOR SHARE`, then replaces the members (delete all, insert with `ON CONFLICT`); delete locks `FOR UPDATE`.
  Decided 2026-12-14 (tech lead), as phase 7's no-op role changes: an update that changes nothing (same trimmed name, manager, and handler set) answers 200 with the section unchanged and writes no `section.updated`; an invalid body is still refused. Contract 0.17.6; mutation checked: always writing the event turns the no-change tests red.
  Mutations checked: the update lock, the delete lock, the catch of the name index in `renameSection`, the member-count check of update, the 403 of each command, and the tenant filter of `sectionExists`.
  Slice B review: the in-transaction 404 of `updateSection` and of `deleteSection` each have a race test (a delete held open; the update and a second delete answer 404, nothing written), mutation-checked by removing each line.
  The tenant filter of `lockSectionRow` is reached only when another tenant holds a section with the same ID (the key is `(tenant_id, id)`, and `sectionExists` filters by tenant first), so its tests insert such a pair; removing the filter turns the `updateSection` and `deleteSection` cases red. It stays as defence in depth.
  `renameSection` catches only the unique violation of `sections_tenant_name_key` and rethrows anything else (codebase.md section 5); mutation: a wrong constraint name turns the name race test red.
  The `ON CONFLICT` mutation of `insertSectionMembersIfFree` at `update-section.ts` turns only the updateSection member race test red (T5 note).
  Markers added in the contract for what is not live: `updateSection` and `deleteSection` `approval_requested` notices (T12b completes them) and `deleteSection` clearing stamps (T8 removes that marker).
- [x] T7 Roles and memberships - done when: `removeRole` removes the membership when the user loses `request.work`, and clears only `is_manager` when the user loses `section_manager` but keeps another work role (Q1 (c)), in its existing transaction and lock order; `appointGc` removes the appointee's membership in its own transaction; removes the "Arrives in a later version" marker on `removeRole` (membership) and `appointGc` / test: `remove-role.test.ts`: Sara loses `handler` and leaves her section; Mona, who holds `section_manager` and `handler`, loses `section_manager` and stays in the section as a handler with the section at `manager: null` and her `sectionId` unchanged; a manager holding only `section_manager` loses it and leaves the section with the work handed over; `appoint-gc.test.ts`: appointing a section's manager removes their membership and leaves the section at `manager: null`, and appointing a member of a section removes it; a section update racing the role removal ends with no member lacking the role (mutation: drop the `FOR SHARE` on the user in the section command's own query) / needs: T6, Q1
  `removeRole` and `appointGc` drop the membership through `legal-team/commands/change-membership.ts` (`leaveSection`, `stepDownAsSectionManager`), in their own transactions after the user lock; contract 0.17.7 (two markers removed).
  Mutations checked: `leaveSection` in `removeRole`, `stepDownAsSectionManager` in `removeRole`, `leaveSection` in `appointGc`, and the `FOR SHARE` in `lockSectionCandidates` (the section commands' own query, shared by `createSection` and `updateSection`; removing it turns both race tests red, one per caller's stall point).
  Slice B review (2026-12-14), per-caller mutations of the shared `FOR SHARE` in `lockSectionCandidates`: an unlocked copy at `update-section.ts` turns only the updateSection race tests red (`remove-role.test.ts` and `appoint-gc.test.ts`, one each); at `create-section.ts` only the createSection race tests; the tests already isolated their callers, so none changed.
  `appoint-gc.test.ts` gains the appointGc race against `updateSection` and `createSection` (the appointee ends in no section), mutation-checked the same way.
  Decided 2026-12-14 (tech lead): a member must stay eligible for their position.
  A handler member (not the manager) who loses `handler` leaves the section even if `section_manager` keeps them working (their requests stay with them, no handover); a manager who loses `section_manager` but keeps `handler` becomes a handler member (as before); a manager who loses `handler` but keeps `section_manager` stays the manager; a manager who loses `section_manager` and holds no `handler` (only another work role) leaves; losing `request.work` leaves (as before).
  The `appointGc` contract clause that the appointee's open requests carry no stored section had no stamp behind it yet, so its "Arrives in a later version" marker is back (contract 0.17.9); T8 builds the clearing and removes the marker.
  Built in `removeRole` with `leaveSectionAsHandler`, contract 0.17.8; mutations checked: dropping that call, dropping the `is_manager = false` filter of its query, and the `handler` check before the step-down each turn one test red.
- [x] T8 The section stamp - done when: `migrations/0026_request_section.sql` adds the column, foreign key, check, and index of the mini design; `updateAcceptedRequest`, `insertRequest`, and `updateRequestHandler` take the section as a required parameter; accept and `acceptNow` stamp the handler's section, reassign re-stamps with the new handler's, `handOverOpenWork` clears it; the stamping read takes `FOR KEY SHARE` on the section row and returns null for an investigation; `deleteSection` clears stamps first, then members, then the section; `appointGc` clears the stamps of the appointee's open requests / test: `test/request-section-schema.test.ts`: every row existing before the migration has a null stamp; an investigation with a stamp is refused by the check (mutation: the check removed from a scratch copy turns it red); `accept-request.test.ts`, `create-request-accept-now.test.ts`, `reassign-request.test.ts`, `hand-over-open-work.test.ts` each assert the stamp (a section handler, a section-less one, an investigation, a reassign across sections, a handover to the GC); moving Omar to another section leaves his request's stamp unchanged; `delete-section.test.ts`: open and closed stamped requests end with null stamps; an accept racing the delete of the handler's section ends with a null stamp, never a 500 (mutation: drop the `FOR KEY SHARE` in the stamping read); a reassign racing the delete ends without a deadlock (mutation: delete the section before clearing the stamps); `appoint-gc.test.ts`: appointing a handler who has open requests clears their stamps (appointGc clears the appointee's open-request stamps) / needs: T6, Q3
  Removes the "Arrives in a later version" marker on `acceptRequest`, `createRequest`, `reassignRequest` (the stamp text), `removeRole` (the handover clears it), `deleteSection` (it clears the stamps), and `appointGc` (the appointee's open requests carry no stored section).
  Built: migration 0026; `findSectionStampFor` in `legal-team/section-membership.ts` (membership read, then the section row `FOR KEY SHARE`; null for an investigation); `sectionId` is a required field of `Acceptance` and a required parameter of `updateRequestHandler`; `requests/commands/clear-section-stamps.ts` holds the two clearers (`clearStampsOfSection` for `deleteSection`, called before it locks the section row; `clearStampsOfOpenWork` for `appointGc`); contract 0.17.10, six markers removed.
  Mutations checked: the `FOR KEY SHARE` as an unlocked copy at each of accept, `createRequest` (acceptNow), and reassign turns only that caller's race test red; the clearing after the section lock in `deleteSection` turns the deadlock test red (and so does dropping the clearing, since the foreign key then clears while holding the section); dropping `clearStampsOfOpenWork` in `appointGc`, and keeping the stamp in the handover, each turn one test red; the investigation check made `CHECK (true)` turns the schema case red.
  The accept-versus-delete race test lives in `accept-request.test.ts` (and its two siblings), beside the guard it proves, with the shared `deleteSectionHeldOpen` in `test/support/sections.ts`; `delete-section.test.ts` holds the open-and-closed clearing and the deadlock test.
  The schema test's "before the migration" case checks that a request written without a stamp reads null: no section existed before 0026, so nothing needs a backfill.
  Slice C1 review: `appointGc` cleared the membership before locking the appointee's stamped requests, the reverse of `deleteSection`, so the two could deadlock; it now clears the stamps first (as `removeRole` does). `appoint-gc.test.ts` holds Omar's member row open, starts the appointment and then `deleteSection`, and both finish with Omar GC, no membership, the section gone, and a null stamp. Mutation: `leaveSection` back before `clearStampsOfOpenWork` turns that test red (a deadlock after the 1 s `deadlock_timeout`).
  Migration 0026's header comment names only `deleteSection` as the clearer of stamps; it is not edited, because the runner refuses an applied file whose checksum changed (`platform/db/migrate.ts`). design.md states the three clearers instead.
- [x] T9 Section visibility - done when: `visibleRequests` adds the section manager clause behind `oversight.section`, matching the stamp to the section the actor manages now; `RequestFacts` gains `sectionManagerId`, loaded with the request row by `request-detail.ts`, the request list, and every command that builds facts / test: `visibility.test.ts`: a manager opens a contract_review stamped with their section, gets 404 for one stamped with another, 404 for an investigation of their own handler, keeps access to a request whose handler moved away, has no access to a request of a handler who joined after it was accepted, and loses everything the moment they stop managing; a tenant without sections reads as before; mutation: matching on the handler's membership instead of the stamp turns the moved-handler cases red / needs: T4, T8
  Removes the marker on `getRequest` (the visibility paragraph).
  Built: `managedSectionIds` and `findManagerOfStamp` in `legal-team/section-membership.ts`; `visibleRequests` matches `requests.section_id` against the sections the actor manages now; every command, `getRequestDetail`, history, messages, and the download read load `sectionManagerId` (one read, none when the stamp is null); contract 0.17.11, one marker removed.
  Mutations checked: the handler's-membership match (three cases red), the `oversight.section` check, and the `is_manager` filter each turn one or more tests red.
  The tenant filter of `managedSectionIds` turned no test red at first (user IDs never collide); a case with a same-ID section in a second tenant and that tenant's manager ID under the first tenant's ID now turns it red when the filter is removed.
  Slice C1 review: two callers of `visibleRequests` had no section case of their own. `routes.test.ts` (download link) and `list-requests.test.ts` now give a section manager their own section's request (200, listed) and get 404 / absent for another section's request and for an investigation held by their own handler. Mutations, each at that caller only (its `visibleRequests` replaced by a copy whose section clause is any stamp or any section member's handler): in `findVisibleAttachment` the other-section and investigation cases turn red; in `summaryRows` the list case turns red. Both copies also dropped the GC's read-all grant, so unrelated cases went red with them.
- [x] T10 Section manager rights on section requests - done when: the policies give a section manager what Q2 (a) decides (read thread, internal notes, history, and attachments; post internal notes) and nothing else, and `allowedActions` follows / test: `policies.test.ts` gains a hand-written row per action for a section manager on a request stamped with their section, on their own request, and on another section's request; `messages.test.ts` and the history test read and write as the manager; the download link works for the manager on a section request; a thread message, a move, and a court wait by the manager are refused / needs: T9, Q2
  Removes the marker on `getRequest` (rights), `getRequestHistory`, `listMessages`, `postMessage`, `downloadAttachment`, and narrows `RequestAction`'s to `approve` and `send_back`; adds to its tests that a section manager who filed a request in their section reads it as its requester, with no internal notes.
  Built: `isSectionManagerOf` in `requests/core/policies.ts` (the `oversight.section` permission plus `sectionManagerId` equal to the caller) added to `canReadInternalNotes` and `canPostInternalNote`; `canReadHistory` already held for `request.work`; `src/requests/section-manager-rights.test.ts` runs it through the real commands; contract 0.17.12, five markers removed and `RequestAction`'s narrowed.
  Mutations checked: dropping the grant from `canReadInternalNotes` (reads, download link, and policy tests red), dropping it from `canPostInternalNote`, dropping the `oversight.section` check, and dropping the requester exclusion each turn tests red.
- [x] T11 Approve and send back on the section path - done when: `canApprove` and `canSendBack` accept the section manager who is `sectionManagerId`, with 409 `self_approval` in the default order (FR-5.9 to FR-5.11), and no lock beyond the request row / test: `approve-request.test.ts`: the manager approves a request stamped with their section; gets 404 for another section's; an investigation in Approval is 404 to them and approvable by the GC (FR-5.10); the manager approving a request they handle, and one they filed, is 409 `self_approval` and the GC then approves it; a request with a null stamp or a managerless section is approvable only by the GC; an approval after a manager change has committed is refused for the old manager and allowed for the new one; `send-back-request.test.ts` the same for send-back / needs: T10
  Removes the marker on `approveRequest`, `sendBackRequest`, `Permission`, `RequestAction`, and `self_approval` in `InvalidTransition`.
  Built: `hasApprovalRight` (403) and `isSelfApproval` (409) in `requests/core/policies.ts`, called in that order by `approveRequest` and `sendBackRequest`; `canApprove` and `canSendBack` are right and not self approval and in Approval, so `allowedActions` never offers a refused approve; the GC (`request.approve_any`) is never a self approval; no lock beyond the request row; fixture in `test/support/section-approval.ts`; contract 0.17.13, five markers removed.
  Mutations checked, each at its own caller: the 403 and the `self_approval` line of `approveRequest`, and of `sendBackRequest` (each turns that command's tests red only), the `sectionManagerId` match and the `!isSelfApproval` of `canApprove` (policy tests red).
- [x] T12 Approval notice - done when: migration 0027 adds `approval_requested` to both enums; `moveRequestStage` into Approval notifies the approver of the default above in-app and queues one email in the same transaction; the email in Arabic and English names only the reference and the event and links to `/requests/{id}` / test: `move-request-stage.test.ts`: the section manager, the GC for an investigation, the GC for a null stamp, the GC for a managerless section, the GC when the manager handles it, and the GC when the manager filed it each get exactly one notification and one outbox email; a send-back and a second move into Approval notify again; `email-templates.test.ts`: the new template holds the link and no name or email (NFR-2); the schema test stores an outbox row for it with a `request_id` / needs: T11, Q4
  Removes the marker on `moveRequestStage`, on `approval_requested` in `Notification`, and on the email link in the contract's description.
  Built: migration 0027; `approverOf` (pure, `requests/core/policies.ts`); `moveRequestStage` notifies and queues the email in its transaction when the target is Approval, reading the GC with `findTenantGcId`; a tenant with no GC and no manager has no approver and the move still stands; the template `approval_requested` in `email-templates.ts`; contract 0.17.14, three markers removed.
  Decided 2026-12-14 (tech lead): the notice is skipped when the approver is the person who made the move (the GC handling the request), mirroring the breach rule that skips a recipient who is the handler; contract 0.17.15.
  Decided 2026-12-14 (tech lead): a tenant with no GC and no manager has no approver, so nobody is notified and the move still stands.
  Mutations checked: the Approval target check, the no-approver guard, and each of the manager-handles and manager-filed cases of `approverOf`, and the skip of the mover's own notice, each turn tests red.
  Slice C2 review: `move-request-stage.test.ts` makes the email insert fail (a trigger on this test's tenant only) and asserts the stage stays `negotiation` and no `approval_requested` notification, email, or `request.moved` event is left, which proves the stage, the notice, and the email share one transaction. No useful mutation exists: writing the notice on the pool instead of the transaction deadlocks on the request's row lock (the existing notice cases time out) rather than leaving a row; the case itself fails when the email write does not fail.
- [ ] T12b Notice to a new approver (only under Q5 (b)) - done when: `updateSection` (manager replaced, or named for a section that had none), `deleteSection`, `removeRole` (manager removed, only for requests waiting for that manager's approval), and `reassignRequest` (the new stamp changes the approver of a request in Approval) send one `approval_requested` per request in Approval whose approver changed, in-app and email, in their own transactions; removes the "Arrives in a later version" marker on `updateSection` and `deleteSection` (the notice), `reassignRequest` (the notice), `removeRole` (the notice), and the second `approval_requested` paragraph of `Notification` / test: one test per caller: two requests in Approval give the new approver two notifications and two emails, the old approver nothing new, and requests outside Approval nothing; `updateSection` naming a manager for a managerless section moves the approver from the GC to the manager; `removeRole` sends nothing for the section's requests not waiting for that manager; `reassignRequest` of a request in Approval to a handler of another section notifies that section's manager, and to a handler of the same section notifies nobody / needs: T12, Q5
- [ ] T13 Escalation recipients by stamp - done when: `dueEscalations` takes the stamped section's current manager (null for no stamp or no manager) and applies the recipient default; `fireEscalations` reads each tenant's section managers once beside the GC / test: `escalation-rule.test.ts`: a hand-written table of handler, stamp, manager, type, and expected recipient per level, including the manager handling their own work, an investigation, a managerless section, a handler who moved away (the old section's manager is alerted), and the GC handling it then reassigned before the last level (phase 6 note a); `fire-escalations.test.ts`: a breach in a section alerts the manager in-app and by email, the same on an investigation alerts the GC, and a tenant without sections still alerts the GC; the logged pass duration stays under the 1-second warning / needs: T8
  Removes the marker on `Notification` (`sla_breached` recipient) and on the `sla_breached` email line in the contract's description.
- [ ] T14 Section set and its queues - done when: one read returns the stamped section set, and `GET /requests` uses it for every figure queue when the caller's oversight scope is a section / test: `list-requests.test.ts` and `derived-queues.test.ts`: for a manager, `open`, `at_risk`, `overdue`, both paused queues, and `closed` hold exactly the stamped set, including the request of a handler who moved away and excluding one of a handler who joined later; `triage` is empty; their own investigation is only in `assigned_to_me`; `handlerId` narrows within the set; the GC's queues are unchanged / needs: T9
  Removes the marker on `listRequests` (the section queues); adds to its tests that a section manager's handled request with no stamp, or another section's, is in `assigned_to_me` only.
- [ ] T15 Section oversight - done when: `getOversight` answers `scope: section` with `sectionId` for a section manager per the scope default, counting the stamped set for every live and period figure / test: `get-oversight.test.ts`: over a seeded tenant with two sections and investigations in both, each section figure equals the length of its queue from T14 for that manager; moving a handler between sections changes no figure of either; a reassign across sections moves exactly one request; no figure or workload row moves when an investigation is added; a manager of no section and a handler get 403; the GC gets `scope: tenant`; `period-figures.test.ts` gains the section case, including closed requests that keep their stamp / needs: T14
  Removes the marker on `getOversight` and the one at the end of the `legal-team` tag description.
- [ ] T16 A section manager sees no investigation - done when: `test/section-manager-sees-no-investigation.test.ts` walks every built request operation as a section manager over a tenant where their handlers hold an investigation in each state / test: every operation on those investigations answers 404, and no list, queue, figure, workload row, or notification includes or counts one; the operation list is read from the contract and the test fails if one is missing; mutation: give `section_manager` `request.read_all` in `src/core/permissions.ts` and the cases turn red / needs: T11, T12, T15
- [ ] T17 Test profile - done when: the demo roster seeds the section "Commercial" with `manager@acme.sa` and `commercial@acme.sa`, `makeTenant()` returns both, `test/profile/check-profile.ts` checks the manager's `sectionId` and `oversight.section`, and `docs/test-profile.md` gains the accounts, the section, the `approval_requested` email link (`/requests/{id}`), and a Changes line; a `handoff` issue opens on the frontend / test: the `e2e-profile` CI job passes; tests asserting the roster's size are updated with the new count / needs: T5, T12
- [ ] T18 Phase 8 demo - done when: `test/demo/phase-8.test.ts` runs the two exit demos over HTTP against a listening server as part of `pnpm check`, and no phase 8 operation keeps `x-status: planned` / test: the demo passes, and you run it once yourself outside VS Code (`systemd-run --user`) / needs: T13, T16, T17

## Slices

Each slice is one branch and one PR into `dev`, reviewed as a whole.

| Slice | Branch | Tasks | Ends in | Changed files (estimate) | Contract change |
|---|---|---|---|---|---|
| A. Contract | `feat/phase-8a-contract` | T1 | Contract v0.17.0, prd.md and design.md updated, the handoff, with this plan | 4 | 0.17.0 minor: sections, the stamp rule, the notice, a new code; not breaking |
| B. Sections | `feat/phase-8b-sections` | T2 to T7 | The GC builds and changes sections, managers can be removed, and `sectionId` shows in `/me` and users | 33 | four section operations lose `x-status: planned`, one patch each; not breaking |
| C. Stamp and approval | `feat/phase-8c-approval` | T8 to T12 | Requests carry their section; a section manager sees, approves, and is told about their section's work | 35 | no `x-status` change; `self_approval` and `approval_requested` go live; a patch only for wording found in review; not breaking |
| D. Alerts, oversight, proof | `feat/phase-8d-oversight` | T12b (if Q5 (b)), T13 to T18 | Breach alerts by section, the section oversight view, the investigation sweep, the profile, and the demo | 27, or 35 with T12b (about 8 files: four callers, the shared notice, their tests) | no `x-status` change; a patch for the profile wording if needed; not breaking |

- Slice A carries this plan, so the plan, the contract, and the product doc changes merge together.
- B branches after A merges; C after B; D after C, because the oversight set needs C's stamp and visibility, and the demo needs everything.
- Counts exclude `src/platform/db/schema.ts` and the lockfile.
- The stamp is its own task (T8) with its own migration in slice C, not in T2: folded into B it would bring B to about 42 files, since its writers are four commands and their tests.
- C is the largest at about 35; if it passes 40, T12 moves to the start of D (D then about 32, or 40 with T12b).
- T12b sits in D, not C, because it calls into three commands of slice B, `reassignRequest` of slice C, and the notice of T12, and C has no room.
- Behaviour that changes for the frontend without a schema change: a section manager now sees requests stamped with their section, gets `approve` and `send_back` in `allowedActions` on them, receives `approval_requested` and `sla_breached`, and their figure queues hold the stamped set; the T1 handoff says so.

## Endpoints this phase delivers, in order

The frontend can mock them all from T1; the order is for its switch to the real API.
1. `GET /sections`, `POST /sections` (T5), the GC's team screen.
2. `PUT /sections/{id}`, `DELETE /sections/{id}` (T6).
3. Section approval through the existing `approve` and `send-back` (T11), driven by `allowedActions`, and the `approval_requested` notification (T12).
4. `GET /oversight` with `scope: section` and the section queues of `GET /requests` (T14, T15).

## Why the tasks are sliced where they are

- T4 is apart from T5 because the membership read is what `sectionId`, the stamp, and the manager lookups all ask; testing it alone keeps a wrong membership from hiding inside four features.
- T8 is a task of its own because the stamp is the one fact every later section rule reads; its writers, its deletion order, and its two race tests are proven before anything depends on them.
- T9 and T10 are split because visibility (who sees) is a security boundary tested on its own, while T10 is product rights decided by Q2.
- T12b exists only under Q5 (b); under (a) it is dropped.
- T14 comes before T15 so the figure and its list share one read from the start, as phase 6 did.
- T16 is a task of its own though it adds no endpoint: it is the phase's main rule, proven across every operation rather than per endpoint.

## Concepts hidden in the tasks

- T8: copied versus read live, again; the section joins the SLA duration as a fact copied onto the request when it is accepted (Q3), so later moves cannot rewrite history, and only the commands that change the handler change it.
- T8: lock order across tables; every request command locks the request before the section it reads, so `deleteSection` clears request stamps before it touches the section, and the two never wait on each other in a circle.
- T9: relationship-based access; the same permission (`oversight.section`) means different requests for different people, so the rule is a join on the stamp and the current manager, never a role check.
- T13: who to alert is judged when the alert fires, not when the request was accepted, because the receipt row already guarantees each level fires once.

## Where the two sides will most likely disagree

The stamp: a screen that shows "Omar's requests" under his current section will disagree with the oversight figures, which follow the stamp; Omar's old requests stay with the old section.
Check early: the T1 handoff carries the worked example of a handler moving section, with each manager's figures and queues before and after.
Second place: what a section manager's lists hold; `open` is the stamped set, matching the figure, and their own investigation appears only in `assigned_to_me`.
Third place: `approve` for a section manager is offered by `allowedActions` only; a screen that shows the button by role name will show it on another section's request or their own and get 404 or 409.
Fourth place: the new profile accounts change the roster count a frontend team-list test asserts.

## Risks

- Phase growth: 18 tasks (19 with T12b) in four slices against the roadmap's M; the growth is the stamp (Q3 (b)), the notice with its email (Q4 (b)), Q1's managerless rule, and the section queues; if anything goes, T12b goes first (Q5 (a)).
- A path that sets a handler without setting the stamp: a request silently falls back to the GC for approval and breaches; guarded by making the section a required parameter of the three queries that write `handler_id` (T8).
- An investigation leaking to a section manager: guarded by the database check that investigations carry no stamp (T2's and T8's schema tests) and T16's contract-driven sweep with its mutation check.
- A deadlock between `deleteSection` and a reassign or accept: prevented by clearing stamps before deleting the section (requests before sections), with a race test and mutation check in T8; a `40P01` in any log is a defect, never retried.
- A deadlock between a section change and a role removal: prevented by locking users before member rows; a `40P01` is a defect.
- An approval racing a manager change: no lock guards it by design (default above); T11 proves the committed-before and committed-after orders, and the record of changes shows who approved.
- Email volume: each move into Approval sends an email; with Q5 (b), a manager change sends one per waiting request; at pilot sizes this is a handful.
- Escalation pass cost: one section-manager read per tenant per pass; the 1-second warning is the watch, checked in T13.
- Slice C sits near the 40-file limit (35 estimated); T12 is the spill-over.
- Phase 9 dependency: deactivating a section manager or a member must reuse T7's step, and the handover already clears stamps (T8); recorded here for the phase 9 plan, not built.
