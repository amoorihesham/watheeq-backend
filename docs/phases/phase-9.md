# Phase 9 - Account lifecycle and privacy (backend)

Inputs: [roadmap.md](../roadmap.md) phase 9 (with "Built earlier, reused here" and "From the phase 8 retro"), [prd.md](../prd.md) J8, FR-R1, FR-R8, FR-R11, FR-R12, FR-8.4 to FR-8.15, NFR-2, NFR-4, [design.md](../design.md), [codebase.md](../codebase.md) (section 7 lock order), [decisions/](../decisions/) (ADR 0005, 0007, 0008 most), [test-profile.md](../test-profile.md), [phase-8.md](phase-8.md) retro, [phase-7.notes.md](phase-7.notes.md), contract [openapi.yaml](../../contracts/openapi.yaml) v0.17.22 at `2e698a9`.
Status: approved at gate 1 on 2026-12-15; away mode not set.

## Goal

People leave, change, and ask for their data to be erased without losing work or leaking data.
A deactivated person's access ends at once and their open work lands with the GC; a new GC takes over at once while the old one reads for a month; a person's name and email can be removed from the whole database while their requests stay.

## Exit criteria for this side

- Demo, run by `test/demo/phase-9.test.ts` against a listening server: an IT-Admin deactivates a handler with an open session and two open requests; the handler's next call is 401, and both requests are handled by the GC, who has a `work_reassigned_to_gc` notification and email.
- Demo, same file: the GC carries out an erasure of a deactivated requester; a `pg_dump` of the demo's database contains neither the person's name nor their email, and their requests still read back with `requester.erased: true`.
- Rule: deactivating the active GC is 409 `is_active_gc` and the last Tenant-Admin is 409 `is_last_tenant_admin`, including when two deactivations race.
- Rule: the outgoing GC reads every request (investigations included) and is refused every request command, proven by a test that walks every operation from the contract; after one month, or after `endOutgoingGc`, they read nothing.
- Rule: triage, approvals, and escalations go to the new GC from the moment of appointment (FR-8.9 check).
- Rule: every new operation is 403 for a role without its permission, never reaches another tenant's data (NFR-3), answers contract-valid replies, and has left `x-status: planned`.

## Issues from the other side

Sync result: `last_issue_seen: frontend=41`; no issue on this repo is newer than #41.
- Nothing the frontend asked for belongs to this phase.
- Our handoffs #60 to #63 (phase 8) are still open on the frontend, for them to close; none blocks this phase.
- `contract_sha` is `2e698a9` (v0.17.22) and the contract has not changed since.

## Carry-overs into this phase

- Phase 7 note (c): `createRequest` reads the GC outside its transaction for `tenant_not_ready`; T9 adds a re-check under a lock inside the write.
- Phase 7 note (d): `findTenantGcId` lives in both `users/queries.ts` and `requests/queries.ts`; T7 makes it one read.
- Phase 7 note (e): `appointGc` answers 409 `gc_already_appointed` while a GC exists; T10 replaces it with the handover.
- Phase 7 note (f) and phase 8: deactivation calls `handOverOpenWork`, which already clears the section stamp and tells the GC about requests in Approval (T3).
- Phase 8 carry-over: the new GC leaves their section in the same step; `appointGc` already does this (phase 8 T7, T8), so T10 keeps it.
- Phase 8 D-b: whether inherited approvals send `approval_requested` on the handover; Q3 below.
- Phase 8 retro: the test profile change and its `handoff` issue are a task (T19), and the issue opens before slice F merges.
- Phase 8 retro lesson: a change to a shared test fixture counts every test using it; T19 keeps `makeTenant()` unchanged for that reason (defaults).
- Phase 6 note (c): workload rows for handlers no longer assignable; a deactivated handler has no open work after the handover, so no row remains (checked in T3).
- Deferred hardening from phase 8 (lost approval notice, three-command cycles) stays deferred with its triggers; T10 and T11 follow the same `SKIP LOCKED` rule and inherit the same gap.

## Open questions

Each one shapes the system; the owner writes the resolution under each.

- **Q1. What erasure removes besides the person's name and email.**
  Scenario: Sara, a former requester, asks to be erased; she filed "NDA review for Sara's team" with a description, wrote five thread messages and one answer, and attached `sara-cv.pdf` to a message.
  (a) Clear the user row (name, email, password), the text of every message she wrote (body set to null, as migration 0017 already allows), and the file names of attachments on her messages (replaced by a fixed `deleted` name; the files stay as company records); her requests' subject and description stay as written. Cost: a name she typed into a subject or description survives, and so does her name written by someone else in their own message; the demo seeds no such text.
  (b) Also replace the subject, description, and urgent reason of every request she filed with a fixed "deleted" text. Cost: the company loses what the request was about, which FR-8.13 calls a company record; the GC's own `confirmed_*` copy may hold the same text, so both copies must be judged.
  (c) Also delete the files she uploaded. Cost: a signed contract attached to a closed request disappears from the company's records.
  Pick: (a); it follows the PRD's split between "her own text" (messages) and "company records" (requests and files), and it is what ADR 0005 already promised. I'd switch to (b) if the owner's legal reading of PDPL treats a request description as the requester's personal text.
  Resolution (2026-12-15): (a). Erasure clears the user row, the text of her messages, and the names of files on her messages; request subjects, descriptions, and the files stay as company records.
- **Q2. Which roles the outgoing GC keeps.**
  Scenario: Huda is GC, Tenant-Admin, and handler (the `MeGc` example); the board names Khalid GC, and Huda stays in the company for a month to brief him.
  (a) Huda loses every role and holds only `outgoing_gc`. Cost: if she was the last Tenant-Admin, the appointment must be refused (409 `is_last_tenant_admin`) until someone else is made Tenant-Admin, and she can no longer submit a request of her own.
  (b) Huda loses `gc` and every role that works requests (`handler`, `section_manager`) and gets `outgoing_gc`; her admin roles (`tenant_admin`, `it_admin`) and `requester` stay. Her open requests move to Khalid. Cost: she can still change settings and roles as Tenant-Admin, which is a separate appointment the Tenant-Admin can remove.
  (c) Huda loses only `gc`. Cost: as a handler she can still move, pause, and close requests, which breaks FR-8.9's "can read but not change anything".
  Pick: (b); the read-only rule is about legal work, while admin roles are appointed separately and removed separately. I'd switch to (a) if the owner reads FR-8.9 as "the person does nothing but read for a month".
  Resolution (2026-12-15): (b). The outgoing GC loses `gc`, `handler`, and `section_manager` and gains `outgoing_gc`; `tenant_admin`, `it_admin`, and `requester` stay.
- **Q3. Whether the new GC is told about approvals they inherit (phase 8 D-b).**
  Scenario: three requests wait in Approval with the GC as approver (two investigations and one a section manager handles); the Tenant-Admin appoints Khalid, and Huda, who was told about all three, becomes read-only.
  (a) Send Khalid one `approval_requested` per waiting request whose approver changed, in-app and by email, in the appointment's transaction, claiming the requests with `SKIP LOCKED` as phase 8's approver snapshot does. Cost: about 4 files in T11 reusing `snapshotApprovers` and `notifyNewApprovers`; a request held by another command at that instant is missed (the phase 8 deferred gap).
  (b) Keep phase 8's answer: no notice; Khalid finds them in his queues. Cost: nothing to build; approvals wait unseen at exactly the moment the approver changes, the late hand-off phase 8 Q4 and Q5 were chosen to prevent.
  (c) One summary notification "you inherited N approvals". Cost: a new notification kind and template, and the count is stale at once.
  Pick: (a); the handover is the riskiest moment for a waiting approval, and FR-8.9's check says approvals go to the new GC from appointment. I'd switch to (b) to keep the phase smaller, since a new GC usually opens every queue on day one.
  Resolution (2026-12-15): (a), with one addition from the owner: the notice must say plainly that Khalid inherited the approval from Huda, not read like a fresh request for approval.
- **Q3b. How the inherited notice says so.**
  (a) A new notification kind `approval_inherited` with its own email ("You now approve 'NDA review'. It was waiting for Huda before you became GC."); (b) `approval_requested` with an `inheritedFrom` field.
  Resolution (2026-12-15): (a). A new kind and email template `approval_inherited`, added in migration 0028.
- **Q4. Whether a person must be deactivated before the GC can erase them.**
  Scenario: Omar, a working handler with three open requests and a session open, sends the GC an erasure request; the GC clicks "carry out".
  (a) Erasure needs a user who is not `active` (deactivated, prepared, invited, or pending verification); an active user is 409 `user_active`, so the IT-Admin or Tenant-Admin deactivates first (that step hands over his work). Cost: two steps by two roles for a leaver, and a new problem code.
  (b) Erasure deactivates in the same step: sessions end, open work goes to the GC, then the data is erased. Cost: the GC can remove a working colleague's account by mistake, with no undo, and erasure carries every deactivation rule (last Tenant-Admin, the handover) inside it.
  Pick: (a); erasure cannot be undone, so it should never be the step that also ends someone's job, and the two steps stay simple. I'd switch to (b) if most erasure requests come from people still employed who accept losing access at once.
  Resolution (2026-12-15): (a). Erasing an active user is 409 `user_active`; an admin deactivates first.
