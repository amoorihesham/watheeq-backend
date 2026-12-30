# Phase 7 - Tenant self-setup (backend)

Inputs: [roadmap.md](../roadmap.md) phase 7 and section 4, [prd.md](../prd.md) J1, FR-R1 to FR-R12, FR-1.1 to FR-1.10, FR-2.2, NFR-3, NFR-4, [design.md](../design.md), [codebase.md](../codebase.md), [decisions/](../decisions/) (ADR 0003, 0005, 0008 most), [test-profile.md](../test-profile.md), [phase-6.md](phase-6.md) retro, contract [openapi.yaml](../../contracts/openapi.yaml) v0.15.0 at `3ed1719`.
Status: approved by the owner 2026-12-10 with Q1 to Q9 resolved; away mode not set.

## Goal

A tenant configures itself without the operator: its email domains, working calendar, SLA defaults, users, and roles.
Every one of those changes lands in the record of changes with who made it and when, and nobody in the tenant can alter that record.

## Exit criteria for this side

- Demo, run by `test/demo/phase-7.test.ts` against a listening server: from a tenant holding only a Tenant-Admin, the Tenant-Admin adds `acme.sa`, invites a person, that person accepts, the Tenant-Admin appoints them GC, and a new requester on `acme.sa` signs up and submits (FR-1.10).
- Demo, same file: the IT-Admin adds a holiday next week, and the deadline of an open request whose SLA crosses it moves by exactly one working day in `GET /requests/{id}`.
- Rule: that holiday delays the request's next escalation alert by one working day, and an alert already sent is neither sent again nor taken back (sweep passes at moved clocks).
- Rule: an IT-Admin and a Tenant-Admin holding no other role get `404` on every request endpoint and see no request in any list or count.
- Rule: no tenant role can change or delete an audit event, through any endpoint or directly in the database (NFR-4).
- Rule: every new operation is `403` for a role without its permission, never reaches another tenant's data (NFR-3), answers contract-valid replies, and has left `x-status: planned`.

## Issues from the other side