- **Q5. Whether the tenant deletion at subscription end (FR-8.12c) is built this phase.**
  Scenario: Acme's subscription ends on 2027-06-30; the export runs that day, and within 30 days every row and file of Acme must be gone.
  (a) Build only the export script now (the roadmap's exit criterion) and an operator runbook line for deletion; the deletion script comes with the deployment phase, together with backup expiry. Cost: FR-8.12c has no code before the first version ships, so nothing proves it yet.
  (b) Also build `pnpm tenant:delete` now: deletes every row of the tenant in foreign key order, the stored files, and the global rate-limit rows holding its users' emails, with a test that the database holds no row of the tenant afterwards. Cost: about 6 files and one task; the append-only trigger on `audit_events` needs an operator path (migration 0001 says it is added when this is built), which needs the separate database owner user from the pre-deployment list.
  Pick: (a); no customer's subscription can end before the first deployment, and the deletion depends on the database user split that is already a pre-deployment item. I'd switch to (b) if the pilot contract asks to see deletion working before signing.
  Resolution (2026-12-15): deferred. Tenant deletion is built later, when we plan an operator API that replaces operator scripts; not this phase.
- **Q5b. Whether the tenant export stays a script this phase.**
  (a) Build the export as a script now; (b) move it to the operator API phase with deletion.
  Resolution (2026-12-15): (b). T20 is dropped; the export (FR-8.12b) moves to the operator API phase with tenant deletion, and the roadmap's phase 9 exit criterion moves with it (T1 edits roadmap.md).

- **Q6. Where the former GC's name appears in the inherited-approval notice (raised in T1 review).**
  (a) In the app and the email, with an NFR-2 exception; (b) in the app only, through a `fromUser` field; (c) nowhere: "You inherited this approval from the previous GC" in both.
  Resolution (2026-12-15): (c). No name in the notification or the email; NFR-2 stays without exceptions.
- **Q7. A deactivated user who never finished sign-up (raised in T1 review).**
  Scenario: Lina was invited, never set a password, and was deactivated; months later she joins for real.
  Resolution (2026-12-15): deactivating a user who never finished sign-up (`prepared`, `invited`, or `pending_verification`) removes their personal data and their address; the only way back is a new invitation (widened by Q9).
  It applies only to them; a user who finished sign-up is deactivated as planned and can be reactivated.
  Default taken by the orchestrator: one path for every such user, whether or not requests name them (a `prepared` requester can own logged requests): the row stays, name, email, and password are cleared and `erased_at` is set, as erasure does, so every link to the row still holds; reactivating them is then 409 `invalid_transition`, and the address is free for a new invitation.
- **Q8. Whether the outgoing GC can appoint herself back (raised in T1 review).**
  (a) Refuse it with 403; another Tenant-Admin still can; (b) allow it and rely on the record of changes.
  Resolution (2026-12-15): (a). `appointGc` by the outgoing GC naming herself is 403 (widened by Q10).
- **Q9. Whether an address cleared by deactivation may sign up again on its own (raised in T1 re-review).**
  (a) Accept it: self sign-up is open only to the company's registered domains; (b) block it with a list of refused addresses.
  Resolution (2026-12-15): (a). A cleared address may sign up again; the company's domain list is the control.
- **Q10. Whether the outgoing GC may appoint a third person as GC (raised in T1 re-review).**
  (a) Refuse any GC appointment by the outgoing GC while her month runs; (b) accept it.
  Resolution (2026-12-15): (a). While her `outgoing_gc` grant is live, any `appointGc` she calls is 403; the tenant holds at most one active GC and one outgoing GC.
- **Q11. Whether the outgoing GC may end her own month (raised in T1 final review).**
  Scenario: Huda, outgoing GC and Tenant-Admin, calls `endOutgoingGc` on herself, then `appointGc`, which Q10 no longer refuses.
  (a) `endOutgoingGc` called by the outgoing GC is 403; another Tenant-Admin may end it; (b) key the `appointGc` refusal to "replaced as GC less than a month ago".
  Resolution (2026-12-15): (a). The live grant stays the one thing that decides; the outgoing GC changes nothing about GC appointments.
- **Q12. Whether a reactivated user gets the emails queued while they were deactivated (raised in T4, gate 2 of slice B2).**
  Scenario: Sara is deactivated Monday, a "request assigned to you" email is queued for her Tuesday, and she is reactivated Wednesday.
  (a) Never: the email stays failed as `recipient_deactivated`; (b) resend failed rows on reactivation.
  Resolution (2026-12-16): (a). Old emails about work that already moved to the GC would confuse more than help; a "while you were away" digest would be a new feature, not a resend.
- **Q13. Whether two simultaneous first GC appointments end in a handover (raised in T10).**
  Scenario: the tenant has no GC yet; Sara appoints Khalid while Omar appoints Ali at the same moment.
  (a) The later one waits and runs as a handover: Ali is GC, Khalid is the outgoing GC with `gc_replaced`, the same result as one second apart; (b) the later one is 409.
  Resolution (2026-12-16): (a). Each call takes its locks when it runs, so the later one waits and acts on the data the first one committed; for it the tenant already has a GC, so it runs as a handover.
- **Q14. Whether an outgoing GC who is also Tenant-Admin may grant herself a working role during her month (raised in the slice C review).**
  Scenario: Huda, outgoing GC and Tenant-Admin (Q2), grants herself `handler` and works requests again.
  (a) `grantRole` is 403 when the grantee holds a live `outgoing_gc` grant and the role is `handler` or `section_manager`; (b) allow it as the cost of Q2.
  Resolution (2026-12-16): (a). FR-8.9: the outgoing GC reads and changes nothing. Built as T13b, the first task of slice D, because slice C had no room left under 40 files.
- **Q15. Wording of the handover emails (raised in T8).**
  (a) Spell out "General Counsel" in the English `approval_inherited` email instead of "GC", and keep "for a limited time" in `gc_replaced` (the templates have no date helper); (b) keep the wording as built.
  Resolution (2026-12-16): (a). Customers read the emails; "GC" is internal shorthand. The Arabic stays as written.

## Defaults taken in this plan (override any of them)

Deactivation and reactivation:
- `deactivateUser` and `reactivateUser` need `users.status` (IT-Admin, Tenant-Admin); refusal order 403, then 404, then 409 (`is_active_gc`, `is_last_tenant_admin`, and for reactivation `invalid_transition` on an erased user).
  Why: the permission (`users.status`) does not depend on the user being changed, so a 403 first reveals nothing (codebase.md section 5).
- Deactivating a deactivated user, and reactivating an active one, is 200 with the user unchanged and no event.
  Why: phase 7's no-op rule for role changes.
- Deactivation, in one transaction after locking the user row `FOR NO KEY UPDATE`: status and `deactivated_at`, every session deleted, live invitations and reset links deleted, the section left (a managed section becomes managerless, phase 8 Q1 (c), with the approval notices `removeRole` already sends), and `handOverOpenWork` when the user handles open requests; roles are kept.
  Why: reactivation then gives back the same access, and the section rule is the one phase 8 built for this.
- "Last Tenant-Admin" and "active GC" are judged under the same guard `removeRole` uses, and each caller gets its own race test (deactivate against deactivate, deactivate against `removeRole`).
- Reactivation gives back the roles, not the section or the work; the GC re-adds and reassigns.
- Login creates a session only for an `active` user inside the same write that checks the password hash (phase 2's re-check), so a deactivation during the password check leaves no session.
- The sweep sends no email to a deactivated user, as it already does for an erased one.
  Why: they cannot follow the link, and their company mailbox may be closed.
- A deactivated requester's open requests stay open (FR-8.8) and keep their requester.

GC handover:
- `appointGc` while a GC exists runs the handover in one transaction: the old GC loses `gc` (and per Q2), gains `outgoing_gc` with `ends_at` one calendar month later (Postgres `interval '1 month'`), their open work goes to the new GC through `handOverOpenWork`, the new GC leaves their section and their stamps clear (as today), the old GC gets a `gc_replaced` notification in-app and by email (FR-8.11), and `gc.appointed` gains the key `previousGc` (a `PersonRef`, null for a first appointment).
- Appointing the current GC is 409 `gc_already_appointed`, which now means "this user is already the GC"; appointing the outgoing GC back is allowed and removes their `outgoing_gc`.
- At most one outgoing GC per tenant: a handover deletes any earlier `outgoing_gc` grant, expired or not, and a partial unique index on `role_grants (tenant_id) WHERE role = 'outgoing_gc'` backs it.
  Why: `endOutgoingGc` has no body, so there must be one person it can mean.
- Expiry stays derived from `ends_at` on every use (design.md section 5); nothing runs at the end of the month and no event is written then.
- `endOutgoingGc` needs `roles.manage_admin`, is 403 for the outgoing GC herself (right after the permission check, Q11), deletes the live `outgoing_gc` grant, writes `gc.outgoing_ended` (`user`), and is 409 `invalid_transition` when no live outgoing GC exists.
- The outgoing GC's reads are what `request.read_all` already gives; T12 lists them in the contract (queues included) rather than inventing new ones.

Locks (added to codebase.md section 7 by T1):
- The handover locks user rows first, in ID order (the appointee and the current GC), then the GC grant rows, then hands over the old GC's open requests (the one allowed wait on a user's own requests, in ID order), then claims inherited approvals with `FOR NO KEY UPDATE SKIP LOCKED` (Q3 (a)).
- `createRequest` keeps its early pool read for the refusal order (403, then `tenant_not_ready`, then 422) and re-checks inside its transaction, after its user reads and just before `insertRequest`, by reading the live `gc` grant row `FOR KEY SHARE`; no grant is 409 `tenant_not_ready` and nothing is written.
  Why: users then the GC grant is the handover's own order, so the two never wait in a circle; taking the grant first would deadlock with a log-and-accept naming the old GC as handler.
- Deactivation and erasure lock the user row only, and wait on requests only through `handOverOpenWork`.
- `deleteRequest` locks the request `FOR UPDATE` (it removes the row, so `test/lock-strength.test.ts`'s allowlist takes it), then deletes children.
- `changeRequester` locks the request `FOR NO KEY UPDATE`, then the new requester's user row `FOR SHARE`, the request-first order.
- One GC read: `findTenantGcId` and the new `lockLiveGcGrant` move to `users/tenant-gc.ts`, a public read file of `users`; the copy in `requests/queries.ts` is deleted and every caller imports the one read.
  Why: the outgoing-GC rule then lives in one query, and codebase.md section 4 lists the new read file.

Change requester and delete request:
- `changeRequester` needs `request.triage` (the GC), works on a request waiting for triage or open, is 409 `invalid_transition` on a closed or rejected one, and does not require the old requester to be deactivated.
  Why: FR-8.8 names the GC, and a requester who moved to another job needs the same step.
- The new requester follows the logging rule (`canBeLoggedFor`): an account of the tenant that may submit, or a new address on a registered domain, which gets a prepared account and its invite; never the request's handler (422 `requester_not_eligible`); the call counts against the 60-per-hour lookup budget.
  Why: one rule for "who may be on record as requester", already shared by the lookup and logging.
- It writes `request.requester_changed` (`fromRequester`, `toRequester`, both in history's person keys), emails the new requester `requester_changed` (link `/requests/{id}`, or the invite link for a prepared account), and an open question pause stays for the new requester to answer.
- `deleteRequest` needs a new permission `request.delete` (GC only), works only on a closed or rejected request (409 `invalid_transition` otherwise), deletes the request and every row pointing at it, and unlinks its attachments so the sweep's existing clean-up of unlinked uploads deletes the files on its next pass.
  Why: the S3 call stays out of the transaction, and the clean-up already has its timeout and retry.
- The deletion writes `request.deleted` with `targetType` `deleted_request` and `data` `reference` and `serviceType` only, so it shows in `GET /audit-events`; the request's earlier audit events stay stored but are listed nowhere (IDs and codes only, append-only).
- A schema test lists every foreign key pointing at `requests` and fails when `deleteRequest` does not handle one.
  Why: a table added later with a link to requests would otherwise make deletion fail only in production.

Erasure:
- `decideErasureRequest` and `listErasureRequests` need `privacy.erasure` (GC); decisions are stored in a new table `erasure_decisions` (subject ID, decision, reason, decided by, at), and each decision also writes `privacy.erasure_carried_out` or `privacy.erasure_refused` (`user`) to the record of changes, with no reason in the event.
  Why: audit events hold no free text (ADR 0005), and the reason is the GC's own words, not the person's data.
- A refusal needs a non-blank reason (422 `required`); `reason` gains the contract's control-character pattern; the server does not judge whether an investigation or litigation exists (FR-8.14 leaves that to the GC).
- Carrying out is refused with 409 `user_active` for an active user (Q4 (a); the GC and the last Tenant-Admin are always active, so this answers first and covers them) and 409 `invalid_transition` for an erased user.
- Carrying out, in one transaction after the user lock: the user row cleared (name, email, password, `erased_at`), the status set to `deactivated` if it is not already, every role grant deleted, sessions, invitations, email verifications, reset links, pending outbox rows, notifications, and lookup counts of the user deleted, the global rate-limit rows (`login_failures`, `verification_resends`) holding their email deleted, and per Q1 their message bodies and attachment names cleared.
- Proof: a test walks every `text`, `varchar`, `text[]`, and `jsonb` column of every table (read from `information_schema`) after an erasure and finds neither the name nor the email; a second test fails when a column of those types exists that the erasure's column list does not classify as erased, company record, or never personal.
  Why: a column added in a later phase cannot silently keep a person's data.
- Backups keep erased data until they expire after 25 days (ADR 0001); the contract and design.md say so, and the operator runbook names it.

Test profile:
- The profile's new accounts (`leaver@acme.sa`, a handler with one open request; `former@acme.sa`, already deactivated) are seeded by `seed-demo.ts` only, not by the shared builder behind `makeTenant()`.
  Why: phase 8's T17 changed the shared builder and touched 23 files; the roster count in vitest tests stays unchanged.
- The profile page gains a rule: a test that deactivates, erases, appoints a GC, or deletes a request changes the shared tenant for the rest of the run, so it uses the disposable accounts or restarts the profile.

Other:
- T8 adds the `gc_replaced` and `approval_inherited` email templates (copy in en and ar) with migration 0028, because the generated enum type requires them; T10 and T11 only send them. (2026-12-16)
- One ADR, 0013 "Erasure scope", records Q1 and Q4, since data erased under one rule cannot be brought back if the rule narrows later.
- Contract text for behaviour a later slice builds carries phase 8's marker sentence "Arrives in a later version; until then <current behaviour>.", removed by the task that builds it.

## Mini design

Data:
- Migration 0028 (T8): partial unique index on `role_grants (tenant_id) WHERE role = 'outgoing_gc'`; `notification_kind` and `email_template` gain `gc_replaced` and `approval_inherited` (Q3b).
- Migration 0029 (T14): `notification_kind` and `email_template` gain `requester_changed`; the email is a request email, so `outbox_emails_request_matches_template` includes it.
- Migration 0031 (T16): `erasure_decisions (tenant_id, id, user_id, decision, reason, decided_by, decided_at)`, composite foreign keys to `users`, `CHECK (decision <> 'refuse' OR reason IS NOT NULL)`, a length and blank check on `reason`.
- No column changes on `users`: `erased_at`, nullable name, email, and password, and the erased check exist since migration 0001.
- `AuditEvent.targetType` gains `deleted_request` and `erasure`.

Contract (v0.18.0, T1; minor, nothing breaking in shape):
- `deactivateUser`: permission, refusal order, effects (sessions, handover, section, roles kept), the no-op; the 409 codes already listed.
- `reactivateUser`: a 409 response (`invalid_transition` for an erased user), roles back, no section, no work.
- `appointGc`: the handover replaces "first GC only"; `gc_already_appointed` means the user is already the GC; per Q2 and Q3; summary rewritten.
- `endOutgoingGc`: permission, 409 when none, the effect.
- `changeRequester`: permission, states, a 409 response, eligibility, 429, the email and event.
- `deleteRequest`: `request.delete`, states, what is removed and what the record keeps.
- `listErasureRequests`, `decideErasureRequest`: permission, refusals, Q4's `user_active`, what is erased (Q1), backups.
- `RequestAction` gains `change_requester` and `delete`; `Permission` gains `request.delete`; `ProblemCode` gains `user_active` (Q4 (a)); `ErasureInput.reason` gains a pattern.
- `Notification.kind`: `gc_replaced`, `approval_inherited` (Q3b), `requester_changed`; the email link list gains all three.
- `AuditEvent`: `user.deactivated`, `user.reactivated`, `gc.outgoing_ended`, `request.requester_changed`, `request.deleted`, `privacy.erasure_carried_out`, `privacy.erasure_refused`, and `previousGc` on `gc.appointed`.
- `getRequest`, `listRequests`: what the outgoing GC reads (T12).
- Behaviour changes without a schema change, named in the handoff: `appointGc` no longer refuses while a GC exists; a deactivated user gets no email.

Product and design docs (T1):
- design.md section 3: `erasure_decisions`; the one outgoing GC; what erasure clears; section 5: backups keep erased data up to 25 days.
- codebase.md section 4: `users/tenant-gc.ts` as a public read file; section 7: the handover and `createRequest` lock order above.
- prd.md: FR-8.13 gains Q1's scope sentence.
- roadmap.md (Q5b): the phase 9 exit criterion for the tenant export moves to a new operator API item with tenant deletion.

## Tasks

Every endpoint task also: registers the operation in its feature's `routes.ts`, adds a route test that validates the reply against the contract, adds its case to `CASES` in `test/tenant-isolation.test.ts`, removes the operation's `x-status: planned`, and bumps the contract's patch version.
Every refusal test asserts that no row and no audit event was written.
Every race test names its guard and is mutation-checked at its own caller (codebase.md section 8).
Every task is ticked only after `pnpm check` passes, run outside VS Code (`systemd-run --user`), with its last lines in the report.

- [x] T1 Contract v0.18.0, docs, ADR, and handoff - done when: every item of the mini design's contract list is in `openapi.yaml` at 0.18.0, design.md, codebase.md, prd.md, and ADR 0013 carry the changes above, the owner reviews T1 alone, and only then a `handoff` issue opens on the frontend listing the new operations by role, the handover with one worked example (Huda to Khalid, what each sees the next minute and a month later), erasure's effect on `PersonRef`, the new kinds and codes, and one `data` example per new audit code / test: `pnpm --package=@redocly/cli dlx redocly lint contracts/openapi.yaml` reports no errors; `pnpm vitest run src/platform/contract src/core/refusal.test.ts test/contract-coverage.test.ts` and `pnpm typecheck` pass / needs: Q1 to Q5
- [x] T2 Deactivate: refusals and guards - done when: `deactivateUser` is live in `users/commands/deactivate-user.ts` with the refusal order, the no-op, status, `deactivated_at`, sessions deleted, and `user.deactivated` in one transaction, and a user who never finished sign-up is cleared as in Q7; T2 builds the one function that clears a user's personal data (user row, roles, tokens, outbox, notifications, the rate-limit rows holding the email in `verification_resends` and `login_failures`, and lookup counts keyed to the person), and T17 extends it with the erasure-only parts / test: `deactivate-user.test.ts`: an open session is refused on its next call (401); login and password reset are refused; the active GC is 409 `is_active_gc`; two Tenant-Admins deactivating each other at once end with one active (mutation: the guard's lock removed at this caller); deactivate racing `removeRole` of the other Tenant-Admin, the same; deactivate racing `appointGc` of the same user ends with no deactivated GC (mutation: the user lock dropped at the `deactivateUser` call site only); a handler gets 403; deactivating an invited user clears name, email, and password and sets `erased_at`; the same address can be invited again; the cleared address signs up again on a registered domain and gets a new account; requests naming a prepared requester read back with `erased: true`; the clearing removes the person's `verification_resends` and `login_failures` rows; race tests: deactivate-clear racing `acceptInvite` for the same invited user, and racing a `createRequest` with `onBehalfOf` that re-invites the same prepared account, each end with no password on an erased row and no invite to a cleared user; clearing a `pending_verification` user racing `verifyEmail`, and racing `signup` for the same address on an unverified or prepared row, each end with no password and no name on an erased row (mutation: the user lock dropped at the `deactivateUser` call site only) / needs: T1
- [x] T3 Deactivate: work and section - done when: deactivation calls `handOverOpenWork` and the section step of `removeRole`, and deletes live invitations and reset links / test: two open requests move to the GC with `work_reassigned_to_gc` in-app and as an outbox email and their SLA unchanged; a section manager's section becomes managerless and the GC gets `approval_requested` for waiting approvals; the user's workload row is gone from `GET /oversight`; deactivation racing a reassign to that user ends without `40P01` (mutation: claim requests before the user lock) / needs: T2
- [x] T4 Login and email for deactivated users - done when: the session write in login requires `status = 'active'`, and the sweep sends no email to a deactivated user / test: `login.test.ts`: a deactivation committed during the password check leaves no session (mutation: drop the status condition from the write); `send-due-emails.test.ts`: a pending email to a deactivated user is not sent / needs: T2
- [x] T5 Reactivate - done when: `reactivateUser` is live with the no-op, 409 for an erased user, and `user.reactivated` / test: `reactivate-user.test.ts`: the user logs in again with the same roles, no section, and no requests back; the record shows who reactivated them (FR-8.6 check); an IT-Admin may, a handler gets 403; reactivating a user cleared at deactivation is 409 `invalid_transition` / needs: T2
- [x] T6 Deactivate demo slice check - done when: `GET /users` and `GET /users/{id}` show `deactivatedAt`, and the handler picker excludes deactivated users / test: `list-users.test.ts` gains a deactivated user absent from `assignable=true` / needs: T3
- [x] T7 One GC read - done when: `users/tenant-gc.ts` exports `findTenantGcId` and `lockLiveGcGrant`, the copy in `requests/queries.ts` is gone, and every caller imports the one read / test: `tenant-gc.test.ts`: an outgoing GC, an expired grant, and another tenant's GC are never returned; `pnpm check` passes with no other change / needs: T1
- [x] T8 Handover schema - done when: migration 0028 is applied and `pnpm db:types` rerun / test: `test/tenancy-schema.test.ts`: a second `outgoing_gc` grant in one tenant is refused, one in each of two tenants is allowed / needs: T1
- [x] T9 `tenant_not_ready` under a lock - done when: `createRequest` re-reads the live GC grant `FOR KEY SHARE` inside its transaction just before `insertRequest` / test: a held transaction deletes the GC grant; `createRequest` waits, then answers 409 `tenant_not_ready` and writes nothing (mutation: drop the in-transaction read, and a request is stored for a tenant with no GC); a log-and-accept naming the old GC as handler racing the handover ends without `40P01` / needs: T7
- [x] T10 GC handover - done when: `appointGc` runs the handover per the defaults and Q2, with `gc_replaced` and `previousGc` / test: `appoint-gc.test.ts`: Khalid is GC and Huda `outgoing_gc` with `ends_at` one month later; Huda's open requests are Khalid's; Huda gets `gc_replaced` in-app and by email (FR-8.11 check); a new triage request, a breach escalation, and an approval of an investigation go to Khalid; two appointments at once end with one GC and one outgoing GC (mutation: the user locks out of ID order, or the grant lock removed); Huda, still GC, appoints Ali while another Tenant-Admin's handover to Khalid commits; Huda's call ends 403 and Ali is not GC (mutation: check the caller's outgoing grant only before the user locks); appointing a user while they are being deactivated ends with no deactivated GC (`user_not_active` or the deactivation waits) (mutation: drop the appointee's user lock at the `appointGc` call site); a third handover within the month removes the first outgoing GC; the outgoing GC appointing anyone (herself or a third person) is 403 and writes nothing; another Tenant-Admin appointing her back is allowed; mutation: remove the outgoing-GC check in `appointGc` and the test turns red / needs: T7, T8, Q2
- [x] T11 Inherited approvals - done when: the handover sends the new GC one `approval_inherited` notification and email ("You inherited this approval from the previous General Counsel", naming no one) per request in Approval whose approver was the old GC, claimed with `SKIP LOCKED`, never twice for a request the work handover already told them of / test: three waiting approvals give Khalid three `approval_inherited` notifications and three emails, and none of the notices or emails names Huda or any person, and no `approval_requested`; Huda nothing new; a request outside Approval nothing / needs: T10
- [x] T12 Outgoing GC is read-only - done when: `test/outgoing-gc-read-only.test.ts` walks every operation from the contract as Huda: every request read answers (investigations included, FR-R11), every command on a request she did not file is 403 or 404 (on one she filed herself she acts as its requester), and with the clock moved past `ends_at` every read is 404 / test: the operation list is read from the contract and the test fails if one is missing; mutation: give `outgoing_gc` `request.triage` (or `request.approve_any`) in `src/core/permissions.ts` and the command cases turn red / needs: T10
- [x] T13 End outgoing GC - done when: `endOutgoingGc` is live per the defaults / test: `end-outgoing-gc.test.ts`: Huda's next read is 404 at once; with no outgoing GC it is 409; a GC gets 403; Huda ending her own month is 403 and writes nothing; `gc.outgoing_ended` is in `GET /audit-events`; mutation: remove the outgoing-GC check in `endOutgoingGc` and the test turns red / needs: T10
- [x] T13b Outgoing GC gains no working role - done when: `grantRole` refuses 403 a `handler` or `section_manager` grant to a user holding a live `outgoing_gc` grant, per Q14, and the T12 walk's `grantRole` classification names this rule / test: `grant-role.test.ts`: Huda, outgoing GC and Tenant-Admin, granting herself `handler` is 403 and writes nothing; another Tenant-Admin granting her `handler` is 403; after her month is ended (`endOutgoingGc`) the grant is allowed; mutation: remove the check and the test turns red / needs: T13, Q14
- [x] T14 Change requester - done when: migration 0029 is applied and `changeRequester` is live per the defaults / test: `change-requester.test.ts`: Noura sees the request and Sara gets 404; the history shows both requesters (FR-8.8 check); a new address gets a prepared account and an invite email; the handler as new requester is 422; a closed request is 409; the 61st call in the hour is 429; a racing `reassignRequest` making Noura the handler ends with one of the two refused (mutation: drop the request lock at this caller) / needs: T1
- [x] T15 Delete a closed request - done when: `deleteRequest` is live per the defaults, with `request.delete` in `src/core/permissions.ts` / test: `delete-request.test.ts`: the request and every child row are gone, the attachments are unlinked and the next sweep pass removes the stored files, `request.deleted` is in `GET /audit-events` with the reference only (FR-8.12a check); an open request is 409; a handler gets 403; `test/request-children-schema.test.ts` fails when a foreign key to `requests` is not handled (mutation: a scratch table pointing at requests) / needs: T1
- [x] T16 Erasure decisions and refusal - done when: migration 0031 is applied, `listErasureRequests` and the refuse path of `decideErasureRequest` are live / test: a refusal without a reason, or with only spaces, is 422 and writes nothing (FR-8.14 check); a refusal is listed with its reason and the GC; the event holds no reason (FR-8.15 check); a handler gets 403 / needs: T1
- [x] T17 Carry out erasure - done when: the carry-out path clears everything in the erasure defaults and Q1 in one transaction, by extending the function T2 built to clear a user's personal data with the erasure-only parts (messages, attachment names) / test: `decide-erasure-request.test.ts`: every request, history, message, audit event, section list, and user reply naming the person shows `erased: true` with a null name; an active user (`user_active`, which covers the GC and the last Tenant-Admin) and an erased user are refused; erasure racing an `acceptInvite` of an invited person ends 409 `user_active` with her active (mutation: the user lock removed in `lockSubject`); erasure racing a `changeRequester` to her old address ends with the request naming a new, non-erased prepared account and no invitation, email, or notification for her (mutation: `FOR SHARE` dropped in `findTenantUserByEmail`); when `changeRequester` commits first, a request naming an erased person is the correct result under Q1 / needs: T16, T3, Q1, Q4
- [x] T18 No trace left - done when: `test/erasure-leaves-no-trace.test.ts` holds the column walk and the column classification test from the defaults / test: after erasing a person who signed up, failed a login, asked for a resend, submitted, wrote messages, uploaded a file, and was notified, and after deactivating a person before they finished sign-up, no column holds their name or email; adding a scratch `text` column fails the classification test / needs: T17
- [x] T19 Test profile and handoff - done when: `seed-demo.ts` adds `leaver@acme.sa` (with one open request) and `former@acme.sa` (deactivated), `check-profile.ts` checks both and the new email links (`gc_replaced`, `approval_inherited`, `requester_changed`), `docs/test-profile.md` gains the accounts, the roster count (nine), the shared-tenant rule for lifecycle actions, and a Changes line; the `handoff` issue opens on the frontend before the slice merges, with the roster count change at the top / test: the `e2e-profile` CI job passes; vitest roster counts unchanged / needs: T5, T13, T14
  - Done: seed, check, and page. The `handoff` issue opened on the frontend on 2026-12-17 with the owner's yes: amoorihesham/watheeq-front#65.
  - Note: the seeded request takes reference `2026-0001`, so a run's first new request is `2026-0002`; the page and the check say so.
- [x] T21 Phase 9 demo - done when: `test/demo/phase-9.test.ts` runs the two exit demos over HTTP against a listening server, the dump demo using `pg_dump` of the demo's database from the `db-test` container with a timeout, and no phase 9 operation keeps `x-status: planned` / test: the demo passes in `pnpm check`, and you run it once yourself outside VS Code / needs: T3, T18

## Slices

Each slice is one branch and one PR into `dev`, reviewed as a whole.

| Slice | Branch | Tasks | Ends in | Changed files (estimate) | Contract change |
|---|---|---|---|---|---|
| A. Contract | `feat/phase-9` | T1 | Contract v0.18.0, docs, ADR 0013, this plan, the handoff | 7 | 0.18.0 minor: lifecycle and privacy operations specified; not breaking |
| B1. Deactivate | `feat/phase-9b1-deactivate` | T2, T3 | IT-Admin deactivates a user; work lands with the GC | 34 | `deactivateUser` loses `x-status: planned`, 0.18.0 to 0.18.3 |
| B2. Reactivate and close gaps | `feat/phase-9b2-reactivate` | T4 to T6 | Login and email skip deactivated users; IT-Admin reactivates | about 12 | `reactivateUser` loses `x-status: planned`, one patch |
| C. GC handover | `feat/phase-9c-handover` | T7 to T13 | A new GC takes over; the outgoing GC reads for a month | 35 | `endOutgoingGc` live, `appointGc` markers removed, one patch each |
| D. Request records | `feat/phase-9d-requests` | T13b, T14, T15 | The outgoing GC gains no working role; the GC changes a requester and deletes a closed request | 25 | `changeRequester`, `deleteRequest` live, one patch each |
| E. Erasure | `feat/phase-9e-erasure` | T16 to T18 | The GC refuses or carries out an erasure, proven across every column | 18 | `listErasureRequests`, `decideErasureRequest` live, one patch each |
| F. Proof | `feat/phase-9f-proof` | T19, T21 | The profile, its handoff, and the demo | 7 | a patch only if the profile wording moves the contract |

- Slice A carries this plan, so the plan, contract, and doc changes merge together.
- B, D, and E each branch from A and need nothing from each other except T17 needing T3 (E after B); C after B, since the handover and deactivation share the GC guard; F last.
- Slice B split in two on 2026-12-16: T2 and T3 grew to 34 files with the lock fixes their review found (every call that locks the user before its link), past the 24 planned for all of B. B2 branches from B1.
- Slice D kept as one PR at 42 files on 2026-12-17, owner's decision: the review added migration 0030 (discarded attachments) and the users-before-requests flip in `changeRequester` and `reassignRequest`, past the 40-file limit; splitting the flip into its own PR was offered and declined.
- Counts exclude `src/platform/db/schema.ts` and the lockfile.
- T7 counts its callers: five files in `requests`, three in `users`, their tests where an import changes; it is why C is the largest slice.
- If C passes 40, T7 moves to the start of B (B then about 36).
- T19 touches no shared vitest fixture by design; if `seed-demo.ts` turns out to share the builder behind `makeTenant()`, the accounts move to a profile-only step rather than growing the fixture.

## Endpoints this phase delivers, in order

The frontend can mock them all from T1; the order is for its switch to the real API.
1. `POST /users/{id}/deactivate`, `/reactivate` (T2, T5), the team screen.
2. `POST /gc-appointment` with a GC in place, `POST /outgoing-gc/end` (T10, T13).
3. `POST /requests/{id}/change-requester`, `DELETE /requests/{id}` (T14, T15), driven by `allowedActions`.
4. `GET` and `POST /erasure-requests` (T16, T17).

## Why the tasks are sliced where they are

- T2 and T3 are split because the refusals and session end are a security boundary, while T3 reuses phase 7 and 8 code whose lock order is its own proof.
- T7 is alone because it changes no behaviour and touches many callers; doing it first keeps the handover diff readable.
- T9 is apart from T10 so the createRequest lock is mutation-checked at its own caller, not hidden behind the handover's locks.
- T12 and T18 are their own tasks though they add no endpoint: they are the phase's two main rules, proven across every operation and every column.

## Concepts hidden in the tasks

- T9: time of check to time of use again; the early read answers the refusal order, the read inside the write is the one that guards.
- T10: lock order across two user rows; locking in ID order is what keeps two appointments at once from waiting on each other.
- T17: anonymisation versus deletion; the user row stays so every link to it still points somewhere (ADR 0005), and only the personal values go.
- T18: a test that classifies every column turns "remember to erase new data" into a failing check.

## Where the two sides will most likely disagree

The handover: a frontend that treats "GC" as one fixed person per tenant, or caches `/me` permissions, will show GC buttons to Huda after Khalid's appointment; check early that the T1 handoff's worked example says her permissions change on her next call.
Second place: `gc_already_appointed` changes meaning (the user is already the GC, not "a GC exists"); a screen that hides the appointment form while a GC exists must change.
Third place: erased people; every `PersonRef` may show `erased: true` with a null name, and `User.email` is null, which list and detail screens must render.
Fourth place: the profile's shared tenant; a frontend test that deactivates or appoints with the shared accounts breaks later tests in the run.

## Risks

- Phase growth: 20 tasks in six slices against the roadmap's M; the growth is the handover's locks and the erasure proof.
- A deadlock in the handover, which locks two users, grants, requests, and claims approvals: prevented by the order in the defaults, with race tests per caller; a `40P01` in any log is a defect, never retried.
- Erasure missing a column: guarded by T18's classification test; erasure cannot be undone, so the column list is reviewed in slice E before merge.
- Text that names a person written by someone else (Q1 (a)) survives erasure; the contract and ADR 0013 say so.
- Backups hold erased data for up to 25 days; stated in the contract and design.md, owned by the operator.
- `deleteRequest` leaving files in storage if the sweep is off (`SWEEP_ENABLED=false`): the files go on the next pass with the sweep on; already a pre-deployment item.
- Profile changes breaking the frontend's e2e counts: the handoff opens before slice F merges with the count change first (T19).

## Deferred hardening (each with the trigger that brings it back)

- Tenant export and deletion (Q5, Q5b, deferred 2026-12-15): built as part of the operator API; trigger, planning the operator API, or a pilot contract asking to see deletion working.
- Paging for `listErasureRequests`: trigger, a tenant passes 200 erasure decisions.
- Inherited approval notices missed by `SKIP LOCKED` (phase 8 D-a, now also in T11): trigger, a user reports a missing approval notice after a GC change.
- A breach alert fired at the handover instant can go to the old GC, because `fire-escalations.ts` reads the GC without a lock; harmless, she can still read it: trigger, a customer reports a missed breach alert after a GC change.
- The sweep reads the recipient's status without a lock and sends afterwards, so a deactivation committing in between lets one email through (the same window already exists for erased): trigger, a customer reports an email received after deactivation, or the sweep moves to sending in parallel.

## Mutation checks

Each line: the guard removed or changed, and the test that went red (all in `src/`, run 2026-12-15 against the slice B review fixes; each mutation was restored).
A race test that fails leaves its held transaction waiting, which can also turn a later test of the same file red (the clearing-versus-prune test did after the first three lines); only the named test is the proof.

- T2/T3, `acceptInvite`: dropped `lockUserStatus` in `accept-invite.ts`; red: `deactivate-user.test.ts` "acceptInvite queues on the user row before it touches its invitation".
- T2/T3, `verifyEmail`: dropped `lockUserStatus` in `verify-email.ts`; red: `deactivate-user.test.ts` "verifyEmail queues on the user row before it touches its verification".
- T2/T3, `signup` prepared path: status read without the lock in `signup.ts`; red: `deactivate-user.test.ts` "sign-up on a prepared row queues on the user row before it touches its invitation", and `signup-prepared.test.ts` "after an accept-invite committed first, treats the address as an existing account".
- T2/T3, `signup` pending path: dropped `lockUserStatus` in `signup.ts`; red: `deactivate-user.test.ts` "a sign-up on a pending address spends no resend slot on a row cleared while it waited".
- T2/T3, `requestPasswordReset`: status read without the lock in `request-password-reset.ts`; red: `deactivate-user-work.test.ts` "requestPasswordReset leaves no reset link for a user deactivated meanwhile".
- T2/T3, `resendVerification`: dropped `lockUserStatus` in `resend-verification.ts`; red: `deactivate-user-work.test.ts` "resendVerification leaves no link and no email for a pending user cleared meanwhile".
- T2, `deactivateUser`: replaced `lockTenantAdminGrants` with an unlocked read in `deactivate-user.ts` only; red: `deactivate-user.test.ts` "two Tenant-Admins deactivating each other at once end with one active", "two real deactivations at once leave exactly one active Tenant-Admin", and "deactivate racing removeRole of the other Tenant-Admin ends with one active admin".
- T2, `removeRole`: rule back to counting all admin grants (`admins.length === 1 && admins[0] === userId`) in `remove-role.ts`; red: `deactivate-user.test.ts` "removeRole of an admin racing the other admin deactivated leaves one active admin".
- T5, `reactivateUser`: read the user row without `lockUserForStatusChange` in `reactivate-user.ts`; red: `reactivate-user.test.ts` "a reactivation that waited for an erasure finds the user erased and refuses".
- T2, `createRequest` lookup: dropped `.forShare()` in `findTenantUserByEmail` (`requests/queries.ts`); red: `deactivate-user.test.ts` "a createRequest behind a clearing finds the address free and invites a new account, not the cleared one".
- T3, `deactivateUser`: moved `handOverOpenWork` above the user lock in `deactivate-user.ts`; red: `deactivate-user-work.test.ts` "lists the request that landed on her while the deactivation waited for her row"; the free-running smoke test in the same file went red in that run too, but it is not the proof.
- T4, `login` session write: dropped the `status = 'active'` condition in `insertSession` (`auth/queries.ts`); red on 5 of 5 runs: `login.test.ts` "starts no session when a deactivation commits during the password check" (run 2026-12-16, restored). The test holds an uncommitted deactivation open, so the login's plain read sees `active` and `insertSession` (FOR SHARE) must wait on the row; it asserts the login is blocked, then refused after the commit. It needs no slow hash, because the held row, not timing, orders the two sides.
- T4, sweep: dropped the `recipientDeactivated` branch in `send-outbox-email.ts`; red: `send-due-emails.test.ts` "leaves a pending email to a deactivated user unsent, and still sends the active user their own" (run 2026-12-16, restored).
- T9, `createRequest`: dropped the in-transaction `lockLiveGcGrant` read in `create-request.ts`; red on 5 of 5 runs: `create-request.test.ts` "waits for a held deletion of the GC grant, then answers 409 tenant_not_ready and writes nothing" (run 2026-12-16, restored). The held deletion is uncommitted, so the early pool read still sees the GC; the test asserts the call is blocked, then refused after the commit. Moving the lock to the start of the transaction (before the handler's eligibility read) turned `create-request-accept-now.test.ts` "a log-and-accept naming the old GC as handler ends without 40P01 ..." red with `40P01` (restored); that test now drives the real `appointGc` (see the slice C review line below).
- T10, `appointGc` user lock order: dropped `.sort()` of the user IDs in `appoint-gc.ts`; red on 5 of 5 runs: `appoint-gc.test.ts` "holds the lower user row while it waits for the higher one" (run 2026-12-16, restored). The held row is the appointee's, the higher ID; the test proves the lower row (the GC's) is already locked by a `NOWAIT` probe. Two appointments at once cannot show the order, since they share only the GC's row.
- T10, `appointGc` grant lock: removed `lockGcGrants` in `appoint-gc.ts`; red on 5 of 5 runs: "locks the old GC grant row before it deletes any grant" (the same probe on the old GC's grant row, while an earlier outgoing grant is held).
- T10, `appointGc` appointee lock: read the appointee's row without the lock in `appoint-gc.ts`; red on 5 of 5 runs, run alone: "waits for a deactivation of the appointee and then refuses 409 user_not_active". In the whole file it was red on 3 of 5, because a failing held-transaction test can leave the file's later tests in a hook timeout; the isolated runs are the proof.
- T10, `appointGc` outgoing-GC check: removed in `appoint-gc.ts`; red on 5 of 5 runs: "refuses 403 the outgoing GC appointing herself", "... a third person", and "refuses 403 a GC whose own handover to Khalid committed while she waited".
- T10, `appointGc` caller check only before the user locks: moved the check before the locks in `appoint-gc.ts`; NOT red (3 of 3 runs on the race test): the command re-reads the GC after the locks and starts over when it changed, and the second pass runs the early check on the committed state, so the two placements answer the same. The guard that proves the 403 is the check itself (previous line), which is red.
- T12, `outgoing_gc` role table in `src/core/permissions.ts` (2026-12-16, restored each time): adding `request.triage` turned 8 cases red (getRequest's empty `allowedActions`, accept, reject, edit, reassign, postMessage, the unchanged-state check, the own-request check); adding `request.approve_any` turned 3 red (getRequest, approveRequest, sendBackRequest). Adding `request.work` alone, the mutation named in the task, stays GREEN (43 of 43): every work command also needs the assigned-handler or GC relationship, which she never has, so the permission alone opens nothing. Not a gap in the test; the task line named a mutation that cannot turn it red.
- T11, inherited approvals filter: dropped the "approver was the old GC" filter in `findApprovalsOfGc` (`notify-approver.ts`); red: `appoint-gc.test.ts` "tells Khalid once per approval he inherits, in-app and by email, naming no one" (run 2026-12-16, restored). The request a section manager approves is the one that proves it.
- T11, inherited approvals claim: `tellInheritedApprovals` read the requests with `findApprovalRequests` instead of `claimApprovalRequests`; red: "leaves an approval another command holds unannounced instead of waiting for it (SKIP LOCKED)" (run 2026-12-16, restored); the plain read waits on the held request's row when the notice's foreign key is written. The "never twice" rule has no separate guard: a request told of by the handover with `approval_requested` had a section manager as approver, so it is not on the list.
- T13, `endOutgoingGc` outgoing-GC check: removed `userId === actor.userId` in `end-outgoing-gc.ts`; red on 5 of 5 runs (2026-12-16, restored): `end-outgoing-gc.test.ts` "refuses 403 Huda ending her own month, and writes nothing" and `routes.test.ts` "answers 403 for the GC, the IT-Admin and the outgoing GC herself, and 401 with no session". The walk in `outgoing-gc-read-only.test.ts` stays green: its Huda lacks `roles.manage_admin`, so the permission check refuses her first. The command takes no lock of its own: the delete takes the one `outgoing_gc` row, so a held handover is waited for and the call then answers 409 (test "waits for a handover that holds the grant, then finds it gone").
- T16, `decideErasureRequest` user lock: dropped `.forNoKeyUpdate()` in `lockSubject` (`privacy/queries.ts`); red on 5 of 5 runs: `decide-erasure-request.test.ts` "waits for an erasure that holds the user row, then finds her erased: 409, nothing written" (run 2026-12-17, restored).
- T16, `decideErasureRequest` permission: removed the `canDecideErasure` check in `decide-erasure-request.ts`; red on 1 of 1 run: "refuses 403 a handler and the Tenant-Admin, and writes nothing" and `routes.test.ts` "answers 403 for a handler, 404 for an unknown user, and 401 with no session" (restored).
- T16, `decideErasureRequest` blank reason: disabled the blank check in `decide-erasure-request.ts`; red on 1 of 1 run: the three "refuses 422 required" cases and `routes.test.ts` "answers 422 for a blank reason ..." (restored).
- T17, `decideErasureRequest` user lock: dropped `.forNoKeyUpdate()` in `lockSubject` (`privacy/queries.ts`; 2026-12-17, restored); red on 5 of 5 runs, four tests each run: `decide-erasure-request.test.ts` "waits for an acceptInvite that holds her row, then refuses user_active: she is active, nobody erased" (real commands: `acceptInvite` locks her row and waits on a gate holding her invitation; without the lock the erasure clears an account that is becoming active), "queues behind a changeRequester to the person, which commits first, and she then reads erased", "queues a changeRequester to her old address behind an erasure that holds her row, and names a new account", and the T16 "waits for an erasure that holds the user row".
- T17, `findTenantUserByEmail` `FOR SHARE` (`requests/queries.ts`, shared by `createRequest` and `changeRequester` through `findOrPrepareRequester`): removed the `forShare()` line (2026-12-17, restored); red on 5 of 5 runs, two tests each run: "queues a changeRequester to her old address behind an erasure that holds her row, and names a new account" (a real erasure held on her notification row, then a real `changeRequester`) and "queues behind a changeRequester to the person, which commits first, and she then reads erased".
- T17, `decideErasureRequest` `user_active` check: replaced the status condition with `false` in `decide-erasure-request.ts` (restored); red on 5 of 5 runs: "refuses 409 user_active an active user, the GC, and the last Tenant-Admin, and writes nothing", the reactivation race above, and `routes.test.ts` "answers a carry out 201 ...".
- T17, `clearPersonalData` erasure-only part: replaced `if (erasure)` with `false` in `clear-personal-data.ts` (restored); red on 5 of 5 runs: "clears Sara, her messages and file names, and every read shows her erased with no name".
- T18, the column classification: added a scratch `text` column (`ALTER TABLE users ADD COLUMN scratch text`, a temporary migration 0032, removed after); red on 5 of 5 runs: `erasure-leaves-no-trace.test.ts` "classifies every text, varchar, text[], and jsonb column ..." names `users.scratch` (2026-12-17, restored).
- T18, the column walk: commented out `clearMessageBodiesOf` in `clear-messages-of.ts`; red on 5 of 5 runs: "finds neither the name nor the email anywhere after an erasure" (1 failed, 2 passed each run). Commented out `deleteSignInRecords` in `clear-personal-data.ts`; red on 5 of 5 runs, both walk tests (2 failed, 1 passed each run). Both restored.
- T18, the walk's before-check (slice E review, 2026-12-17): it now demands her name or email in every `erased` column of the classification (`users.password_hash` and `outbox_emails.link_path` checked by her rows), with a failed login as her last step before the erasure, so a column classified `erased` that nothing clears fails the walk. Reclassified `requests.reference` as `erased` (restored); red on 5 of 5 runs: "finds neither the name nor the email anywhere after an erasure". Commented out `deleteResendsOfEmail` in `delete-sign-in-records.ts` (restored); red on 5 of 5 runs, both walk tests (2 failed, 1 passed each run).
- T18, unattached uploads (slice E review): the first corrected walk, with an upload named after her and attached to nothing, was red on `attachments.filename`; the erasure now renames those uploads to `deleted` too (Q1 (a), as for files on her messages; discarding would delete a file, which Q1 (c) rejected, and the rename leaves the live database with no name at once). Dropped the unattached branch in `renameAttachmentsOnMessagesOf` (restored); red on 5 of 5 runs: "finds neither the name nor the email anywhere after an erasure".
- T18, the walk found one column: `attachments.filename` of an unattached upload, in the slice E review. The list lives in `src/users/core/erasure-columns.ts`, beside the erasure code, so one review covers both.
- Slice C review, M1, `lockLiveGcGrant`: removed the second read in `tenant-gc.ts`; red on 5 of 5 runs (2026-12-16, restored): `create-request.test.ts` "is stored, not refused tenant_not_ready, when a handover replaces the GC while it waits". It races the real `appointGc`, held on an earlier outgoing GC's grant row so it holds the old grant `FOR UPDATE`. The T9 test above stays: a held delete with no insert is the second null, which is real.
- Slice C review, M2, `handOverOpenWork`: replaced `lockLiveGcGrant` before the requests with the plain `findTenantGcId` after them in `hand-over-open-work.ts` (the one lock both call sites share); red on 5 of 5 runs each, run one test at a time (2026-12-16, restored): `deactivate-user.test.ts` "deactivateUser moves the work to the new GC, not the outgoing one, when it waited for the handover" and "removeRole of the handler role moves the work to the new GC, not the outgoing one, when it waited for the handover". Run together, the first failing test leaves its held handover open and can hide the second. `appointGc`'s own call of `handOverOpenWork` locks the grant it just inserted in its own transaction, which does not wait.
- Slice C review, M3, `appointGc` retry guards (2026-12-16, restored): replacing `if (gcId === null) return false` with a throw turned "ends two first appointments at once with the later one handing over from the first" red on 5 of 5 runs. Deleting `if (gcId !== gcBefore) return false` stays GREEN on 5 of 5 runs of "ends two handovers at once with one GC and one outgoing GC": without it the second pass runs with the stale `gcBefore`, takes the grants, and ends in the same state as the retry; the only difference is the first appointee's user row, which it no longer locks. No test names a difference, so none was written; the guard is kept for that missing lock.
- Slice C review, S3, `createRequest`: moved `lockLiveGcGrant` before the handler eligibility read in `create-request.ts`; red on 5 of 5 runs with `40P01` (2026-12-16, restored): `create-request-accept-now.test.ts` "a log-and-accept naming the old GC as handler ends without 40P01 while a real handover runs (users, then the grant)". The real `appointGc` is held on the appointee's user row, so it holds the old GC's row and not yet the grant.
- Slice C review, S4, `tellInheritedApprovals`: dropped the `approverId !== newGcId` skip after the claim in `notify-approver.ts`; red on 5 of 5 runs (2026-12-16, restored): `appoint-gc.test.ts` "tells Khalid nothing of an approval whose section gained a manager after the list was read". The handover is held on an earlier outgoing GC's grant row, after the list was read, and `updateSection` commits in the gap.
- T14, `changeRequester` request lock: replaced `findVisibleRequestForUpdate` with an unlocked visibility read inside the transaction in `change-requester.ts` only (2026-12-17, restored); rerun against the tests rewritten for the users-before-requests order (S4): red on 5 of 5 runs, only `change-requester.test.ts` "ends with one refused when the reassign makes Noura the handler first (the request lock at this caller)". The test "ends with one refused when the change makes Noura the requester first" no longer proves this lock: the reassign's locked-row re-check does (the S4 `reassignRequest` locked-row line below).
- T15, `deleteRequest` request lock: removed `.forUpdate()` in `findVisibleRequestForDelete` (`visibility.ts`; 2026-12-17, restored); red on 5 of 5 runs: `delete-request.test.ts` "ends two deletes at once with one deletion and one 404 (the request lock at this caller)". Without the lock both calls pass the read, both fulfil, and `request.deleted` is written twice (a delete of a row already gone is not an error). `test/lock-strength.test.ts` also turns red on its stale allowlist entry.
- T15, `deleteRequest` permission: dropped the `request.delete` condition in `canDelete` (`policies.ts`; restored); red on 5 of 5 runs: `delete-request.test.ts` "refuses 403 a handler, the requester, and writes nothing", `outgoing-gc-read-only.test.ts` "deleteRequest is refused before ends_at" (the walk now aims it at a rejected request, so the state check cannot hide it), `policies.test.ts` "never offers delete to a ...", and the `allowedActions` route tests.
- T15, `deleteRequest` state check: removed the closed-or-rejected check in `delete-request.ts` (restored); red on 5 of 5 runs: `delete-request.test.ts` "refuses 409 a request waiting for triage, and an open one, and writes nothing" and `routes.test.ts` "answers 409 on a request that is not closed".
- T15, foreign keys to `requests`: a scratch table with a foreign key to `requests` created in the test's database (restored); red on 5 of 5 runs: `test/request-children-schema.test.ts` "are all handled by deleteRequest", listing `scratch_request_child` as unhandled.
- Slice D review, M2, `linkUnlinkedUploads` (`attachments/queries.ts`): removed `.where('discarded_at', 'is', null)`; red on 5 of 5 runs (2026-12-17, restored): `delete-request.test.ts` "refuses to link a deleted request file again, on a new request or a message (attachment_not_usable)". Dropping the `discarded_at is not null` branch of the stale-upload query instead turns "sweeps at once a file uploaded an hour before the delete, within the grace" red.
- T13b, `grantRole` outgoing-GC check: removed the `hasLiveOutgoingGcGrant` condition in `grant-role.ts` (2026-12-17, restored); red on 5 of 5 runs (rerun 2026-12-17 outside VS Code, restored): `grant-role.test.ts` "refuses 403 Huda granting herself handler, and writes nothing", "refuses 403 another Tenant-Admin granting her handler, and writes nothing", and "waits for a handover holding her row, then refuses 403 and writes nothing". Dropping `lockUserForRoleChange` in `grant-role.ts` only (an unlocked read in its place; 2026-12-17, restored) turns red on 5 of 5 runs: `grant-role.test.ts` "waits for a handover holding her row, then refuses 403 and writes nothing" (the real `appointGc` holds Huda's row while it waits for Khalid's, and the grant must queue on it).
- Slice D review, M1, `changeRequester` early refusal of the request's own handler: made the unlocked handler-email check in `change-requester.ts` dead (`if (false)`; 2026-12-17, restored); red on 5 of 5 runs, both tests blocked on the handler's user row instead of ending at once: `change-requester.test.ts` "refuses before reading the user row, so a held removeRole never deadlocks" and "... a held deactivateUser never deadlocks".
- Slice D review, S4, `changeRequester` order: moved the request lock before `findOrPrepareRequester` in `change-requester.ts` only (2026-12-17, restored); red on 5 of 5 runs: `change-requester.test.ts` "moves the request of the outgoing GC to the appointee without 40P01: the handover wins, the change is refused" (`40P01`; the real `appointGc`, held at an earlier outgoing GC's grant row, holds the appointee's row) and "answers 409 and writes nothing when the request was rejected while the change waited" (the reject is blocked behind the lock instead of finishing). Both were also red before the fix.
- Slice D review, S4, `reassignRequest` order: removed the unlocked first pass (user row read before the request lock) in `reassign-request.ts` only (2026-12-17, restored); red on 5 of 5 runs: `reassign-request.test.ts` "reassigns Huda request to the appointee without 40P01: the handover wins, the reassign is refused" (`40P01`) and "answers 409 and writes nothing when the request closed while the reassign waited for the user row". Both were also red before the fix.
- Slice D review, S4, `deleteSection` test re-aimed (2026-12-17): `delete-section.test.ts` "ends without a deadlock when a reassign into the section is in flight" held the new handler's user row, which a reassign now reads before it locks the request. It now holds the section row and starts the delete first. Mutation: locked the section before clearing the stamps in `delete-section.ts` only (restored); red on 5 of 5 runs with `40P01`.
- Slice D review, S4, `reassignRequest` locked-row re-check: deleted the second `await judge(request, at)` (after the request lock) in `reassign-request.ts` only (2026-12-17, restored); red on 5 of 5 runs, four tests each run: `change-requester.test.ts` "ends with one refused when the change makes Noura the requester first", `reassign-request.test.ts` "409 invalid_transition: a reassign queued behind a close finds the request closed", "reassigns Huda request to the appointee without 40P01: the handover wins, the reassign is refused", and "answers 409 and writes nothing when the request closed while the reassign waited for the user row".
- Slice D review, S4, `changeRequester` locked-row re-check: deleted the `judge(tx, actor, request)` after the request lock in `change-requester.ts` only (2026-12-17, restored); red on 5 of 5 runs: `change-requester.test.ts` "answers 409 and writes nothing when the request was rejected while the change waited". The handover test stays green, since its refusal comes from the handler comparison, not `judge`.
- T21, dump demo: skipped `clearMessagesOf` in `clear-personal-data.ts` (3 runs) and kept the name in `clearUserRow` in `users/queries.ts` (2 runs); red on 5 of 5 runs: `test/demo/phase-9.test.ts` "erasing a deactivated requester leaves neither her name nor her email in a pg_dump ..." (run 2026-12-17, restored). The message body holds her name and email, so the body mutation shows in the dump.

## Notes for the retro

- 2026-12-15: one `pnpm check` run during T1 failed 1 test of 3839 on a docs-and-contract-only diff; the next two runs passed. The test was not captured. Next time a run fails, record the test name before rerunning; trigger to hunt it: a second unexplained failure.
- Slice D review, S4 (resolved 2026-12-17: the owner chose the reorder, fixed in this commit): `changeRequester` to the person being appointed GC, and `reassignRequest` to the appointee, deadlocked with the handover (the handover holds the appointee's user row and waits for the old GC's requests; the command held the request and waited for the row). Both now follow users before requests: unlocked read and refusals, the user row `FOR SHARE`, then the request lock and a second judgment on the locked row. `acceptRequest` still locks the request before reading the handler's user row (`isEligibleHandler`), and cannot deadlock today: every transaction holding a user row `FOR NO KEY UPDATE` (`appointGc`, `removeRole`, `deactivateUser`, `grantRole`) waits only on requests in state `open` or claims with `SKIP LOCKED`, and accept holds a request in `waiting_triage`. Trigger to revisit: a user-locking command that waits on requests not in state `open`.

## Retro (2026-12-17)

### Exit criteria
- Demo 1, deactivation ends the session and hands two open requests to the GC with a notification and an email: met, by `test/demo/phase-9.test.ts`, green in CI on #70.
- Demo 2, erasure leaves neither name nor email in a `pg_dump`, and the requests read back `requester.erased: true`: met, by the same file, with a check that the dump held both before the erasure.
- 409 `is_active_gc` and `is_last_tenant_admin`, including two deactivations at once: met, by `deactivate-user.test.ts` and its race cases, each mutation-checked.
- The outgoing GC reads every request and is refused every command, and reads nothing after the month or `endOutgoingGc`: met, by `test/outgoing-gc-read-only.test.ts` (operations read from the contract) and `end-outgoing-gc.test.ts`.
- Triage, approvals, and escalations go to the new GC at once (FR-8.9): met, by `appoint-gc.test.ts`.
- 403 per permission, NFR-3, contract-valid replies, nothing left planned: met, by `test/tenant-isolation.test.ts`, `test/contract-coverage.test.ts`, and the `NOT_BUILT` case of the demo; the contract at v0.18.15 has no operation marked `x-status: planned`.

### Changes versus plan
- Slice B was cut into B1 (#63) and B2 (#65) when T2 and T3 grew to 34 files with the lock fixes their review found.
- T13b was added after the slice C review raised Q14 (an outgoing GC granting herself a working role), and built first in slice D.
- Slice D was kept as one PR (#68) at 42 files by the owner's decision; the review added migration 0030 and the lock-order flip.
- Added in review, slice D: migration 0030, `attachments.discarded_at`, because a deleted request's files could be attached again by ID and were kept up to 24 h; `erasure_decisions` moved to migration 0031.
- Added in review, slice D: `changeRequester` and `reassignRequest` take the target person's user row before the request (owner's decision S4), which removed a `40P01` with the GC handover.
- Added in review, slice E: the erasure renames unattached uploads, and the column walk requires the person's data in every `erased` column before it erases.
- Added in review, slice E: the stand-in race test for reactivation and login was replaced by a real `acceptInvite` race.
- Added in review, slice F: the test profile rules for appointing a GC and deleting the leaver's request were corrected, and posted as a correction on watheeq-front#65.
- Slice estimates: D planned 25 files and took 42; E planned 18 and took 25; the growth was review findings each time.

### Decisions taken during the build
- Carry-out answered 404 until T17 built it, following the contract's rule for operations not built yet.
- Unattached uploads of an erased person are renamed, not deleted, per Q1 (a).
- The erasure column list stays a separate list; the walk's before-check keeps it in step with the clearing code.
- A deactivated current requester typed again answers `requester_not_eligible`, not `invalid_value`.
- The leaver's request stays open in the profile; the docs say to close or reject it before a delete test.

### What the build taught us about the design
- The lock order was written by the row a command starts from ("a request command locks its request, then reads users").
  `changeRequester` and `reassignRequest` start from a request but target a person, and the handover holds that person's row while it waits for requests, so the rule produced a deadlock.
  The rule was reasonable while every person a request command touched was already tied to the request.
  The signal: a request command that reads a user row chosen by the caller; codebase.md section 7 now gives one order by table, users before requests, whatever row a command starts from.
- Unlinking a child row on delete is not a delete: every path that links by ID must refuse it, so a kept row needs a state of its own (`discarded_at`).
- A test that proves absence must first prove presence in every place it checks: the erasure walk checked 4 of 8 columns before the erasure, so a column marked erased but never cleared would have passed.
- A race test built on a stand-in transaction proved a state no real command can reach, and missed the real risk (erasing a user who was just made active).
- A test profile rule was written without a check behind it, twice: the docs allowed appointing a GC mid-run and deleting an open request.

### Lessons promoted
- Repo (docs/codebase.md section 7): users before requests for every command, with the read, lock, judge-again pattern (done in slice D).
- Global rules, applied 2026-12-17 with the owner's yes: `database.md` gains one lock order by table, and a state for rows kept after a parent's delete; `testing.md` gains presence in every place a test checks, real commands in race tests, and mutation results only from real runs.
- Mechanism for the lock order, broken three times: `test/lock-order.test.ts` is the first task of the operator API (roadmap).

### Carry-overs
- The unexplained single failure during T1 (2026-12-15): keep; trigger, a second unexplained failure, and record the test name before any rerun.
- `acceptRequest` locks the request before the handler's user row and cannot deadlock today: keep; trigger, a user-locking command that waits on requests not in state `open`.
- Deferred hardening listed above (paging erasure decisions, lost approval notices, the breach alert at the handover instant, the sweep's unlocked status read): unchanged, with their triggers.
- Tenant export and deletion: in the operator API (roadmap), unchanged.

### Issues
- From the frontend: none newer than #41; `last_issue_seen` stays 41.
- Handoffs opened on the frontend this phase: #64 (v0.18.0), #65 (the test profile, with a correction comment), and #66 (v0.18.0 to v0.18.15); all open, for the frontend to close.
- Contract v0.18.1 to v0.18.15: each operation went live by losing `x-status: planned`; the behaviour added in patches (the Q14 refusal in `grantRole`, discarded attachments after `deleteRequest`) is announced in watheeq-front#66, opened 2026-12-17 with the owner's yes.
- Closed: none; no issue from the other side was acted on this phase.

### Integration mistake most likely to repeat
- A rule written for the frontend in `docs/test-profile.md` with no step in `check-profile.ts` that proves it.
- Check: every rule and start-state line on the profile page names the `check-profile.ts` step that proves it, and the slice review checks that pairing.