Sync result: `last_issue_seen: frontend=41`; no issue on this repo is newer than #41, and every issue up to #41 is closed.
- Nothing the frontend asked for belongs to this phase.
- Our handoffs #54 to #56 (phase 6) have no reply yet, including the worked example of the oversight figures; nothing here depends on it, so it stays a watch item, not a blocker.
- Older handoffs still open on the frontend (#24 to #27, #49 to #53) are theirs to close.

## Carry-overs into this phase

- Phase 6 retro: read #54 to #56 for a reply before planning: done above, no reply.
- Phase 6 retro, standing triggers: sweep pass over 1 second (note f), a second same-instant accept path (note d); neither changes here, but T7 runs the sweep over calendar edits and watches the logged duration.
- Roadmap section 4: phase 7 must prove that alerts already sent stay as they are after a calendar edit; that is T7.
- `.product-sync` already says `phase: 7` and `contract_sha: 3ed1719` (v0.15.0); nothing to update until the slice A contract merges.

## Open questions

Each one shapes the system; the owner writes the resolution under each.

- **Q1. How the first GC is appointed.**
  Scenario: a new tenant holds only its Tenant-Admin, who must appoint a GC (the FR-1.10 demo); the contract gives the GC role only through `POST /gc-appointment`, which the roadmap builds in phase 9 together with the outgoing GC handover.
  (a) Build `appointGc` now for a tenant with no GC; while a GC exists it answers 409 `gc_already_appointed`, and phase 9 replaces that refusal with the handover. Cost: the frontend handles a 409 that phase 9 removes.
  (b) Build the full appointment now, outgoing GC and its month of read-only access included. Cost: pulls most of phase 9's GC handover forward and roughly doubles this slice.
  (c) Let `grantRole` give `gc` when the tenant has none. Cost: two ways to make a GC, and phase 9 must take one away again, a breaking change.
  Pick: (a); I'd switch to (b) if the pilot customer expects to change GC before phase 9 ships.
  Under (a) the appointee must be an `active` user of the tenant, else 409 `user_not_active`.
  Touches T1, T13.
  Resolution: (a), owner 2026-12-10. This phase builds `POST /gc-appointment` only for a tenant with no GC, the appointee must be an active user, and while a GC exists it answers 409 `gc_already_appointed` until phase 9 adds the handover.
- **Q2. What a tenant without an active GC does with a new request.**
  Scenario: the IT-Admin registers `acme.sa` on Sunday, the Tenant-Admin appoints the GC on Tuesday; on Monday an employee signs up and submits an urgent request with a 2-hour notice time, and nobody can triage it.
  (a) Refuse `POST /requests` with 409 `tenant_not_ready` while the tenant has no GC; sign-up still works. Cost: one check in `createRequest` and one new code; the employee is told to try later.
  (b) Accept it; it waits in triage and its notice clock runs, so the GC's first view shows it already late, and the triage alerts go to nobody (the sweep logs the missing GC). Cost: nothing to build, but late figures that were nobody's fault.
  Pick: (a); FR-1.10 says when a tenant is ready, and a request nobody can act on is worse than a clear "not yet". I'd switch to (b) if the operator always appoints the GC at provisioning.
  Touches T1, T14.
  Resolution: (a), owner 2026-12-10. While a tenant has no GC, submitting or logging a request answers 409 `tenant_not_ready`; signing up still works.
- **Q3. What removing a handler role does to that handler's open work.**
  Scenario: the Tenant-Admin removes the handler role from Sara, who has 3 open requests; the contract says her open work moves to the GC.
  (a) Build the move now as one command, `handOverOpenWork`: each open request goes to the GC with its SLA running, the GC is alerted in-app and by email (FR-8.7's rule), audited as a reassignment; phase 9's deactivation calls the same command. Cost: a phase 9 piece moves here; about two tasks.
  (b) Refuse with 409 `has_open_work` until the GC reassigns everything; phase 9 builds the move with deactivation. Cost: a contract change now and again in phase 9, and a Tenant-Admin stuck until the GC acts.
  Pick: (a); the contract already promises it, and building the handover once, early, means phase 9 only calls it.
  The move happens only when the user loses `request.work` altogether: a handler who is also a section manager keeps their work.
  Touches T1, T12.
  Resolution: (a), owner 2026-12-10. Removing the last role that lets a user work requests moves each of their open requests to the GC with the SLA still running, alerts the GC in-app and by email, and phase 9's deactivation reuses the same command.
- **Q4. What a settings event in the record of changes carries.**
  Scenario: a requester disputes a breach in March; the GC must show that Eid was moved from 10 to 11 March on 2 March, by whom, and what the SLA for contract_review was then.
  (a) Each settings event carries the values before and after: dates, hours, numbers, codes, and the domain name, never a person's name (ADR 0005 is about personal data; a company domain is not). Cost: a `data` shape per action written in the contract, and old values copied at write time.
  (b) IDs only, like request events; the current state is read from the settings endpoints. Cost: a deleted holiday's ID points at nothing, so the record cannot answer the dispute.
  Pick: (a); the record exists to settle exactly this dispute (NFR-4's reason). I'd switch to (b) only if a customer's lawyers rule a domain name personal data.
  Touches T1, T3 to T6, T8, T10 to T13.
  Resolution: (a), owner 2026-12-10. Each settings event records the values before and after (dates, hours, numbers, codes, and the domain name), never a person's name or email.
- **Q5. Whether the calendar may change in the past.**
  Scenario: the IT-Admin forgot to add a one-day company holiday last Sunday; a request counted overdue since Monday would be on time if that day were a holiday.
  (a) Allow any date; every clock recomputes, the request stops being overdue, alerts already sent stay sent, and the record shows the change. Cost: past figures (overdue counts, time to accept) can shift after the fact.
  (b) Refuse a change touching a date before today with 422. Cost: a real mistake can never be fixed, and a request stays overdue because of a data entry slip.
  Pick: (a); FR-1.6 applies changes to every running clock, and the record of changes makes a retroactive edit visible. I'd switch to (b) if a pilot customer uses backdated holidays to hide breaches.
  Touches T1, T6, T7.
  Resolution: (a), owner 2026-12-10. The IT-Admin may add, change, or remove calendar days in the past; every clock recomputes, alerts already sent stay sent, and the record of changes shows who changed what and when.
- **Q6. Whether a tenant must prove it owns a domain it registers.**
  Scenario: the IT-Admin of tenant A registers `gmail.com` by mistake, or a domain of tenant B before B is provisioned; everyone on that domain who signs up then lands in tenant A and submits legal requests there, and B gets 409 `domain_taken`.
  (a) No proof; refuse a fixed list of public email providers (gmail.com, outlook.com, hotmail.com, yahoo.com, icloud.com, and similar) with 422 `public_email_domain`; the operator settles a disputed domain. Cost: relies on tenants being known paying customers set up by the operator.
  (b) A DNS TXT record proves ownership before the domain takes effect. Cost: a pending state, an outgoing DNS call with its timeout, a retry check in the sweep, and a frontend flow; reversing it later is easy, adding it later is a contract change.
  Pick: (a) with the list as one file in `organization/core/`; I'd switch to (b) the day tenants can sign themselves up without the operator.
  Touches T1, T4.
  Resolution: (a), owner 2026-12-10. No proof of domain ownership; a fixed list of public email providers is refused with 422 `public_email_domain`, and the operator settles a disputed domain; DNS proof comes back the day tenants can sign themselves up.
- **Q7. Which feature writes `users`, `role_grants`, and `invitations`.**
  Scenario: the Tenant-Admin invites Omar as a handler, so `inviteUser` must create a `users` row, an `invitations` row, and a `role_grants` row; today `auth` writes all three (sign-up, log on behalf, accept-invite), `organization` writes two of them at provisioning, and `provision-tenant.ts` says no feature owns them yet, while codebase.md section 4 says only the owning feature writes its tables.
  (a) `auth` owns the account: the `users` row, its invitation, and the grants made in the same step as the account; `users` owns every later grant change (grant, remove, appoint), and `inviteUser` calls a new auth command `createInvitedAccount`. Cost: `role_grants` has two writers, split by "when the account is made" versus "afterwards", written as one line in codebase.md section 4.
  (b) `users` owns `users` and `role_grants` outright; the account-making queries of sign-up, log on behalf, and accept-invite move into `users` commands that `auth` calls. Cost: about 10 more files in slice C, and the sign-up and accept-invite race paths, already proven, are moved and must be proven again.
  (c) `users` commands write the three tables directly, beside `auth`. Cost: breaks the section 4 rule and its reason; a status rule (who is `invited`, who may be completed) would live in two features.
  Pick: (a); I'd switch to (b) if phase 9's deactivation needs both features to change `users` rows, since then one owner pays off.
  Touches T10a, T10b, T11 to T13, T17a.
  Resolution: (a), owner 2026-12-10. `auth` writes a new account and everything made with it (the user row, its invitation, the roles given in that step), and `users` writes every later role change (grant, remove, appoint); `inviteUser` calls a new auth command `createInvitedAccount`, and codebase.md section 4 gets that line.
- **Q8. What the handover does with a request the GC filed for themselves.**
  Scenario: Sara handles a contract review that the GC filed as its requester; the Tenant-Admin removes Sara's handler role, and Q3 moves every open request of hers to the GC, which would make the GC the handler of their own request, something accept and reassign refuse (`isEligibleHandler`, phase 3 D1).
  (a) Move it to the GC like the others; the one `work_reassigned_to_gc` alert covers it and the GC reassigns it. Cost: until then one request breaks "the requester is never the handler", and approving it would be flagged `selfApproval`.
  (b) Leave it with Sara and still alert the GC. Cost: a user without `request.work` holds an open request; every work command refuses her, so it sits stuck until the GC reassigns it, and the "who may hold work" rule gets an exception.
  Pick: (a); the GC is the one person who can fix it, and the break is visible and short. I'd switch to (b) if the pilot's GC often files requests for themselves.
  Touches T1 (one sentence of `removeRole`), T12a.
  Resolution: (a), owner 2026-12-10. The handover moves every open request to the GC, including one the GC filed, and the GC then reassigns it; this is the one documented exception to the rule that nobody handles their own request.
- **Q9. Whether NFR-4 needs a database user that cannot switch the audit trigger off.**
  Scenario: the exit criterion says no tenant role can change an audit event "directly in the database"; the trigger from migration 0001 refuses `UPDATE`, `DELETE`, and `TRUNCATE` for every user, but the app connects as `watheeq`, the Postgres superuser that owns the table (compose files), which can run `ALTER TABLE audit_events DISABLE TRIGGER` or `DROP TRIGGER` and then edit freely.
  (a) Keep one database user this phase; T15 proves the three statements are refused from the app's connection, and a separate runtime user is recorded as deferred hardening with the trigger "the deployment phase, before any real tenant data exists". Cost: the guarantee holds against the app's code, not against someone holding the app's database password.
  (b) Now: migrations run as an owner user, the app as a runtime user with `SELECT, INSERT` only on `audit_events` and no ownership. Cost: two database URLs in config and compose (dev, test, e2e profile), a grants migration, the test database clone built for both users, and the e2e profile changed; about 10 files and a new slice of risk outside this phase's goal.
  Pick: (a); roadmap section 5 says nothing deploys before the first version, so no attacker can hold the password yet. I'd switch to (b) if a deployment moves before phase 9.
  Touches T15.
  Resolution: (a), owner 2026-12-10. The app keeps one database user in this phase; a separate runtime user that cannot alter or disable the audit trigger goes on the roadmap's pre-deployment list.

## Defaults taken in this plan (override any of them)

- Permissions follow ADR 0008 unchanged: email domains and calendar need `org.manage` (IT-Admin, Tenant-Admin); SLA policies need `team.manage` (GC, Tenant-Admin); IT-Admin and Tenant-Admin roles and the GC appointment need `roles.manage_admin` (Tenant-Admin); `GET /audit-events` needs `audit.read` (GC, Tenant-Admin).
  Why: FR-1.4 says "only the GC" changes SLA policies, but FR-R5 gives the Tenant-Admin every management permission, and ADR 0008 already chose FR-R5; flagging the conflict rather than reopening the ADR.
- Reading a setting needs the same permission as changing it, except `GET /sla-policies`, which `request.triage` also reads (the GC's triage screen shows the durations).
- Granting `handler` and `section_manager` needs `team.manage`; `it_admin` and `tenant_admin` need `roles.manage_admin`; `requester` needs `team.manage` or `org.manage`.
  `section_manager` is grantable now and acts as a handler (it holds `request.work`) until phase 8 gives it a section; approval stays GC-only, since `canApprove` checks `request.approve_any`.
- Removing a role needs the same permission as granting it.
  Why: one table per role for both directions is what the handoff's permission table shows.
- Granting a role the user already holds, or removing one they do not hold, answers 200 with the user unchanged and writes no event.
  Why: a double click is not an error, and the record holds only real changes.
- Granting any role to a `deactivated` or erased user is 409 `invalid_transition`; `invited`, `prepared`, and `pending_verification` users may be granted roles.
  Why: a role given before the person finishes sign-up takes effect when they do, and the session reads roles on every call (`auth/session.ts`).
- FR-R7: when anyone other than the GC grants `handler` or `section_manager` (by `grantRole` or by an invitation with roles), the GC gets the existing notification kind `role_granted_by_other` in-app and the `role_granted_by_other` email; no GC means no alert.
  Why: the contract and migration 0010 already hold this kind, so no new kind is added.
- An invitation to an address on a registered domain needs the permission of the roles it carries (`team.manage` or `org.manage` for no roles, which is a requester invite); an address off every domain needs `org.manage` in addition to the permission of the roles it carries, and marks the user `outsideDomains: true` (FR-2.2).
  The invited account is `invited`, holds the `Invitation` row phase 5 built, and completes through the existing `POST /auth/accept-invite`, which already completes `invited` accounts (`completeInvitedUser`); a new `user_invited` email carries the link.
- An invitation with `roles: []` grants `requester`; an invitation with roles grants exactly those.
  Why: the contract says "empty for a requester", and every role but IT-Admin already includes `request.submit`.
  Correction (2026-12-30, issue #114): `tenant_admin` does not include `request.submit` either, so an invitation with only `it_admin`, `tenant_admin`, or both makes an account that cannot submit; the default itself stands.
- An invitation to an address on another tenant's registered domain is 422 with field code `domain_not_registered` on `email`.
  Why: the same rule log on behalf already applies (`FieldErrorCode` description), so people on tenant B's domain never land in tenant A.
- The invitation email goes out in Arabic, the `users.locale` column default, since `InviteInput` has no language; the person picks their language on accept.
- Sign-up on an `invited` address behaves as on a `prepared` one: the account waits for verification and loses its invitation.
  Why: today it falls through to the "you already have an account" email, which is false for a person who never finished.
- Removing an email domain keeps every existing account (contract); the tenant may end with no domain, which only stops new sign-ups.
- Domains are stored lowercase, without a trailing dot, and must look like a hostname with at least one dot; anything else is 422 `invalid_value`.
- `PUT /calendar` accepts any IANA time zone that `Intl` knows, else 422 `invalid_value` on `timezone`; work days are unique and non-empty, hours end after they start.
  Why: FR-1.2 lets the IT-Admin change each value, and the clock engine already corrects for daylight saving (`localToInstant`).
- Two Ramadan ranges may not overlap (422, field code `overlaps` on `startDate`); holidays may overlap anything, since a holiday always wins over Ramadan hours in the engine.
- `GET /calendar/days?year=` lists every range that touches that Gregorian year, ordered by start date, then ID; without `year` it uses the current year in the tenant's time zone.
- A calendar or SLA change writes no notification; it takes effect on the next read and the next sweep pass, as design.md section 3 already says ("read live").
- `GET /audit-events` lists events whose `targetType` is not `request`, newest first, paged with a `(at, id)` keyset cursor (`encodeTimeCursor`, list tag `audit-events`); request events stay behind `GET /requests/{id}/history`, so a Tenant-Admin reads no request activity.
- New audit codes: `email_domain.added`, `email_domain.removed`, `calendar.updated`, `calendar_day.added`, `calendar_day.updated`, `calendar_day.removed`, `sla_policy.updated`, `user.invited`, `role.granted`, `role.removed`, `gc.appointed`, each with the data Q4 decides.
- `calendar.*` and `sla_policy.updated` events use the tenant's ID as `targetId`; `sla_policy.updated` names the row in `data` (`serviceType`, `priority`).
  Why: the calendar and the policy rows have no ID of their own, and `audit_events.target_id` is required.
- User and role events target the user, and store the user in `data` as `userId`, which `GET /audit-events` shows as `user`, a `PersonRef`, the way `history.ts` resolves `handlerId`.
  Why: the frontend renders "Sara was made handler" without one `GET /users/{id}` per row, and an erased person shows as erased.
- `appointGc` writes `gc.appointed` only, not also `role.granted`; one change, one event.
- `appointGc` refuses in this order: 403 without `roles.manage_admin`, 404 for a user the caller cannot see, 409 `gc_already_appointed`, then 409 `user_not_active`.
  Why: the operation-level permission has no resource to hide, like `getOversight`; then codebase.md section 5's order.
- `removeRole` on a deactivated user is allowed and answers 200 like any removal.
  Why: removing access from a deactivated user is harmless.
- The removal handover (Q3) applies reassign's FR-6.6 rule per request: a moved request at or past 70% of its SLA records the `sla_at_risk` receipt if missing and gives the GC one `sla_at_risk` for it.
  Why: the handover is audited as a reassignment, and one rule for "new owner of nearly late work" is easier to trust than an exception.
- A user with open work losing `request.work` in a tenant with no GC is a defect (thrown, 500), not a refusal: Q2 means such a tenant has no requests.
- `tenant_not_ready` is judged on the GC alone, per Q2's resolution, though FR-1.10 also names a domain.
  Why: a tenant that removes its last domain keeps its existing accounts (contract), and they keep working.
- The `tenant_not_ready` check reads the GC with the pool right after the 403 check and before the lookup slot is taken, not inside the transaction.
  Why: codebase.md section 5 puts the state 409 before the 422s, which `createRequest` judges before its transaction, and in this phase a tenant's GC can only appear, never vanish (`gc` is not a `GrantableRole`, and phase 9's handover swaps GCs in one transaction), so no window exists between check and insert.
- Locks and races, each with its own mutation check (codebase.md section 8):
  - `addEmailDomain` inserts with `ON CONFLICT (domain) DO NOTHING`; no returned row is 409 `domain_taken`; there is no row to lock, so the unique index is the guard.
  - `updateCalendar` and `updateSlaPolicy` lock their row `FOR UPDATE` before reading the "before" values of the event.
  - Every calendar day write locks the tenant's `working_calendars` row `FOR UPDATE` first, so two Ramadan ranges added at once cannot both pass the overlap check.
    Why: an exclusion constraint would need the `btree_gist` extension, a new database dependency.
  - `grantRole` inserts with `ON CONFLICT DO NOTHING` on the grant's primary key; `appointGc` inserts with `ON CONFLICT DO NOTHING` on `role_grants_one_gc_per_tenant`, and no returned row is 409 `gc_already_appointed`.
  - `grantRole`, `removeRole`, and `appointGc` lock the target user row `FOR UPDATE` first; `findAssignableUser` (`requests/queries.ts`) reads the user row `FOR SHARE`; `removeRole` deletes the grant before it lists the user's open requests.
    Why: a reassign to Sara racing the removal of her role would otherwise leave her holding a request she may not work; with this order one waits for the other, and neither waits in a circle.
  - Removing `tenant_admin` locks every `tenant_admin` grant of the tenant `FOR UPDATE`, then counts.
- SLA policy reads and writes live in `organization/`, not a new `legal-team/` folder.
  Why: `organization` owns `sla_policies` (it writes them at provisioning); `legal-team/` starts with sections in phase 8.
- The four settings reads share one read file, `organization/settings.ts`, beside the existing `working-calendar.ts`.
  Why: they are plain row-to-reply reads with one permission each, and one file keeps slice B under 40 files.
- Each endpoint task removes its own `x-status: planned`, adds its route test, and adds its case to `test/tenant-isolation.test.ts` in the same commit.
  Why: `test/contract-coverage.test.ts` and the NFR-3 sweep fail the build the moment a route lands without them; each built operation bumps the contract's patch version.
- The demo server gains a `seed: false` option, and the bare-tenant demo builds its own tenant without a domain, because `seed:demo` already holds `acme.sa` in the demo's database; the demo adds `acme-demo.sa`, not `acme.sa`.
  Why: the exit criterion's point is a tenant that adds its first domain, not the domain's name.
- `provisionTenant` takes an optional domain, so a test can build a tenant with only a Tenant-Admin; without a domain it is not idempotent, and only test builders call it that way.
- The demo roster (`src/scripts/demo-tenant.ts`) gains an IT-Admin, `it@<domain>`, so the test profile seeds `it@acme.sa` and `makeTenant()` returns an `itAdmin`; it ships with a `handoff` under ADR 0012's promise check.
- The profile's Acme is shared by the frontend's whole e2e run, and phase 7 lets a test change its calendar and SLA table; the handoff says a test that edits them must restore them, since the deadline table on test-profile.md is a promise.
- `GET /audit-events` has no index of its own this phase (it filters by tenant and orders by time); add `(tenant_id, at, id)` when the list is slow for a real tenant.
- `PUT /sla-policies/...` accepts at most 260 working days and 240 notice working hours (2026-12-11, for the owner to overrule); `GET /calendar/days` accepts `year` from 1970 to 2200.
  Why: the stored numbers are multiplied (hours by 60, days by 540) into `integer` columns, so a huge value would make every submit or accept of that type a 500, and a moderate one (100,000 days) would slow every clock read, which walks the calendar day by day; 260 is one working year and 240 is one month of working hours.
  Migration 0023 repeats both maxima as `CHECK`s on `sla_policies`.
- No new dependency, no migration beyond enum values, and no ADR: every rule here fits the existing tables, and Q1 to Q9 are reversible within the contract's versioning.

## Plan corrections after checking the code (2026-12-10)

- The notification kinds this plan needs already exist: `role_granted_by_other` (FR-R7) and `work_reassigned_to_gc` (Q3) are in migration 0010 and the contract, so no `role_granted` kind is added; migration 0022 adds email templates only.
- `appointGc` has no 409 response in the contract today, and its summary describes phase 9's handover; T1 rewrites both.
- `/me` already returns `permissions`, and the session re-reads roles on every call, so a granted or removed role takes effect on the next request with no session work.
- The audit trigger already refuses `UPDATE`, `DELETE`, and `TRUNCATE`, and `test/tenancy-schema.test.ts` already proves it; the gap is the superuser connection (Q9).
- `accept-invite` already completes `invited` accounts, but sign-up on an `invited` address sends a wrong "account exists" email (fixed in T10a).
- `createRequest` serves both submitting and logging on behalf, so one check covers both; `findTenantGcId` already exists in `requests/queries.ts`.
- Every built operation needs a route test and an isolation case at once, so T16 no longer adds the isolation cases; each endpoint task does.
- No feature owns `users`, `role_grants`, or `invitations` yet (Q7), and `organization/` has no `routes.ts` yet (T4 adds it).
- The demo server seeds `acme.sa`, so the bare-tenant demo cannot add `acme.sa` in the same database (default above).

## Mini design

Data (migration 0022, T2):
- `email_template` gains `user_invited`, `role_granted_by_other`, and `work_reassigned_to_gc`; they are account emails (no request), so `outbox_emails_request_matches_template` needs no change.
- `notification_kind` is unchanged: `role_granted_by_other` and `work_reassigned_to_gc` exist since migration 0010, and `notifications_request_needed` already lets them stand without a request.
- No new table: `email_domains`, `working_calendars`, `calendar_days`, `sla_policies`, `role_grants`, `invitations`, and `audit_events` already hold everything.
- `AuditEvent` in `audit/commands/record-audit-event.ts` widens `targetType` to `request | user | email_domain | calendar | calendar_day | sla_policy`.

Contract (v0.16.0, T1):
- `appointGc`: first appointment only, a 409 response with `gc_already_appointed` and `user_not_active`, and a summary without the phase 9 handover (Q1).
- `createRequest`: 409 `tenant_not_ready` (Q2 (a)), in the refusal order of the default above.
- `removeRole`: the handover rule (Q3), the GC-as-requester case (Q8), and the `work_reassigned_to_gc` alert.
- `AuditEvent`: every new code, its `targetType`, and its `data` keys (Q4 and the defaults above), with `user` as a person key.
- `addCalendarDay` and `updateCalendarDay`: past dates allowed (Q5), the Ramadan overlap rule; `listCalendarDays`: the year rule.
- `addEmailDomain`: 422 `public_email_domain` (Q6), the domain shape.
- `inviteUser`, `grantRole`, `removeRole`: the permission per role, the no-op answers, the 409 on a deactivated user, `roles: []` meaning requester, and 422 `domain_not_registered` for another tenant's domain.
- `Notification.kind`: a description line for `role_granted_by_other` (who gets it, in-app and email) and `work_reassigned_to_gc` (the GC, in-app and email, `requestId` null).
- `ProblemCode` gains `gc_already_appointed`, `user_not_active`, and `tenant_not_ready`, and its "reserved" list drops `domain_taken`, `email_taken`, and `is_last_tenant_admin`, which go live.
- `FieldErrorCode` gains `public_email_domain` and `overlaps`, each described.
- The email link list gains `user_invited` (`/accept-invite?token=`), `role_granted_by_other` (`/team`), and `work_reassigned_to_gc` (`/requests`).
- One table in the `organization` and `users` tag descriptions: each operation and the roles allowed to call it.

## Tasks

Every endpoint task also: registers the operation in its feature's `routes.ts` with `registerOperation`, adds a route test that validates the reply against the contract, adds its case to `CASES` in `test/tenant-isolation.test.ts`, and removes the operation's `x-status: planned`.
Every refusal test asserts that no row and no audit event was written.

- [x] T1 Contract v0.16.0 and handoff - done when: every item of the mini design's contract list is in `openapi.yaml` with `info.version` 0.16.0, the owner reviews T1 alone, and only then a `handoff` issue opens on the frontend with the operation-by-role table, the new codes, one `data` example per audit code, and the test profile changes of T17a; `contract_sha` moves in a sync commit after slice A merges / test: `pnpm --package=@redocly/cli dlx redocly lint contracts/openapi.yaml` reports no errors; `pnpm vitest run src/platform/contract src/core/refusal.test.ts test/contract-coverage.test.ts` and `pnpm typecheck` pass / read first: ~/.claude/rules/contracts.md, the conventions at the top of `openapi.yaml`, `ProblemCode`, `FieldErrorCode`, `Notification`, `AuditEvent` / files: `contracts/openapi.yaml`, `docs/phases/phase-7.md` / needs: Q1 to Q6, Q8
- [x] T2 Schema, email templates, audit target types - done when: `migrations/0022_tenant_setup.sql` adds the three `email_template` values of the mini design, `pnpm db:migrate` and `pnpm db:types` are rerun, and `AuditEvent.targetType` in `record-audit-event.ts` is widened / test: `test/tenant-setup-schema.test.ts`: an outbox row per new template with `request_id` null is stored, the same row with a `request_id` is refused by `outbox_emails_request_matches_template`, and a `role_granted_by_other` notification with no request is stored; `pnpm check` passes with the regenerated schema / read first: migrations 0020 and 0021, `test/escalations-schema.test.ts` / files: `migrations/0022_tenant_setup.sql`, `src/platform/db/schema.ts` (generated), `src/audit/commands/record-audit-event.ts`, `test/tenant-setup-schema.test.ts` / needs: T1
- [x] T3 Settings event data in core - done when: `organization/core/settings-events.ts` exports one pure builder per settings code (`email_domain.added`, `email_domain.removed`, `calendar.updated`, `calendar_day.added`, `calendar_day.updated`, `calendar_day.removed`, `sla_policy.updated`) that returns `{ action, targetType, targetId, data }` from the before and after values, with exactly the keys T1 put in the contract (Q4) / test: `settings-events.test.ts`: a hand-written table, one row per code, with the expected `data` written out; a test that runs every builder and fails if any value is other than a date, an `HH:MM` time, a number, a boolean, a known code, or a domain, after asserting it saw every builder / read first: `AuditEvent` in `openapi.yaml` after T1, ADR 0005 / files: `src/organization/core/settings-events.ts`, its test / needs: T2, Q4
- [x] T4 Email domains - done when: `listEmailDomains` (in the read file `organization/settings.ts`), `addEmailDomain`, and `removeEmailDomain` are live; `organization/core/email-domain-rules.ts` normalises and shape-checks the domain (422 `invalid_value`) and holds the public provider list (422 `public_email_domain`); add uses the `ON CONFLICT` default (409 `domain_taken` for this or another tenant); remove deletes by tenant and ID (another tenant's ID is 404); each writes its T3 event in its transaction; `organization/core/policies.ts` holds `canManageOrg`; `organization/routes.ts` is new and registered in `app.ts` / test: `add-email-domain.test.ts`: an address on a just-added domain signs up; `gmail.com` is 422 `public_email_domain`; `acme` and `acme.sa.` are 422 `invalid_value` and `ACME.sa` is stored as `acme.sa`; a domain of this or another tenant is 409; two tenants racing for one domain end with one row and one 409 (`test/support/lock-waiters.ts`; mutation: a plain insert in `organization/queries.ts` makes the loser 500); `remove-email-domain.test.ts`: sign-up on a just-removed domain is 422 `domain_not_registered` and an existing account on it still logs in; `policies.test.ts`: a hand-written table of roles; 403 for a GC and a handler on all three / read first: `auth/commands/signup.ts`, `organization/queries.ts`, `users/routes.ts`, `users/core/policies.ts`, `CASES` in `test/tenant-isolation.test.ts` / files: `src/organization/{settings.ts, settings.test.ts, routes.ts, routes.test.ts, queries.ts}`, `src/organization/core/{email-domain-rules.ts, policies.ts}` and their tests, `src/organization/commands/{add-email-domain.ts, remove-email-domain.ts}` and their tests, `src/app.ts`, `test/tenant-isolation.test.ts`, `contracts/openapi.yaml` / needs: T3, Q6
- [x] T5 Working week and hours - done when: `getCalendar` (in `organization/settings.ts`) and `updateCalendar` are live; `organization/core/calendar-rules.ts` checks the time zone, the work days, and the hours per the defaults; the command locks the calendar row `FOR UPDATE`, updates it, and writes `calendar.updated` with before and after / test: `update-calendar.test.ts`: each 422 (unknown zone, empty or repeated work days, hours ending before they start); a 403 for a GC; an open request accepted on a Sunday whose deadline, read through `getRequestDetail`, moves when Thursday stops being a work day (expected instant written by hand); two updates at once write two events, the second's before equal to the first's after (mutation: drop the `FOR UPDATE` in update-calendar's own query); `calendar-rules.test.ts` as a hand-written table / read first: `organization/working-calendar.ts`, `core/calendar/working-calendar.ts` (`toWeekdays`), `core/clock-engine/clock.ts` / files: `src/organization/commands/update-calendar.ts` and its test, `src/organization/core/calendar-rules.ts` and its test, `settings.ts`, `queries.ts`, `routes.ts`, `routes.test.ts`, `test/tenant-isolation.test.ts`, `contracts/openapi.yaml` / needs: T3
- [x] T6 Holidays and Ramadan ranges - done when: `listCalendarDays` (in `organization/settings.ts`), `addCalendarDay`, `updateCalendarDay`, and `removeCalendarDay` are live with the year rule, `calendar-rules.ts` checks hours (required for ramadan, null for holiday, 422 `invalid_value` on `hours`), `endDate` not before `startDate`, and the Ramadan overlap (422 `overlaps` on `startDate`, the day itself excluded on update); past dates are allowed (Q5); every write locks the calendar row first; each writes its event with before and after / test: each 422 leaves nothing; a range from 2026-12-30 to 2027-01-02 is listed under 2026 and under 2027; a backdated holiday is stored; another tenant's day ID is 404 on update and remove; two overlapping Ramadan ranges added at once end with one row and one 422 (mutation: drop the calendar-row lock in `add-calendar-day.ts`) / read first: `organization/core/default-calendar.ts`, `insertCalendar` in `organization/queries.ts` / files: `src/organization/commands/{add-calendar-day.ts, update-calendar-day.ts, remove-calendar-day.ts}` and their tests, `calendar-rules.ts` and its test, `settings.ts`, `queries.ts`, `routes.ts`, `routes.test.ts`, `test/tenant-isolation.test.ts`, `contracts/openapi.yaml` / needs: T3, Q5
- [x] T7 Calendar edits against running clocks and alerts - done when: `test/calendar-edits.test.ts` proves the roadmap's calendar rules through the real commands (`addCalendarDay`, `removeCalendarDay`) and `fireEscalations` passes at pinned instants, with every instant worked out by hand in a header comment like phase 6's demo / test: a holiday added next week moves an open request's deadline by one working day and a triage request's notice deadline likewise; the same holiday delays the next escalation by one working day (a pass one minute after the old threshold fires nothing, one minute after the new one fires once); an `sla_at_risk` fired before the edit is neither fired again nor removed (its `escalations` row and notification are unchanged); removing a holiday makes a now-passed level fire exactly once on the next pass; a backdated holiday turns an overdue request back to on track (Q5); the pass's logged duration stays under the phase 6 one-second warning / read first: `requests/commands/fire-escalations.ts`, `requests/core/escalation-rule.ts`, `sweep/sweep.ts`, the header of `test/demo/phase-6.test.ts` / files: `test/calendar-edits.test.ts` / needs: T5, T6
- [x] T8 SLA policies - done when: `listSlaPolicies` (in `organization/settings.ts`, `team.manage` or `request.triage`) and `updateSlaPolicy` (`team.manage`) are live; the update locks the row `FOR UPDATE` and writes `sla_policy.updated` with before and after / test: `update-sla-policy.test.ts`: shortening contract_review normal from 5 to 3 days leaves an accepted request's deadline unchanged and gives the next accepted one 3 days; a notice change applies to the next submission only (FR-1.5); 403 for an IT-Admin and a handler; the GC and the Tenant-Admin may both update / read first: `organization/sla-duration.ts`, `organization/notice-duration.ts`, `requests/commands/accept-request.ts` / files: `src/organization/commands/update-sla-policy.ts` and its test, `settings.ts`, `settings.test.ts`, `queries.ts`, `core/policies.ts` and its test, `routes.ts`, `routes.test.ts`, `test/tenant-isolation.test.ts`, `contracts/openapi.yaml` / needs: T3
- [x] T9 One user - done when: `getUser` is live through `users/get-user.ts`; the `User` reply shape moves out of `list-users.ts` into `users/user-view.ts`, which `listUsers`, `getUser`, and the replies of T10b to T13 use; an unknown ID, another tenant's ID, and a caller failing `canListUsers` all get 404 (the contract lists no 403) / test: `get-user.test.ts`: the GC, an IT-Admin, and a Tenant-Admin read a user; a handler gets 404; an erased user has null name and email and `erased: true`; `list-users.test.ts` passes unchanged / read first: `users/list-users.ts`, `users/queries.ts` (`findLiveGrants`) / files: `src/users/{user-view.ts, get-user.ts, get-user.test.ts, list-users.ts, queries.ts, routes.ts, routes.test.ts}`, `test/tenant-isolation.test.ts`, `contracts/openapi.yaml` / needs: T2
- [x] T10a Invited accounts in auth - done when (Q7 (a)): `auth/commands/create-invited-account.ts` makes an `invited` user with `outside_domains`, the given grants with `granted_by`, and returns null when the email has an account (unique index, like `insertPreparedRequester`); the invitation reuses `issueInvitation`; sign-up on an `invited` address behaves as on a `prepared` one (default); codebase.md section 4 names the owners per Q7 and `provision-tenant.ts`'s comment says the same / test: `create-invited-account.test.ts`: the row, grants, and null on a taken email; `signup-prepared.test.ts` gains the invited case: one verification email, the invitation gone, the old invite link 400 `token_invalid`; `accept-invite.test.ts` gains an invited account completing with its roles intact / read first: `auth/commands/prepare-requester.ts`, `auth/commands/accept-invite.ts`, `auth/commands/signup.ts`, `auth/queries.ts` from `insertPreparedRequester` to `turnPreparedIntoPending` / files: `src/auth/commands/create-invited-account.ts` and its test, `src/auth/queries.ts`, `src/auth/commands/signup.ts`, `signup-prepared.test.ts`, `accept-invite.test.ts`, `docs/codebase.md`, `src/organization/commands/provision-tenant.ts` / needs: T2, Q7
- [x] T10b Invite a user - done when: `inviteUser` is live in `users/commands/invite-user.ts` per the defaults: the permission per carried role and the on-domain and off-domain rule (in `users/core/policies.ts`), 422 `domain_not_registered` for another tenant's domain, 409 `email_taken`, the account through `createInvitedAccount`, the `user_invited` email (both languages in `notifications/core/email-templates.ts`, link only), `user.invited` (it carries the roles; no `role.granted`, one change one event), and FR-R7 when the roles include handler or section manager; the reply is `user-view.ts`'s `User` / test: `invite-user.test.ts`: an IT-Admin invites a contractor off-domain who accepts and submits (FR-2.2); a GC inviting off-domain is 403; an IT-Admin inviting a handler is 403; a Tenant-Admin inviting a handler gives the GC one `role_granted_by_other` in-app and one email; the GC inviting a handler alerts nobody; `email-templates.test.ts`: the three new templates hold the link and no name or email (NFR-2); `policies.test.ts`: a hand-written table of role by permission by domain case / read first: `requests/commands/create-request.ts` (how it calls `prepareRequester` and queues `request_logged`), `notifications/commands/queue-email.ts`, `notify-user.ts` / files: `src/users/commands/invite-user.ts` and its test, `src/users/core/policies.ts` and its test, `src/users/queries.ts`, `routes.ts`, `routes.test.ts`, `src/notifications/core/email-templates.ts` and its test, `test/tenant-isolation.test.ts`, `contracts/openapi.yaml` / needs: T9, T10a
- [x] T11 Grant a role - done when: `grantRole` is live in `users/commands/grant-role.ts` per the defaults: the user row locked `FOR UPDATE`, 404 for another tenant's user, 409 `invalid_transition` on a deactivated or erased user, 403 per role, the `ON CONFLICT` no-op answering 200 with no event, `role.granted`, and the FR-R7 alert / test: FR-R3 (a user holding GC, Tenant-Admin, and handler acts as all three); a Tenant-Admin granting themselves handler alerts the GC; the GC granting a handler alerts nobody; a granted handler shows in `GET /users?assignable=true`; granting a held role twice writes one event; a GC granting `it_admin` is 403 / read first: `users/list-users.ts` (assignable rule), `core/permissions.ts` / files: `src/users/commands/grant-role.ts` and its test, `users/queries.ts`, `users/core/policies.ts` and its test, `routes.ts`, `routes.test.ts`, `test/tenant-isolation.test.ts`, `contracts/openapi.yaml` / needs: T10b
- [x] T12a Hand open work over to the GC - done when: `requests/commands/hand-over-open-work.ts` exports `handOverOpenWork`, which takes the caller's transaction (like `recordAuditEvent`), lists the user's open requests `FOR UPDATE`, sets each handler to the GC without touching `accepted_at`, `sla_minutes`, or pauses, writes `request.reassigned` per request with the removing admin as actor, applies the FR-6.6 default per request, and alerts the GC once with `work_reassigned_to_gc` in-app and by email; requests the GC filed are moved too, per Q8; `findAssignableUser` reads the user row `FOR SHARE` / test: `hand-over-open-work.test.ts`: three open requests move and their `clock.deadlineAt` is unchanged; one alert and one email whatever the count; no alert when nothing moves; a request past 70% gives the GC one `sla_at_risk` and the next sweep pass does not refire it; a request the GC filed moves to the GC (Q8); `reassign-request.test.ts` gains a race of a reassign to Sara against the removal of her role that leaves no open request with a handler lacking `request.work` (mutation: drop the `FOR SHARE` in `findAssignableUser`) / read first: `requests/commands/reassign-request.ts` (the whole comment), `requests/core/escalation-rule.ts` (`hasReached`), `requests/queries.ts` (`updateRequestHandler`, `insertEscalation`, `findTenantGcId`) / files: `src/requests/commands/hand-over-open-work.ts` and its test, `src/requests/queries.ts`, `reassign-request.test.ts` / needs: T11, Q3, Q8
- [x] T12b Remove a role - done when: `removeRole` is live in `users/commands/remove-role.ts`: the user row locked `FOR UPDATE`, 403 per role, the no-op answering 200, 409 `is_last_tenant_admin` under the tenant-admin lock default, the grant deleted, then `handOverOpenWork` only when the user no longer holds `request.work`, and `role.removed`, all in one transaction / test: removing Sara's handler role moves her work (through T12a); a handler who is also a section manager keeps their work; removing the last Tenant-Admin is 409; two removals of the last two Tenant-Admins at once leave one (mutation: drop the `FOR UPDATE` on the tenant-admin grants in remove-role's own query); a Tenant-Admin may remove their own role while another remains / read first: `test/support/lock-waiters.ts`, T12a / files: `src/users/commands/remove-role.ts` and its test, `users/queries.ts`, `users/core/policies.ts`, `routes.ts`, `routes.test.ts`, `test/tenant-isolation.test.ts`, `contracts/openapi.yaml` / needs: T12a
- [x] T13 Appoint the first GC - done when: `appointGc` is live in `users/commands/appoint-gc.ts` per Q1: `roles.manage_admin`, the appointee row locked `FOR UPDATE`, 404 for another tenant's user, 409 `user_not_active` for any status but `active`, the grant inserted under the one-GC `ON CONFLICT` default (409 `gc_already_appointed`), and `gc.appointed` in the same transaction; the reply is the new GC's `User` / test: a tenant with no GC gets one, and `/me` of the appointee lists `request.triage`; a second appointment is 409; two appointments at once end with one GC, one 200, and one 409 (mutation: a plain insert in appoint-gc's query makes the loser 500); an `invited` appointee is 409 `user_not_active`; a GC or IT-Admin calling it is 403 / read first: migration 0001 (`role_grants_one_gc_per_tenant`), codebase.md section 5 on unique indexes and locks / files: `src/users/commands/appoint-gc.ts` and its test, `users/queries.ts`, `routes.ts`, `routes.test.ts`, `test/tenant-isolation.test.ts`, `contracts/openapi.yaml` / needs: T11, Q1
- [x] T14 A tenant not ready refuses requests - done when (Q2 (a)): `createRequest` answers 409 `tenant_not_ready` while `findTenantGcId` finds no GC, for submitting and for logging on behalf, placed per the default (after 403, before the lookup slot and every 422) / test: `create-request.test.ts`: a requester in a GC-less tenant gets 409 and nothing is written, then succeeds after `appointGc`; a body with handler-level 422 errors (`domain_not_registered`, `requester_not_eligible`) still gets 409 first, since schema 422s run before the handler; `create-request-on-behalf.test.ts`: a handler logging in a GC-less tenant gets 409 and no lookup slot is taken / read first: `requests/commands/create-request.ts` top to the transaction, codebase.md section 5 refusal order / files: `src/requests/commands/create-request.ts`, `create-request.test.ts`, `create-request-on-behalf.test.ts`, `test/support/tenant.ts` (a GC-less builder if T17a has not added one) / needs: T13, Q2
- [x] T15 Audit read and NFR-4 proof - done when: `listAuditEvents` is live through `audit/list-audit-events.ts` and the new `audit/routes.ts` (registered in `app.ts`): `audit.read`, events whose `target_type` is not `request`, newest first, `(at, id)` keyset paging, `actor` and the `userId` key resolved to `PersonRef`s through `audit/queries.ts` / test: `list-audit-events.test.ts`: every code of T4 to T13 appears once with its actor and its `data` keys as the contract lists them; no request event appears; a page boundary between two events at the same instant returns each once; an erased actor shows as erased; a handler and an IT-Admin get 403; `test/tenancy-schema.test.ts`'s append-only block gains the per-tenant case "no operation of T4 to T13 changes an earlier event" (rows compared before and after); per Q9 (a), the deferred runtime database user is written in the notes with its trigger / read first: `requests/history.ts` (`PERSON_KEYS`), `platform/http/cursor.ts`, `test/tenancy-schema.test.ts` lines 169 to 215 / files: `src/audit/{list-audit-events.ts, list-audit-events.test.ts, queries.ts, routes.ts, routes.test.ts}`, `src/app.ts`, `test/tenancy-schema.test.ts`, `test/tenant-isolation.test.ts`, `contracts/openapi.yaml` / needs: T13, Q9
- [x] T16 Admins see no request - done when: `test/admins-see-no-request.test.ts` walks every built request operation as an IT-Admin and as a Tenant-Admin with no other role, on a tenant holding a request of each state / test: each request endpoint answers 404, `GET /requests` and every queue are empty or 403 as the contract says, `/oversight` is 403, `lookupRequester` is 403; the test reads its operation list from the contract and fails if a request operation is missing from it; mutation: adding `'request.read_all'` to `tenant_admin` in `src/core/permissions.ts` turns every Tenant-Admin case red on its assertion / read first: `requests/visibility.ts`, `test/tenant-isolation.test.ts` / files: `test/admins-see-no-request.test.ts` / needs: T15
- [x] T17a Bare tenant and test profile - done when: `provisionTenant` takes an optional domain; the demo roster gains `itAdmin` (`it@<domain>`), so `seed:demo` seeds `it@acme.sa` and `makeTenant()` returns it; `makeBareTenant()` in `test/support/tenant.ts` builds a tenant holding only a Tenant-Admin; `test/profile/check-profile.ts` logs in as `it@acme.sa` and checks its `org.manage`, and checks `GET /calendar` and `GET /sla-policies` against the page's values; `docs/test-profile.md` gains the account, the `user_invited`, `role_granted_by_other`, and `work_reassigned_to_gc` email links, the note that the calendar and policy endpoints are live, the restore rule for shared settings, and a Changes line; a `handoff` issue opens on the frontend / test: `provision-tenant.test.ts`: no domain builds a tenant with no `email_domains` row, and a second call builds a second tenant; the `e2e-profile` CI job passes / read first: ADR 0012, `docs/test-profile.md`, `src/scripts/demo-tenant.ts`, `test/support/tenant.ts` / files: `src/organization/commands/provision-tenant.ts` and its test, `src/scripts/demo-tenant.ts`, `test/support/tenant.ts`, `test/profile/check-profile.ts`, `docs/test-profile.md`, any test asserting the roster's size / needs: T13, Q7
- [x] T17b Phase 7 demo - done when: `test/support/demo-server.ts` takes `seed: false`; `test/demo/phase-7.test.ts` runs the two exit demos over HTTP against a listening server (the bare tenant adds `acme-demo.sa`, invites, the invitee accepts, the Tenant-Admin appoints them GC, a new requester signs up and submits; the IT-Admin's holiday moves an open request's deadline by exactly one working day) as part of `pnpm check`; no phase 7 operation keeps `x-status: planned` and the contract's patch version is bumped / test: the demo passes, and you run it once yourself outside VS Code (`systemd-run --user`) / read first: `test/demo/phase-6.test.ts`, `test/support/demo-server.ts`, `test/support/mailpit.ts` / files: `test/support/demo-server.ts`, `test/demo/phase-7.test.ts`, `contracts/openapi.yaml` / needs: T7, T8, T14, T16, T17a

## Slices

Each slice is one branch and one PR into `dev`, reviewed as a whole.

| Slice | Branch | Tasks | Ends in | Changed files (estimate) |
|---|---|---|---|---|
| A. Contract | `feat/phase-7a-contract` | T1 | Contract v0.16.0 and its handoff, with this plan | 2 |
| B. Organization settings | `feat/phase-7b-settings` | T2 to T8 | The IT-Admin manages domains and the calendar, the GC the SLA table, and running clocks follow | 35 |
| C. People and roles | `feat/phase-7c-people` | T9 to T13 | Invitations, roles, the handover, and the first GC | 33 |
| D. Readiness, record, demo | `feat/phase-7d-readiness` | T14 to T17b | Tenants not ready refuse requests, the record of changes, the admin rules, the profile, and the demo | 24 |

- Slice A carries this plan, so the plan and the contract merge together.
- Slice B branches after A merges; C after B; D after C, because the demo needs every endpoint and the audit read covers B's and C's events.
- The plan's first estimate put T9 to T17 in one slice C of about 35 files; counted against the real code it is about 57 (the `User` shape extraction, the auth side of invitations per Q7, the handover in `requests`, the `createRequest` change, the new `audit/routes.ts`, and the profile), so it is cut into C (T9 to T13) and D (T14 to T17b).
- Counts exclude `src/platform/db/schema.ts` and the lockfile; B stays under 40 only with the shared read file `organization/settings.ts` (default above).

## Endpoints this phase delivers, in order

The frontend can mock them all from T1; the order is for its switch to the real API.
1. `/email-domains` (T4), `/calendar` (T5), `/calendar/days` (T6), the IT-Admin's screens.
2. `/sla-policies` (T8), the GC's settings screen.
3. `GET /users/{id}` (T9), `POST /users/invitations` (T10b), `POST /users/{id}/roles` (T11), `DELETE /users/{id}/roles/{role}` (T12b), the team screen.
4. `POST /gc-appointment` (T13), first appointment only.
5. `GET /audit-events` (T15), the record of changes.

## Why the tasks are sliced where they are

- T3 is apart from T4 to T8 because the event shape is the one rule all settings share; testing it alone keeps a personal-data leak in the record from hiding inside an endpoint test.
- T7 is a task of its own though it writes no endpoint: it is the roadmap's main reason this phase comes after phase 6, and the only place where calendar, clock, and sweep meet.
- T10 splits into T10a and T10b because the account itself belongs to `auth` (Q7) and the permission rules to `users`; each is one sitting with its own tests.
- T12 splits into T12a and T12b because the handover is a `requests` command (it changes requests) that phase 9's deactivation calls too, and its lock order with reassign is its own proof.
- T14 comes after T13 so the "not ready" check and the way out of it are tested together.
- T17 splits into T17a and T17b because the profile change is a promise to the frontend with its own handoff, while the demo is our own proof.

## Concepts hidden in the tasks

- T7: read live versus copied; the calendar is read live by every clock (FR-1.6), the SLA duration is copied onto the request (FR-1.5), and T7 and T8 each prove one side of that line.
- T12a: lock order; two transactions that each wait for a row the other holds deadlock, so the removal deletes the grant before it touches any request, and the reassign reads the user before it writes.
- T12b: invariants across rows; "at least one Tenant-Admin" spans many rows, so no single-row check can enforce it, and only a lock over the tenant's admin grants makes two simultaneous removals safe.
- T15: keyset paging on a non-unique time; two events at the same instant need the ID as a tie-breaker, or a page boundary drops or repeats one.

## Where the two sides will most likely disagree

Who may do what: the frontend builds each admin screen from `GET /me` permissions, and the Tenant-Admin editing SLA policies (ADR 0008) contradicts FR-1.4's "only the GC", so a screen built from the PRD hides an action the API allows.
Check early: T1's handoff carries one table of operation by role, and asks the frontend to build screen visibility from `permissions`, never from role names (FR-R2).
Second place: the audit event `data` shapes (Q4), since the frontend renders a sentence per code; the handoff gives one example per code, including `user` as a `PersonRef`.
Third place: the shared Acme tenant in the e2e profile, now editable; the T17a handoff says which settings a test must restore.

## Risks

- Phase growth: 20 tasks in four slices against the roadmap's M; the growth is T12's handover (Q3 (a)), T13 (Q1), T14 (Q2), and the slice D cut; if anything goes, T14 goes first, with Q2 (b).
- Slice B sits near the 40-file limit (35 estimated); if it passes 40, T8 moves to the start of slice C.
- Q7 and Q8 are open and block T10a and T12a; slice B does not depend on them, so they can be answered while B is built.
- The default calendar holds Ramadan and the Eids for this Hijri year and the next only; after that, deadlines silently ignore the holidays until the IT-Admin adds them; this phase gives the IT-Admin the tool, and the retro decides whether the sweep should warn when the calendar runs out.
- A missing last Tenant-Admin, a second GC, or work left with a user who lost `request.work`: guarded by the locks of T12a, T12b, and T13, each with a mutation check on that command's own lock, per codebase.md section 8.
- A deadlock between the role removal and a reassign or accept: prevented by the lock order of T12a; a `40P01` in any test log is a defect, never retried.
- Settings events leaking personal data: T3's test fails on a value that is not a date, time, number, code, or domain.
- Calendar edits making the sweep slower: none expected, since nothing is stored; the phase 6 trigger (a pass over 1 second logs `warn`) is the watch, and T7 checks it.
- NFR-4 against someone with the database password: deferred per Q9 (a) to the deployment phase.

## Build notes

- Lock a referenced user row with FOR NO KEY UPDATE, because FOR UPDATE blocks every foreign key insert that points at it (the slice C review lesson); promote it at the retro.

## Retro (2026-12-11)

Written from the merged code on `dev` at `5d49b41`; the proving files were run on that commit outside VS Code: `test/demo/phase-7.test.ts`, `test/admins-see-no-request.test.ts`, and `test/calendar-edits.test.ts`, 3 files, 32 of 32 passed.

### Exit criteria

- Demo, a tenant holding only a Tenant-Admin adds a domain, invites a person who accepts, appoints them GC, and a new requester submits (FR-1.10): met, `test/demo/phase-7.test.ts` (first case), including 409 `tenant_not_ready` before the appointment.
- Demo, the IT-Admin adds a holiday next week and an open request's deadline moves by exactly one working day: met, same file (third case, a legal_opinion from Thursday 19 to Sunday 22 November), and `test/calendar-edits.test.ts` (first case, through the commands).
- Rule, the holiday delays the next escalation by one working day and an alert already sent is neither sent again nor taken back: met, the demo's second case over HTTP and `test/calendar-edits.test.ts` (second to fourth cases).
- Rule, an IT-Admin and a Tenant-Admin with no other role get 404 on every request and see none in any list or count: met, `test/admins-see-no-request.test.ts`, driven from the contract's operation list, mutation-checked by giving `tenant_admin` `request.read_all` (17 cases red).
- Rule, no tenant role can change or delete an audit event (NFR-4): met, `test/tenancy-schema.test.ts` (update, delete, truncate refused; no T4 to T13 operation changes an earlier event); a runtime database user without owner rights is deferred to before the first deployment (Q9).
- Rule, every new operation is 403 without its permission, never reaches another tenant (NFR-3), replies within the contract, and has left `x-status: planned`: met, each operation's route tests, `test/tenant-isolation.test.ts`, and `test/contract-coverage.test.ts`; the demo's last case names all 17 phase 7 operations.

### Changes versus plan

- Slices: four instead of three (planner, before gate 1), because the old slice C was about 57 files; A contract (#50), B settings (#51), C people and roles (#52), D readiness and demo (#53).
- Tasks: T10, T12, and T17 were split in two by the planner; 20 tasks in all, all built.
- Contract: 0.16.0 for the phase, then one patch per group of operations going live, plus limits found in review, ending at 0.16.13.
- Added after T10b: an invite with no roles needs what a requester invite needs, so the IT-Admin can invite an outside contractor (FR-2.2); the plan default had said `team.manage`.
- Added in review of slice B: SLA values capped at 260 working days and 240 notice hours, in the contract and as database checks (migration 0023), because a large value broke every later submit or accept of that type; the calendar `year` query bounded to 1970 to 2200.
- Added in review of slice C: three deadlocks fixed (same-handler reassign against a role removal; two admins acting on each other; a removal against the person's own work), the last by locking the user row `FOR NO KEY UPDATE`.
- Fixed outside the phase: a flaky sweep log test (slice A CI) now has its own injectable clock instead of a spy on the shared `performance.now`.
- T2 wrote the three new email texts though its plan line did not list the templates file, because the new enum values broke the sender's type.
- T16's plan line named a mutation target (`findEmailDomain`) unrelated to its rule; corrected in the plan during slice D's review.
- T17b first proved the holiday rule with a holiday the next day, not next week; a separate next-week case was added in review.

### What the build taught us

One lesson: a lock that guards a row also blocks every row that points at it.
- `FOR UPDATE` on a user row conflicts with the `FOR KEY SHARE` that Postgres takes on that row for each foreign key insert pointing at it (an audit event's actor, a notification, a message), so a role change deadlocked with ordinary work on the same person.
- The assumption was reasonable: `FOR UPDATE` is the default way to say "nobody else changes this row", and every earlier phase locked requests, which few rows point at.
- The signal that would have caught it earlier: locking a row of a table that many other tables reference (users, tenants) and then inserting anything in the same transaction.
- `FOR NO KEY UPDATE` still serialises two changes to the same row and still blocks `FOR SHARE`, so the guards stay, and the deadlocks go.

A second, repeated pattern: a guard shared by several commands was mutation-checked once, through one caller.
- It happened with the calendar row lock (four commands) in slice B and with `findAssignableUser`'s `FOR SHARE` (three commands) in slice C, though testing.md already says to remove a guard only from code this path alone runs.
- Being broken twice in one phase, it moves to a mechanism (below).

### Edits to design and codebase docs

- `docs/codebase.md` section 4: `auth` writes a new account and everything made with it; `users` writes every later role change (Q7).
- `docs/codebase.md` section 5: an operation with no target resource answers 403 before a 409 about the tenant's state; role operations answer 403 first because the permission depends only on the body or path.
- `docs/design.md`: an invitation belongs to a prepared or invited user, and sign-up on an invited address deletes it.
- `docs/roadmap.md`: the runtime database user without owner rights joins the pre-deployment list (Q9).
- `docs/roadmap.md` phase 9: `/gc-appointment` is built for the first GC only, and deactivation reuses `handOverOpenWork`, the `tenant_not_ready` lock, and the two `findTenantGcId` copies (owner 2026-12-11).
- `docs/test-profile.md`: `it@acme.sa`, the three new email links, and the rule that a frontend test restores any shared Acme setting it changes.
- No ADR: Q1 to Q9 are reversible within the contract's versioning.

### Decisions

- Q1 to Q9 (a), as written under each question; Q5 and Q6 explained to the owner on 2026-12-10, Q7 on 2026-12-10.
- During the build, taken by the orchestrator and shown at each gate 2, none overruled: flat `fromX`/`toX` audit keys (D1); one `user.invited` event per invite (D2); the `appointGc` refusal order (D3); off-domain invites need `org.manage` in addition, and removing roles from a deactivated user is allowed (D4); SLA maxima 260 and 240 (D5); calendar years 1970 to 2200 (D6); refused callers never wait on a lock (D7); 33 public email domains (D8); a same-handler reassign is refused first (D9); a repeated role in an invite is 422 (D10); `tenant_not_ready` reads the GC outside the transaction (D11); the profile check compares the seeded calendar days (D12).

### Notes decided

- (a) Runtime database user without owner rights on `audit_events` (Q9): later, trigger the deployment phase; already on the roadmap's pre-deployment list.
- (b) No `(tenant_id, at, id)` index for `GET /audit-events`: later, trigger the list's query is slow, at tens of thousands of events per tenant.
- (c) `tenant_not_ready` read outside the transaction: phase 9, when a GC grant can end or vanish; move it under a lock.
- (d) `findTenantGcId` exists in `users` and `requests`, each naming the other: phase 9, whose outgoing-GC rule must change both, or read it from one place then.
- (e) `appointGc` answers 409 `gc_already_appointed` while a GC exists: phase 9 replaces it with the handover (Q1).
- (f) `handOverOpenWork` is built (Q3): phase 9's deactivation calls it instead of building its own.
- (g) Three test files keep a private copy of the actor helper (slice B review, skipped to stay under 40 files): drop, unless one of them is touched again, then fold it into `test/support/actors.ts`.
- (h) `section_manager` is grantable and acts as a handler until phase 8 gives it a section: phase 8.

### Promoted lessons (confirmed by the owner and applied 2026-12-11)

- `~/.claude/rules/database.md`, Concurrency, after the first bullet: "Lock a row that other tables reference with `SELECT ... FOR NO KEY UPDATE`, not `FOR UPDATE`, unless the write changes its key. `FOR UPDATE` blocks the `FOR KEY SHARE` lock every foreign key insert takes on the row it points at, so a lock on a user row deadlocks with any audit event, notification, or message about that user. Why: three Watheeq role-change deadlocks in phase 7."
- `~/.claude/rules/contracts.md`, after the limits bullet: "Every number, string, and array in a request has a bound in the contract (`maximum`, `maxLength`, `maxItems`, `uniqueItems` where a repeat is meaningless), and text that reaches a stored record or an audit event has a `pattern`. Out-of-range input is a 422, never a 500 or a stored value that breaks a later call. Why: Watheeq accepted any SLA length, and a big one made every later request of that type fail."
- `~/.claude/rules/testing.md`, under "A test must be able to fail": "A race test never catches the timeout of the helper that waits for the lock; a missing lock must fail the test, not be swallowed. Why: a Watheeq race test could pass on a slow run without proving anything."
- Mechanism for the rule broken twice (a shared guard mutation-checked through one caller): `~/.claude/agents/reviewer.md` gains a required step: "For every lock, permission check, and visibility filter in the diff, list its call sites; a guard with more than one caller needs a race or refusal test per caller, each mutation-checked at that caller. Report a missing one as must-fix." An automated mutation tool would enforce it fully but is a new dependency; not proposed.
- `~/.claude/agents/implementer.md`: "A task is ticked only after the project's full check command passes, and the report pastes its last lines; targeted tests alone never tick a task." Why: T1 was ticked with `pnpm check` red, as phase 6's T7 was.

### Carry-overs

- Phase 8: the escalation recipient rule for a request the GC handles (phase 6 note a); section scope for `GET /oversight`; `section_manager` gains its section (note h); FR-R7 already alerts the GC for section manager grants.
- Phase 9: notes (c) to (f); workload rows for handlers no longer assignable (phase 6 note c).
- Standing triggers: sweep pass over 1 second (phase 6 note f), a second same-instant accept path (phase 6 note d), notes (a) and (b).

### Issues

- From the frontend on this repo: none newer than #41 this phase; `last_issue_seen: frontend=41` stays.
- Handoffs opened on the frontend this phase: #58 (contract v0.16.0, with comments for 0.16.5, 0.16.12, and 0.16.13 covering the limits, the IT-Admin requester invite, `uniqueItems`, the reassign order, and the live operations) and #59 (test profile); both open, for the frontend to close.
- Still open from earlier phases: #24 to #27, #49 to #56; no reply on #54 to #56 yet.
- Contract versions this phase: 0.16.0 to 0.16.13; every version is covered by #58 or its comments, and the patch-only ones that just removed `x-status: planned` need no issue by the contract standard.

### Learning

Left for the owner: not written to `~/notes/learning-log.md`.
Search term for the lesson: "postgres FOR NO KEY UPDATE vs FOR UPDATE foreign key".
Next likely integration mistake: the frontend builds the settings screens from role names instead of `GET /me` permissions, and hides SLA editing from the Tenant-Admin (ADR 0008 allows it, PRD FR-1.4 says "only the GC"); the check is a frontend e2e that logs in as `admin@acme.sa` and finds the SLA form.
