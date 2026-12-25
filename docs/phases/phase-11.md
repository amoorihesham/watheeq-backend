# Phase 11 - Suspend, end, export, and delete a tenant (backend)

Inputs: [roadmap.md](../roadmap.md) phase 11 and the items moved there from phase 9, [operator-prd.md](../operator-prd.md) O5, O6, FR-O0.2 to FR-O0.5, FR-O1.6, FR-O2.4, FR-O5.1 to FR-O5.3, FR-O6.1 to FR-O6.6, NFR-O3, NFR-O4, decisions D4, D4b, D11, [prd.md](../prd.md) FR-8.12b and FR-8.12c, [operator-design.md](../operator-design.md), [design.md](../design.md), [codebase.md](../codebase.md) (sections 4, 7, 8, 9), [decisions/](../decisions/) (ADR 0001, 0003, 0005, 0013, 0014 most), [phase-10.md](phase-10.md) retro, contracts [operator.yaml](../../contracts/operator.yaml) v0.4.3 and [openapi.yaml](../../contracts/openapi.yaml) v0.19.0.
Status: approved at gate 1 on 2026-12-22, Q1 to Q6 resolved, defaults kept; away mode set on 2026-12-23 for the rest of this plan (slices D2 to G); slice PRs may be merged on green CI.

## Goal

An operator suspends and resumes a tenant over payment, and an Owner ends a tenant, after which it is read-only for 28 days, its GC downloads a complete export, and on day 29 the system deletes every row and stored file of it without an operator step and sends the customer a deletion certificate.

## Exit criteria for this side

- Demo, run by `test/demo/phase-11.test.ts` against a listening server: a Billing operator suspends a tenant (made-up name and reserved domains); its requester opens a request it already has but is refused a new one with 409 `tenant_suspended`; the operator resumes it and the requester submits; an Owner records a customer contact and sets the end date to today; the tenant is read-only, the contact receives the export notice, and the GC downloads an export holding every request with its history, thread, internal notes, files, and the record of changes; on day 22 the contact gets the reminder; on day 29 the sweep deletes the tenant, no row or stored file of it is left, the contact receives the certificate with the deletion date and the backup expiry date, and `getTenant` shows `deleted`.
- Carried from phase 9: the export of a seeded tenant contains every request with its full history (FR-O6.3).
- Rule: in a suspended or read-only tenant every tenant operation that changes something is 409 and writes nothing, including `updateMe` and `markNotificationRead`.
  Every read and download answers, and so do exactly these operations: sign-in, sign-out, password reset, and email verification (a token that belongs to no pending account is answered as usual; a pending account's token is 409).
  Sign-up answers its usual 202 and creates and sends nothing, and the email verification of an account not yet active is 409.
  A walk over every operation in `contracts/openapi.yaml` proves it (FR-O5.1, FR-O6.2).
- Rule: a request crossing 70% while its tenant is suspended alerts no one, and only account emails are sent (FR-O5.2).
- Rule: from day 29 nobody of the tenant can sign in, and on day 28 they still read (FR-O6.2).
- Rule: after the deletion run no table holds a row of the tenant except the kept list, no text column holds any of its people's names or emails or its request text, and no stored object sits under its prefixes; a table added later with a `tenant_id` fails a test until it is classified (FR-O6.5).
- Rule: a forced deletion failure alerts every active Owner in the same sweep pass, and the retry on day 30 deletes (FR-O6.5, NFR-O4).
- Rule: the app's database user cannot update, delete, or truncate `audit_events` or `operator_events`, and the deletion path removes audit rows only of a tenant whose deletion day has come (NFR-O3, roadmap pre-deployment item).
- Rule: suspend and resume are allowed to Owner and Billing, end and cancel to Owner only, contacts to Owner and Billing, cell by cell (FR-O1.6).
- Rule: suspension, resumption, end, and cancelled end are in both records, shown to the tenant as Watheeq (FR-O0.4).
- Rule: no operator response contains request content or the export link, proven by the existing walk over every operation in `contracts/operator.yaml` (FR-O0.2).
- Rule: every new operation answers contract-valid replies.

## Issues from the other side

- Sync: no issue on this repo is newer than #41 (numbers after it are pull requests); nothing the frontend asked for belongs to this phase.
- Our handoffs watheeq-front #67, #68, and #69 are open on the frontend, for them to close; #69 asks whether the frontend starts operator screens now, unanswered.
- The working tree's `.product-sync` already says `phase: 11`; T2 commits it with the plan.

## Carry-overs into this phase

- Roadmap (from phase 9): FR-8.12b export and FR-8.12c deletion, the phase 9 exit criterion on the export, the database owner user split, and an operator path through the append-only trigger of `audit_events` (migration 0001) are this phase's tasks T3, T4, T16, T18, and T19.
- Roadmap: deletion reuses the pattern of `test/request-children-schema.test.ts` (read the foreign keys from the catalogue) and the walk of `test/erasure-leaves-no-trace.test.ts` with `ERASURE_COLUMNS`, so a later table or column cannot be missed (T19).
- Phase 10 lesson: a value added to a list a client reads is a minor bump with a handoff; the contract plan below counts them as such.
- Phase 10 lesson: a slice is estimated as source files, plus one test file per command or query, plus docs and contracts, and cut near 30 before building; slices C, D, and F are cut in two here for that reason.
- Phase 10 lesson: each guard's mutation result is recorded in the notes below before its task is ticked.
- Phase 10 lesson (Q5): a required reply field lands in the contract with the code that sends it, so `Me.tenant.state` lands with T7 and the Tenant view fields with T10.
- Phase 10 carry-over: an e2e profile operator with a fixed authenticator secret stays out until the frontend answers #69 that it starts operator screens (default below).
- Phase 10 carry-overs kept with their triggers, unchanged: the unnamed T8 failure, failure IDs made in one millisecond by two connections, the unproven `ORDER BY id` in the operator row locks, and phase 10's deferred hardening.

## Open questions

Each one shapes the system; the owner writes the resolution under each.

- **Q1. Where "read-only" is enforced for a suspended or ended tenant.**
  Scenario: Huda, a handler at Nakheel, presses "accept" at the moment Reem, a Billing operator, suspends the tenant.
  (a) One gate on the tenant host, before the handler: a call to an operation that is not a read (not `GET`) and not marked allowed in the contract (`x-when-read-only: allowed`, for sign-in, sign-out, password reset, and email verification) is refused with 409 when the tenant is suspended or read-only.
  The sweep checks the same state per tenant. Cost: a command already past the gate when the suspension commits finishes, so one write can land just after it; no command changes.
  (b) Every tenant command locks the tenant row `FOR SHARE` first and judges the state on it, and suspension takes it `FOR NO KEY UPDATE`.
  Cost: about 45 command files change, a new first step in the lock order (tenant, users, requests) that the lock-order test must learn, and every command in every tenant waits behind a suspension.
  Pick: (a); the PRD asks that a suspended tenant cannot change things, not that the change and the suspension are ordered to the millisecond, and one gate cannot be forgotten by a new command, while (b) can.
  I'd switch to (b) if billing (phase 13) or a customer contract needs "nothing written after the suspension instant".
  Needs an ADR (0017, with Q3), since moving to (b) later touches every command.
  Resolution (2026-12-22): (a).
  One gate on the tenant host before the handler, a `preValidation` hook after the session hook so its 409 comes before the body is validated.
  The owner also weighed a lock inside the gate and a shared tenant transaction in every command (c), and kept (a): a lock in the gate ends before the command's own transaction starts, and the sub-second gap is accepted.
  Trigger for (c): billing or a contract needs nothing written after the suspension instant.
- **Q2. Whether a suspension pauses the SLA clocks.**
  Scenario: Nakheel is suspended for 10 working days over an invoice; a contract review due in 5 days cannot be worked, since every action is refused.
  (a) Clocks keep running; requests breach during the suspension, and the alerts that crossed fire on the first pass after resume (FR-O5.2 silences them only while suspended).
  Cost: the tenant's oversight figures show breaches its team could not prevent.
  (b) A suspension pauses every open clock, as a new pause kind in the clock engine.
  Cost: the clock engine, the NFR-7 table, oversight figures, and request history all learn a tenant-wide pause; about a slice of work and a risk to the most tested code.
  Pick: (a); the suspension is the customer's own unpaid invoice, the PRD asks for no pause, and the clock engine stays untouched.
  I'd switch to (b) if the pilot customer's GC disputes breach figures from a suspension.
  Resolution (2026-12-22): (a).
  A suspension does not pause the SLA clocks; alerts that crossed while suspended fire on the first pass after resume.
- **Q3. The shape of the export.**
  Scenario: Nakheel's GC downloads the export on day 3; the tenant holds 1,800 requests and 6 GB of attachments.
  (a) The sweep builds one ZIP file per tenant when its read-only window starts, streams it into storage under `exports/<tenantId>/`, and the GC gets a short-lived download link to it: `requests/<reference>/request.json` (the request, its history, thread, internal notes, questions and answers), `requests/<reference>/files/...`, `record-of-changes.json`, `people.json` (names and emails, erased people as erased), and `export.json` (`{ "formatVersion": 1 }`).
  Cost: a second copy of the tenant's files in storage until deletion, and a build that can take minutes.
  (b) The API builds the ZIP on each download and streams it to the browser.
  Cost: a dropped connection restarts 6 GB, the API process holds the stream for its whole length, and no download can be resumed.
  (c) A JSON document with one download link per file.
  Cost: 1,800 separate downloads; not the "complete export" FR-8.12b promises in practice.
  Pick: (a); a stored file is resumable and served by the store, and the data cannot change during the read-only window, so it is built once.
  I'd switch to (b) if storage cost of the copy matters, which at pilot size it does not.
  Needs an ADR (0017): the file layout is what customers keep, so changing it later breaks what they built on it.
  Resolution (2026-12-22): (a).
  The sweep builds one stored ZIP per tenant when its read-only window starts, and the GC downloads it through a short-lived link.
- **Q4. Writing the ZIP file (a new dependency).**
  Scenario: the export streams 1,800 files of unknown size into one archive larger than 4 GB, so it needs ZIP64 and entries written before their checksum is known.
  (a) Add `yazl` (writes ZIP files as a stream, ZIP64 and data descriptors included, no dependencies of its own) to `dependencies`, and `yauzl` (its reader) to `devDependencies` so tests read the archive back with an independent reader.
  Cost to remove later: one wrapper module, `platform/archive/zip.ts`, rewritten as (b).
  (b) Write a store-only ZIP64 writer with `node:zlib`'s `crc32`, about 200 lines, and read it back in tests with our own reader or Python's `zipfile`.
  Cost: our own code for a format with more edge cases than TOTP (ZIP64 records, data descriptors, file names in UTF-8), checked by a reader we also own unless CI provides Python.
  Pick: (a); unlike TOTP (phase 10 Q2), the format's edge cases are where our own writer would fail, and a tested writer with no dependencies of its own is fewer ways to fail.
  I'd switch to (b) if the owner prefers no new dependency on principle, with Python's `zipfile` as the independent check in CI.
  Resolution (2026-12-22): (a).
  Add `yazl` to `dependencies`, used only by the sweep to build the export, and `yauzl` to `devDependencies`, used only by tests to read it back; the GC downloads the stored file straight from the store through a short-lived link, so neither runs during a download.
- **Q5. How the database owner user is split from the app's user.**
  Scenario: someone holding the app's database password tries to delete Nakheel's record of changes; today the app runs as the superuser that also owns the tables, so the append-only trigger stops the app's code but not them.
  (a) A migration creates a group role `watheeq_app` (no login) if it is missing, grants it `SELECT`, `INSERT`, `UPDATE`, `DELETE` on every table except `SELECT` and `INSERT` only on `audit_events` and `operator_events`, and sets default privileges so a later table is granted the same; the deployment adds a login user that is a member of it, `pnpm db:migrate` runs as the owner from `MIGRATION_DATABASE_URL`, and the test suite, the demo server, and the e2e profile run as a member too.
  Cost: roles are cluster-wide, so a managed database must let the owner create a role (most do); a grant missed by a later migration shows in tests, not in production.
  (b) Roles are made by an infrastructure script per environment, and migrations only grant to a role named in config.
  Cost: one more step per environment, and tests run as the owner unless the script also runs in test setup.
  (c) Keep one user; the deletion path is a function only.
  Cost: the roadmap item stays open, and NFR-O3 holds against the app's code only.
  Pick: (a); the grants live with the tables they grant, so a new table cannot be forgotten, and the suite proves every grant the app needs on every run.
  I'd switch to (b) if the Saudi provider's managed Postgres refuses `CREATE ROLE` to the owner.
  Needs an ADR (0016).
  Resolution (2026-12-22): (a).
  Two roles: the owner runs migrations only and its password is never in the running app; the app, deletion included, runs as a `watheeq_app` member.
- **Q6. How deletion passes the append-only rule of `audit_events`.**
  Scenario: on day 29 the sweep, as `watheeq_app`, must delete Nakheel's record of changes, which no app code may otherwise touch.
  (a) A function `delete_tenant_audit_events(tenant_id)`, owned by the owner and run with its rights (`SECURITY DEFINER`), with `EXECUTE` granted to `watheeq_app`; it refuses unless the tenant's end date plus 28 days is on or before the database's own date in Riyadh, and the trigger lets a delete through only inside it.
  Cost: the guard reads the database clock, not the app's injected one, so tests and the demo set end dates relative to the database's real date instead of a pinned instant.
  (b) The same function, but it trusts a mark the app sets on the tenant (`deletion_started_at`).
  Cost: anyone with the app's password can mark any tenant and delete its record of changes.
  (c) Deletion runs as a separate script with the owner's password.
  Cost: "without an operator step" (FR-O6.5) needs the owner password inside the running app, which undoes Q5.
  Pick: (a); it is the only one where the app's password alone cannot remove a live tenant's record.
  I'd switch to (b) if the database clock cannot be trusted to match the app's, such as a database in another time zone setting.
  Needs an ADR (0016, with Q5).
  Resolution (2026-12-22): (a).
  Added: the sweep reads the list of tenants due for deletion with the database's own Riyadh date, the same clock the function checks.
  So a few seconds of clock skew at midnight is never recorded as a failed run or alerts Owners.

## Defaults taken in this plan (override any of them)

- Cancel and set refuse on the mark or on `tenant_deletion_due(ends_on, now())` under their tenant-row lock, and the deletion run's first step takes the same lock, re-checks, and adds one to `deletion_attempts` (F1 review; taken in away mode by the orchestrator on 2026-12-24).
  Why: a cancel that read the app clock just before midnight could commit after the run's due check, and the run would have deleted every file of a live tenant before its rows rolled back. `deletion_attempts` fits as the mark (it counts begun runs, as the export's `attempts` does), so no column was added.
- T21 comes before T20 in slice F2: T20 `needs: T19, T21`, and T21 `needs: T19` (F1 review; taken in away mode by the orchestrator on 2026-12-24).
  Why: the lock-order exception holds only while operator commands refuse a deleting tenant, so the sweep must not run the command before T21; T21 needed T20 only for the list, which T19's tombstone already gives.
- `BACKUP_RETENTION_DAYS` is a whole number from 1 to 25 with a default of 25 (T20; taken in away mode).
  Why: the certificate states the date the last backup expires, so the longest promised (25 days, D11) is the safe default; 26 is refused, and 0 is refused because a same-day expiry is a promise the infrastructure must be built for on purpose.
- The sweep deletes one tenant per pass, right after the escalations and before every outbox, oldest end date first (T20; taken in away mode).
  Why: a run deletes every file and row of a tenant and must not stall the pass for many tenants (the export build is one per pass for the same reason); a tenant waiting for its retry is skipped, so a failing tenant never blocks the next. Trigger to raise the limit: a backlog of due tenants that drains too slowly at one per 60 seconds.
- A failed deletion is retried every hour with no cap on attempts, past day 30 as well (T20; taken in away mode).
  Why: the data must go, and an hourly retry bounds the cost; a cap would leave a tenant's data live with nothing to retry it.
- The two alerts to Owners are decided without a new column: the first failure is the one with no earlier `deletion_failed_at`, and the second is the first failure at or after 00:00 Riyadh of day 31 whose earlier failure came before it (`deletionOverdueFrom`) (T20; taken in away mode).
  Why: both facts are already stored, and the decision runs under the tenant row lock in the transaction that records the failure, so a pass alerts each Owner once. Only `active` Owners are alerted; an invited Owner cannot act yet.
- The alert is the operator email `tenant_deletion_failed`, in both languages, with the link `/tenants/<tenantId>` on `OPERATOR_APP_BASE_URL`; migration 0042 adds the template to the outbox's check (T20; taken in away mode).
  Why: the outbox requires a link for a pending row, and a tenant ID is not customer data (FR-O0.2); the email names no tenant, person, or request. The link carries no token (unlike the invitation and relink links of phase 10): the page needs sign-in and sign-in returns to it. The route and the return are assumed and are for the frontend to confirm; the comment in migration 0033 ("It holds a single-use token") is true of the first two templates only and is corrected in `docs/operator-design.md`, not in 0033 or 0042 (a migration that has run is never edited); a `handoff` issue is needed, not yet opened: "confirm the /tenants/<id> route and that sign-in returns to it". `operator.yaml` 0.8.0 (minor, F2 review) lists the page and rewords the token sentence so it is true for every link.
- F2 review, item 1 (taken in away mode by the orchestrator on 2026-12-24): the stale 0033 comment is corrected in `docs/operator-design.md`, and neither 0033 nor 0042 is edited; `operator.yaml` goes to 0.8.0 (minor, an addition).
  Why: the migration runner refuses a migration whose checksum changed after it ran, and a dev database may have applied 0042 already; a comment is not worth a reset.
- F2 review, item 2 (taken in away mode by the orchestrator on 2026-12-24): `deleted_at` is the database's `now()` (`markTenantDeleted` returns it), `deletedOn` its Riyadh date, `backupsExpireOn` that date plus the retention, set in a second statement of the same transaction.
  Why: due is decided by the database clock, so the tombstone and the certificate must not take their dates from an app clock that can be weeks off; two statements, not one, so the dates stay derived in the app (`riyadhDate`, `addDays`) and the constraint that a backup date needs a deletion holds.
- F2 review, item 5 (taken in away mode by the orchestrator on 2026-12-24): when `recordDeletionFailure` itself fails, the sweep falls back to `UPDATE tenants SET deletion_next_at = now() + interval '1 hour'` (`delayDeletionRetry`, called by the sweep) in its own statement, with its own try and log; item 4: the deletion step is timed like the export build.
  Why: with `deletion_next_at` null the same tenant is the oldest due on every pass and blocks every other due tenant; the fallback uses the database's clock because it must not depend on anything that failed. The retry then compares it with the app's `now`, as every `deletion_next_at` does.
- The certificate is queued inside the deletion transaction, for each contact, so a tenant is deleted if and only if its certificate is queued (T20; taken in away mode).
  Why: queuing after the commit could lose it on a crash with no later pass to find it, since the tenant is no longer due.
- Tests whose commands read the database's date (set and cancel an end) run with the app clock pinned to 09:00Z on the database's Riyadh day, read per case with `liveDay(db)` in `test/support/deps.ts` (`useLiveDay` before every case), and end dates relative to that date; the first version read the clock once at import (F1 review, re-review item 2; taken in away mode by the orchestrator on 2026-12-24).
  Why: the database's `now()` cannot be pinned, and a clock pinned weeks back made every end set in those tests long past day 29 by the database's reckoning; only a case that straddles Riyadh midnight can disagree with itself, one case, not the whole file as when the clock was read once at import.
- The end-date trigger of migration 0041 raises SQLSTATE 23514 (`check_violation`) with the constraint name `tenants_ends_on_not_past` or `tenants_ends_on_due`, applies only when the end date changes, and does not bind the owner role (F1 re-review; taken in away mode by the orchestrator on 2026-12-24).
  Why: 23514 is not used elsewhere, and the name tells the two cases apart, so `setTenantEndsOn` turns them into 422 `invalid_value` on `endsOn` and 409 `invalid_transition` instead of a 500; the owner can drop the trigger anyway and tests must seed past and due dates, so exempting it adds no hole. The change went into 0041 itself, not a 0042, because 0041 is unmerged and undeployed (a local database that applied it needs `pnpm infra:reset`).
- The operator record keeps the tenant's name and domain in `tenant.created` (F1 review; taken in away mode by the orchestrator on 2026-12-24).
  Why: the operator record is append-only and is Watheeq's own record of which customer it served and when; keeping it is the reversible choice, because a later redaction path can still remove it, while deleting it now cannot be undone.
- Suspension is stored as intervals, `tenant_suspensions (tenant_id, id, started_at, ended_at?)`, at most one open per tenant (partial unique index).
  Why: phase 13 counts no seats on suspended days (FR-O3.3) and needs past suspensions, not only the current one.
- The end is stored as `tenants.ends_on` (a Riyadh calendar date), and the window is derived: read-only from 00:00 Riyadh of day 1 (the end date) through day 28, deletion due from 00:00 of day 29, day 30 kept for a retry.
  Why: D4b, and a date has no time zone to get wrong.
- Tenant state is derived in one pure function, `organization/core/tenant-lifecycle.ts`, in the order deleted, deleting (day 29 onward, run not yet done), read_only, suspended, setting_up, ready.
  Why: phase 10 derived state the same way, and one function serves the gate, the sweep, and the views.
- Suspension and end are independent facts: an ended tenant cannot be suspended or resumed (409 `invalid_transition`), a suspended one can be ended, and cancelling an end returns the tenant to what its other facts say.
  Why: FR-O6.1 "nothing lost" includes a suspension still owed.
- A suspend of a suspended tenant, or a resume of one not suspended, is 200 and writes nothing.
  Why: phase 10's rule that a no-change command is not recorded.
- `setTenantEndDate` takes a date today or later (Riyadh); it may move an end date that has not started, and while the tenant is read-only it is 409 `invalid_transition` (cancel first). `cancelTenantEnd` works until day 29 starts.
  Why: FR-O6.1, and "before deletion starts" read as the start of day 29.
- `setTenantEndDate` also refuses an end date more than 2 years after today (Riyadh) with 422, and the same date as already set is 200 and writes nothing.
  Why: a typo of a year must not hold a tenant's data for decades, and phase 10's rule that a no-change command is not recorded.
- `setTenantContacts` with the same email twice is 422 `invalid_value` on `contacts.n.email`.
  Why: one person would get every notice twice.
- A tenant that is both suspended and ended is `tenant_ended` in every code and state, as `TenantState` derives it.
  Why: one rule for the state and the refusal, so they never disagree.
- The refusal is 409 `tenant_suspended` or `tenant_ended`, a state rule like `tenant_not_ready`.
  Why: FR-O5.1 asks for a message that says suspended, and the read-only window needs its own words.
- Allowed while read-only: every `GET` (downloads included), sign-in, sign-out, password reset request and confirm, and email verification (a token that belongs to no pending account is answered as usual; a pending account's token is 409).
  Refused: accepting an invite, uploads, and email verification of an account not yet active (`verifyEmail` is 409 `tenant_suspended` or `tenant_ended`).
  Why: FR-O5.1 names sign-in, reading, and downloading; a new person joining is a change.
- Sign-up is unauthenticated and always 202, so in a suspended or ended tenant it answers the same 202, creates nothing, and sends nothing; `resendVerification` also keeps its 202 and sends nothing for such a tenant.
  Why: a 409 would tell a stranger that the tenant is suspended or ended.
- `allowedActions` is empty for every request of a read-only tenant, and `Me.tenant` gains `state` (`active`, `suspended`, `read_only`) and `deletesOn`; `permissions` stay as the roles give them.
  Why: the frontend hides actions from one server-made list (ADR 0008), and permissions describe roles, not the tenant.
- From day 29 the session hook refuses the tenant's sessions and sign-in answers 401 `invalid_credentials`, as for an unknown account.
  Why: FR-O6.2's "nobody can sign in", with nothing revealed.
- The sweep skips escalations of suspended, read-only, and deleting tenants without recording them, so a threshold crossed during a suspension fires on the first pass after resume (with Q2 (a)).
  Why: the work is still late; FR-O5.2 silences it only while suspended.
- The tenant outbox holds every template except the sign-in ones (`SENT_WHILE_QUIET` in `src/notifications/queries.ts`: `reset_password`, `verify_email`, and `account_exists`, whose sign-in help works while quiet, FR-O5.2) for such a tenant: held rows are neither sent nor failed, go out after a resume, and are deleted with the tenant.
  Why: "everything works as before" after resume, and a failed email would need phase 14 to retry.
- Customer contacts are a minimal table now, `customer_contacts (tenant_id, id, name, email, locale)`, set as a whole list by `setTenantContacts` (1 to 5 contacts, Owner and Billing), kept after deletion; phase 13 hangs the plan and prices beside it.
  Why: the roadmap's "minimal contract record for the customer contacts", and FR-O6.6 keeps the contract record.
- `setTenantEndDate` on a tenant with no contact is 409 `no_customer_contact`.
  Why: the export notice and the certificate would reach nobody.
- Contact emails have their own outbox, `contact_outbox_emails`, sent by the same sweep with the same retries, kept until sent even after the tenant is deleted; sent and failed rows are deleted 30 days after `sent_at`, or after their last attempt for a failed row, by the sweep's clean-up, for every template.
  Why: a contact is neither a tenant user nor an operator, and the certificate is sent after deletion; an address replaced in `customer_contacts` must not stay in the outbox with no end date, and proof of deletion lives in the operator record, not in these rows.
- The export notice is queued when the export is built (minutes after the end date starts) and names the deletion date; the reminder is queued once on day 22; both are unique per tenant, kind, and end date.
  Why: "the export is ready" must be true when it arrives, and a new end date after a cancel earns new notices.
- The export is a tenant operation, `getTenantExport` (GC only, permission `tenant.export`), answering a short-lived download link while read-only, 409 `export_not_ready` while it builds, 403 `forbidden` to a caller without the permission, and 404 outside the window.
  Operators never see the link.
  Why: FR-O6.3 says the GC downloads it, and the file is request content (FR-O0.2).
- The export is built by the sweep, one tenant per pass, with each storage call under a timeout: the existing 5 s for small calls and `S3_EXPORT_TIMEOUT_MS` (default 60 s) for reading one file of up to 25 MiB.
  Why: every outbound call has a timeout, and 25 MiB from a slow in-region store passes 5 s.
- Deletion is a sweep step: it deletes the tenant's stored objects by prefix (`attachments/<tenantId>/`, `exports/<tenantId>/`) first, then every row in one transaction, then marks the tenant `deleted_at` and `backups_expire_on`, writes `tenant.deleted` to the operator record with no operator, and queues the certificate.
  Why: files first means a failed run leaves rows to retry from, never orphaned files with no record; inside the sweep it never meets another sweep step.
- A failed run is recorded on the tenant (`deletion_attempts`, `deletion_failed_at`), retried each hour, and alerts every active Owner by operator email `tenant_deletion_failed` on the first failure and again if day 30 ends undeleted.
  Why: FR-O6.5's 1-hour alert without an email every hour.
- What survives deletion: the `tenants` row as a tombstone (ID, name, created, end date, deleted date, backup expiry), `customer_contacts`, `contact_outbox_emails` (the deletion run leaves them; the sweep's clean-up removes sent and failed rows after 30 days), `tenant_suspensions`, and the operator record (`operator_events`), including tenant names and domains in its event data; every domain is freed.
  Why: FR-O2.4 shows "deleted", FR-O6.6 keeps the contract record, and phase 13 reads suspensions for past seat reports.
- `BACKUP_RETENTION_DAYS` in config (refused above 25) sets the certificate's backup expiry, `deleted on + retention`.
  Why: D11; the backup schedule itself is infrastructure, added to the pre-deployment list.
- Tenant events `tenant.suspended`, `tenant.resumed`, `tenant.end_set` `{ endsOn }`, `tenant.end_cancelled`, by Watheeq, and the same actions in the operator record plus `tenant.contacts_set`, `tenant.deleted`, and `tenant.deletion_failed`.
  Why: FR-O0.3, FR-O0.4, and ADR 0005 (a date is not personal; contacts' names and emails are not in either record).
- Operator commands on a `deleted` or `deleting` tenant are 409 `invalid_transition`; resend and change of the Tenant-Admin invite are 409 `tenant_suspended` or `tenant_ended` while the tenant cannot accept.
  Why: accepting would be refused anyway, and an email with a dead link misleads.
- Each contract changes once per slice where it can: the first task of the slice that sends a new field adds it.
  Why: phase 10's Q5 and its handoff count.
- The e2e test profile gets no operator account and no suspended tenant in this phase.
  Why: nothing on the frontend uses them yet; trigger, the frontend answers #69 that it starts operator screens, or asks for a read-only tenant to build the banner against.

- DEFAULT (orchestrator, 2026-12-23, slice D1 review; the owner can overrule): a certificate row whose tenant is not deleted yet is marked failed with code `not_deleted`, not thrown.
  Why: a queuing bug shows in the outbox instead of leaving the row picked first on every pass.
- DEFAULT (orchestrator, 2026-12-23, slice D1 review; the owner can overrule): `sendContactEmail` sends a row only when its `ends_on` equals the tenant's current `ends_on`; otherwise it marks the row failed with code `end_changed`.
  Why: after a cancel or a new end date a pending notice for the old date must not go out, and the sender is the one place every row passes.
- DEFAULT (orchestrator, 2026-12-23, slice D1 review; the owner can overrule): sent and failed `contact_outbox_emails` rows are deleted 30 days after `sent_at`, or after their last attempt (`next_attempt_at`) for failed rows, by the sweep's clean-up, for all templates.
  Why: an address replaced in `customer_contacts` must not stay in the outbox with no end date; proof of deletion lives in the operator record, not in these rows.
- DEFAULT (orchestrator, 2026-12-23, slice D1 review; the owner can overrule): the export notice names the last download day (`readOnlyUntil`, day 28) as "through" / "حتى نهاية يوم", not the deletion day.
  Why: the download is closed from day 29, so "until the deletion date" promised a day that is already refused.
- DEFAULT (taken in away mode, T13): `setTenantEndDate` on a read-only tenant is 409 `invalid_transition` for a different date; the same date already set is 200 and writes nothing, even when read-only (the contract's rule, fixed in review); refusals come in the order 403, 422, 404, 409.
  Why: the plan says "while the tenant is read-only it is 409"; a retry after a set of today is rare and a loud refusal is the safer reading.
- DEFAULT (taken in away mode, T13): the operator permission is a new `manage_tenant_end`, Owner only.
  Why: no existing permission is Owner-only for tenants, and a role check by permission name is the rule (FR-O1.6).
- DEFAULT (taken in away mode, T14): the reminder is queued on any pass from day 22 through day 28, not only on day 22, to each current contact.
  Why: a sweep that was down on day 22 would otherwise lose the only warning before deletion; the outbox key (tenant, template, end date, address) keeps it to one per address, and a contact added later in the window still gets one.
- DEFAULT (taken in away mode, T14): a reminder step failure is logged and does not stop the rest of the pass; it runs before the contact sender so a reminder queued now goes out in the same pass.
  Why: the same isolation the other steps have.
- DEFAULT (taken in away mode, T15): no `S3_EXPORT_TIMEOUT_MS` in config yet; `putZip` uses the client's existing 5 s connect and no-bytes timeout on every multipart call.
  Why: each call (create, part, complete, abort) moves at most one 5 MiB part, so the 5 s idle limit fits; the setting is for T16, which reads one file of up to 25 MiB, and it lands with that task.
- DEFAULT (taken in away mode, T15): `yazl` and `yauzl` (with `@types/yazl` and `@types/yauzl`) are added with caret ranges, like every other dependency; the lockfile carries the exact versions (`yazl` 3.3.1, `yauzl` 3.4.0, types 3.3.1 and 3.4.0).
  Why: the repo's rule; no allow-list file exists for dependencies (`pnpm install` reports the lockfile passes the supply-chain policy).
- DEFAULT (taken in away mode, T16): the archive paths are `requests/<reference>/request.json` and `requests/<reference>/files/<attachmentId>/<filename>`, with the file name as the person gave it, made safe as one path part (E1 review: `/`, `\`, `<>:"|?*` and control characters become `_`, trailing dots and spaces are dropped, Windows device names get a `_` in front, at most 200 UTF-8 bytes cut between characters with the extension kept, `file` when nothing is left; ADR 0017 states it); `request.json` lists each file with that `path` relative to the request's folder.
  Why: Q3 fixes the folder and leaves the `...`; the attachment ID keeps two files of one name apart and keeps an Arabic name readable. It is a layout customers keep, so ADR 0017 now states it and `getTenantExport`'s description follows in T17.
- DEFAULT (taken in away mode, T16): the stored object is `exports/<tenantId>/<endsOn>/export.zip`, so a cancelled end and a new one never share a file, and deletion (T19) removes the one prefix `exports/<tenantId>/`.
  Why: the contract's example shows `exports/<tenantId>/export.zip` as an example only; a key without the end date would be overwritten by a second end date.
- DEFAULT (taken in away mode, T16): `record-of-changes.json` is the tenant-level record exactly as `listAuditEvents` shows it (newest first, every event whose target is not a request), `people.json` is the `GET /users` shape of every person, and both are top-level arrays; the events of a deleted request are in neither file, but its `request.deleted` event (reference and service type only) stays in the record of changes, since the tenant's own record already shows it.
  Why: "no deleted request" is about its content; the record of changes is the customer's own audit trail, and the same read serves the screen and the export.
- DEFAULT (taken in away mode, T16): files are stored in the archive without compression (`compress: false`), the JSON files are deflated; a file is read from the store whole within `S3_EXPORT_TIMEOUT_MS`.
  Why: uploads are PDFs, images, and Office files, already compressed; deflating 6 GB costs minutes for nothing.
- DEFAULT (taken in away mode, T16): the retry waits 1, 5, 15, then 60 minutes after the 1st, 2nd, 3rd, and later failed builds, with no cap on attempts for as long as the window is open; the next time is written when the attempt starts, so a crash is retried too.
  Why: the plan says "next pass" for the first retry; an hourly retry for 28 days bounds the cost of a store that is down. Trigger to alert an Owner after N failed builds: the first real export that fails twice.
- DEFAULT (taken in away mode, T16): `S3_EXPORT_TIMEOUT_MS` is a whole number from 1000 to 600000, default 60000, allowed in production (not a dev-only setting).
  Why: it is a real tuning knob for a slow store (T23 checks it against the real store), unlike the sweep interval.
- DEFAULT (taken in away mode, T16): the export notice is queued by its own sweep step on every pass for every ready export of a tenant still in its window, not by `setTenantContacts`; a contact added later gets one on the next pass, and the unique key stops repeats.
  Why: the T16 note allowed either; one place that queues, like the reminder, and `setTenantContacts` stays free of storage facts. The sender's `end_changed` check still drops a notice for a changed end date.
- DEFAULT (taken in away mode, E1 review): `cancelTenantEnd` deletes the `tenant_exports` row of the cancelled end date and every `tenant_export_ready` outbox row of that date (any status), in its own transaction; it does not delete the stored object.
  Why: a stale `ready` row made the same date set again serve the old archive with no new notice, since the outbox key (tenant, template, end date, address) refuses a second one. The delete of the object is left out because a store call cannot be rolled back with the transaction, a delete after the commit can fail and leaves the same state, the rebuild writes the same key and so overwrites the object, and T19 removes the whole `exports/<tenantId>/` prefix. The old archive stays in the bucket for a tenant that never sets a date again, until deletion or the bucket lifecycle (T23).
- DEFAULT (taken in away mode, E1 review): `markExportReady` updates only a row that is `building` with this attempt's number, and `startExportAttempt` returns that number.
  Why: a build still running when a cancel lands must not mark a deleted or rebuilt row ready. The sweep lock keeps two builds of one tenant apart, so the attempt number is enough; a row deleted and recreated with the same number would need two sweeps at once.
- DEFAULT (taken in away mode, E1 review): slice E is cut into E1 (T15, T16) and E2 (T17), and the export build stays in the sweep pass, with its "over 30 seconds" trigger recorded as expected at the pilot.
  Why: 43 files against the limit of 40; moving the build into its own loop is a design change that the first timed export should decide.
- DEFAULT (taken in away mode, T17): a suspended tenant that is also ended can download from day 1 through day 28; the window is the lifecycle's `read_only` state with the suspension ignored, since the gate lets a `GET` through and a suspension must not hide the customer's data. A tenant that is only suspended, or whose end date has not come, is 404.
  Why: the plan says the gate allows reads; the window, not the suspension, decides.
- DEFAULT (taken in away mode, T17): the link lasts 1 hour (`EXPORT_LINK_SECONDS`, an optional last argument of `signDownloadLink`, default still 5 minutes) and saves the file as `watheeq-export-<endsOn>.zip`; `sizeBytes` is the stored `size_bytes`; the reply shape is the 0.20.0 one, unchanged.
  Why: the contract says 1 hour; the name tells the customer which end date the file is for.

## Decided by the owner (2026-12-24)

Nothing is waiting for the owner.

- `REVOKE TEMPORARY ON DATABASE <name> FROM PUBLIC` is not run in any environment (F1 review).
  Migration 0041 is safe without it.
- The operator record keeps a deleted tenant's name and domain (see the default in "Defaults taken").
  No redaction path for `operator_events.data` is added.

## Mini design

### Data (migrations 0037 to 0041)

```
0037 roles           watheeq_app group role, grants, default privileges (Q5)
0038 lifecycle       tenant_suspensions (tenant_id, id, started_at, ended_at?)   one open per tenant
                     tenants + ends_on date?, deleted_at?, backups_expire_on date?,
                               deletion_attempts int, deletion_next_at?, deletion_failed_at?
                     customer_contacts (tenant_id, id, name, email, locale, created_at)   (landed here, not in 0039)
0039 contact outbox  contact_outbox_emails (id, tenant_id, recipient_email, locale, template, ends_on, status, attempts, next_attempt_at, ...)
                     unique (tenant_id, template, ends_on, recipient_email) for the notices (T12: no contact_id, see its note)
0040 exports         tenant_exports (tenant_id, ends_on, status (building | ready), storage_key?, size_bytes?, built_at?, attempts, next_attempt_at)
0041 deletion path   delete_tenant_audit_events(tenant_id) SECURITY DEFINER; audit trigger lets it through (Q6);
                     tenants_ends_on_guard trigger: no past end date, no change to a due one (owner exempt)
```

- `customer_contacts.email` and `.name` are `company_record` in `ERASURE_COLUMNS` (a customer's chosen contact, not a tenant user), and every new text column is classified there.
- `operator_events.tenant_id` already has no foreign key, so the record outlives the deleted tenant.

### Contract

- Operator `operator.yaml` 0.5.0 (minor, slice A, handoff): planned `suspendTenant`, `resumeTenant`, `setTenantEndDate`, `cancelTenantEnd`, `setTenantContacts`; `TenantState` gains `suspended`, `read_only`, `deleting`, `deleted`; the event actions above; code `no_customer_contact`.
- Operator 0.6.0 (minor, T10, handoff): `Tenant` gains `suspendedSince`, `endsOn`, `readOnlyUntil`, `deletesOn`, `deletedOn`, `backupsExpireOn` (no `contacts`: see the T10 note).
- Operator 0.7.0 (minor, T11, handoff): `Tenant` gains `contacts`.
- Tenant `openapi.yaml` 0.20.0 (minor, slice A, handoff): codes `tenant_suspended`, `tenant_ended`, `export_not_ready`; audit actions `tenant.suspended`, `tenant.resumed`, `tenant.end_set`, `tenant.end_cancelled`; planned `getTenantExport`; the `x-when-read-only: allowed` mark; a 409 response on every changing operation.
- Tenant 0.21.0 (minor, T7, handoff): `Me.tenant.state` and `Me.tenant.deletesOn`.
- Every operation going live is one patch bump with no issue (codebase.md section 9).

### Flows

- Gate (Q1 (a)): the tenant session hook already reads the tenant; it adds the derived state, and a `preValidation` hook, running after the session hook and before the body is validated, refuses a non-`GET` operation without the mark, so the 409 comes before 403, 404, and 422.
- Suspend and resume: lock the operator caller, then the tenant row `FOR NO KEY UPDATE`, judge on it, insert or close the suspension row, write both records.
- End and cancel: the same locks; cancel refuses from day 29.
- Export build: sweep lists read-only tenants with no ready export for their end date, builds one, then queues the export notice.
- Deletion run: sweep lists tenants due (day 29 or later, not deleted, `deletion_next_at` passed). The command first, in a short transaction, locks the tenant row `FOR NO KEY UPDATE`, re-checks `tenant_deletion_due(ends_on, now())` and `deleted_at`, and adds one to `deletion_attempts` (the mark); `cancelTenantEnd` and `setTenantEndDate` take the same lock and are 409 `invalid_transition` when the mark is set or the same due rule says day 29 has come, on the database clock. Then it deletes objects by prefix, then in one transaction locks the tenant row `FOR NO KEY UPDATE`, deletes the tables in `TENANT_DATA_TABLES` order (children before parents, `tenants.watheeq_admin_id` cleared first) and the rate-limit rows holding its people's emails, calls `delete_tenant_audit_events`, and marks the tombstone.
- Lock order: deletion deletes requests before users (foreign keys), against the users-before-requests rule. The exception is documented in the command's comment and in codebase.md section 7, and is not listed in `test/lock-order.test.ts` `EXCEPTIONS`: that test reads explicit row locks, the run takes none on users or requests beyond its own deletes, so an entry would match nothing and fail as stale. It holds only while no tenant session, no operator command (T21, done), and no other sweep step can touch the tenant's rows from day 29.
- The sweep's retry (T20) builds on the mark: the command adds the attempt, so the sweep records only `deletion_failed_at` and `deletion_next_at` after a failure and never adds an attempt itself.

## Tasks

Every endpoint task also: registers the operation, adds a route test that validates the reply against its contract, adds its cells to `test/operator-permissions.test.ts` (operator) or the policy table and NFR-3 sweep (tenant), removes its `x-status: planned`, and bumps its contract's patch version.
Every refusal test asserts that no row, no event in either record, and no email was written.
Every guard names itself and is mutation-checked at its own caller, with the result in the notes before the task is ticked (codebase.md section 8).
Every task is ticked only after `pnpm check` passes, run outside VS Code (`systemd-run --user`), with its last lines in the report.

- [x] T1 Plan, ADRs, and design docs - done when: this plan carries the owner's resolutions; ADR 0016 (database roles and the deletion path, Q5 and Q6) and ADR 0017 (tenant read-only gate, export, and deletion run, Q1 to Q4) are written; operator-design.md gains the lifecycle data and flows; design.md section 4 points the export and deletion at operator-design.md / test: docs only; `pnpm check` passes / needs: Q1 to Q6
- [x] T2 Contracts and handoffs - done when: `operator.yaml` 0.5.0 and `openapi.yaml` 0.20.0 carry the slice A changes above, `PROBLEM_CODES` and `refusal.test.ts` follow the new codes, `.product-sync` is committed; the owner reviews T2, and only then two `handoff` issues open on the frontend with one example of each new code and event / test: `redocly lint` on both contracts reports no errors; `pnpm vitest run src/platform/contract test/contract-coverage.test.ts` passes / needs: T1
- [x] T3 Database roles - done when: migration 0037 creates `watheeq_app` per Q5, `MIGRATION_DATABASE_URL` is read by `pnpm db:migrate` only, compose and the e2e profile create a login member, `.env.example` lists both URLs / test: `test/database-roles.test.ts` as a member: an insert into `audit_events` works, update, delete, and truncate on `audit_events` and `operator_events` are refused (42501), `CREATE TABLE` is refused; a catalogue walk fails when any table lacks the grants the app needs; guard: mutation, grant `DELETE` on `audit_events` and the walk fails / needs: Q5, T2
- [x] T4 The suite runs as the app user - done when: test deps, the demo server, and the e2e profile connect as a `watheeq_app` member; helpers that need the owner (`test/support/operators.ts` lifting the operator trigger, database creation, schema tests expecting the trigger) use an owner connection / test: `pnpm check` passes whole; this changes the fixture every integration test uses, so the full run is the test, twice, from a terminal outside VS Code / needs: T3
- [x] T5 Pre-deployment list for roles - done when: the roadmap item "run the app as a database user that can only SELECT and INSERT on audit_events" is replaced by the concrete steps (owner runs migrations, app login is a member of `watheeq_app`) and codebase.md section 6 names both URLs / test: docs match the code / needs: T4
- [x] T6 Lifecycle data and state - done when: migration 0038 applies, `schema.ts` is regenerated, and pure `organization/core/tenant-lifecycle.ts` derives the state, the day number, and `deletesOn` from the facts and `now` / test: unit, a table of instants around Riyadh midnight: day 1, day 28 at 23:59, day 29 at 00:00, day 30; suspended plus ended reads `read_only`; cancelled end reads the other facts; `migrate.test.ts` applies it / needs: T2
- [x] T7 Read-only gate - done when: the gate refuses per Q1 with `tenant_suspended` or `tenant_ended`; from day 29 the session hook and sign-in refuse; `allowedActions` is empty in a read-only tenant; `GET /me` replies with `tenant.state` and `deletesOn` (`openapi.yaml` 0.21.0, `handoff` issue) / test: `test/tenant-read-only.test.ts` walks every operation of `openapi.yaml` for a suspended and for an ended tenant, every change is 409 and writes nothing, every read and marked operation answers, and an operation not classified fails; a requester opens a request but cannot submit (FR-O5.1); day 28 reads, day 29 sign-in is 401; guard: mutation, remove the gate's state check and the walk fails / needs: T6
- [x] T8 Quiet tenants in the sweep - done when: escalations skip suspended, read-only, and deleting tenants without recording, and the tenant outbox holds non-account templates for them / test: a request crossing 70% during a suspension alerts no one and fires after resume; a password reset email is sent during a suspension; a held `request_accepted` email is sent after resume; guard: mutation of each skip, its test fails / needs: T7
- [x] T9 Suspend and resume - done when: `suspendTenant` and `resumeTenant` are live for Owner and Billing per the flow, writing both records / test: integration: suspended then resumed, the requester submits again (FR-O5.3); a second suspend is 200 and writes nothing; resume of an ended tenant is 409; Support is 403; two suspends at once end with one open row (guard: drop the tenant row lock, the partial index answers 500); a caller deactivated meanwhile is 401 (mutation: drop `lockOperatorCaller`); resend and change of the Tenant-Admin invite (`src/organization/commands/resend-tenant-admin-invite.ts`, `change-tenant-admin-invite.ts`) on a suspended or an ended tenant are 409 `tenant_suspended` / `tenant_ended`, with a refusal test per command / needs: T7
- [x] T10 Tenant view lifecycle - done when: `listTenants` and `getTenant` show the derived state and the lifecycle fields (`operator.yaml` 0.6.0, `handoff` issue), built for a page without a query per tenant / test: `tenant-view.test.ts`: each state from seeded facts; a deleted tombstone shows `deleted` with its dates; `test/operator-no-content.test.ts` still passes over the new operations / needs: T9
- [x] T11 Customer contacts - done when: the `customer_contacts` table of migration 0038 is used by `setTenantContacts` (Owner, Billing; 1 to 5; addresses checked by `operators/operator-input.ts`), shown in the Tenant view (`Tenant.contacts`, `operator.yaml` 0.7.0, `handoff` issue), with `tenant.contacts_set` in the operator record only / test: integration: set, replace, empty list 422, Support 403; `test/erasure-leaves-no-trace.test.ts` classifies the new columns / needs: T10
- [x] T12 Contact emails - done when: migration 0039's outbox is sent by the sweep with the tenant outbox's retries, templates `tenant_export_ready`, `tenant_deletion_reminder`, `tenant_deletion_certificate` in Arabic and English, naming dates and the tenant name only / test: `send-due-contact-emails.test.ts` against Mailpit: delivered, retried after a failure, no request content (NFR-2); a failure in this sender does not stop the tenant and operator senders / needs: T11
- [x] T13 Set and cancel the end - done when: `setTenantEndDate` and `cancelTenantEnd` are live for Owner only per the defaults, writing both records / test: an end set today makes the tenant read-only at once; a past date is 422; no contact is 409 `no_customer_contact`; a cancel returns the tenant to ready with nothing lost (FR-O6.1); a cancel on day 29 is 409; Support and Billing 403; two sets at once record a true chain (guard: drop the tenant row lock) / needs: T12
- [x] T14 Deletion reminder - done when: the sweep queues `tenant_deletion_reminder` on day 22 once per end date / test: pinned clock, day 21 queues nothing, day 22 one, a second pass none; a cancelled end none; a new end date after a cancel gets its own; guard: drop the unique key's `ON CONFLICT`, the second-pass test fails / needs: T13
- [x] T15 ZIP writer - done when: `platform/archive/zip.ts` streams entries of unknown size into a multipart upload with ZIP64, using the writer chosen in Q4 / test: an archive of three entries, one over 4 GiB declared by stream length in a test that skips its bytes, read back by the independent reader with byte-equal contents and names in Arabic / needs: Q4, T2
- [x] T16 Build the export - done when: migration 0040 applies and the sweep builds one export per read-only tenant per Q3, with timeouts per call, then queues `tenant_export_ready` / test: `build-tenant-export.test.ts`: a seeded tenant with requests in every stage, a deleted request, an erased person, internal notes, questions, files, and audit events gives an archive with every request and its full history, every file byte-equal, and no deleted request or discarded file (the phase 9 criterion); a storage failure is retried next pass and queues no notice; guard: mutation, skip internal notes, the test fails / needs: T13, T15
- [x] T17 Download the export - done when: `getTenantExport` is live for the GC (`tenant.export` in the role map) per the defaults / test: 200 with a link that downloads the archive; 409 `export_not_ready` while building; 404 for a tenant not ended, 403 for a handler without `tenant.export`; NFR-3 cross-tenant case; `test/tenant-read-only.test.ts` classifies it as a read / needs: T16
- [x] T18 Deletion path through the audit rule - done when: migration 0041 adds `delete_tenant_audit_events` per Q6, and migration 0001's comment is answered in the new migration's header; the function is `SECURITY DEFINER` with `SET search_path = pg_catalog, public`, and the migration runs `REVOKE EXECUTE ON FUNCTION delete_tenant_audit_events(uuid) FROM PUBLIC` before it grants the function to `watheeq_app` / test: as `watheeq_app`: a direct delete is refused; a role outside `watheeq_app` gets 42501 on the function; the function on a tenant whose day 29 has not come is refused; on a due tenant it deletes that tenant's events only, and another tenant's and `operator_events` stay; guard: mutation, drop the date check, the not-due test fails / needs: Q6, T4, T6
- [x] T19 Delete a tenant's data - done when: `organization/commands/delete-tenant-data.ts` does the run in the flow, with `TENANT_DATA_TABLES` beside it, a `deleteObjectsWithPrefix` storage helper with the 5 s timeout per call, and the lock-order exception with its reason / test: `test/tenant-deletion-schema.test.ts` fails when a table with a `tenant_id` column or a foreign key to `tenants` is in neither `TENANT_DATA_TABLES` nor the kept list; `delete-tenant-data.test.ts`: after the run no table outside the kept list holds the tenant's ID, no text column holds its people's names, emails, request text, file names, or domain, leaving out the columns classified `company_record` in `ERASURE_COLUMNS` (such as `customer_contacts.email` and `contact_outbox_emails.recipient_email`), which belong to the kept list under "What survives deletion" (the walk helpers of `erasure-leaves-no-trace.test.ts` moved to `test/support/`), no object sits under its prefixes, and a second tenant is untouched; a storage failure leaves every row in place; guard: mutation, drop one table from the list, both tests fail / needs: T18
- [x] T20 Deletion run and alerts - done when: the sweep runs T19 for due tenants, records failures, retries hourly, alerts Owners per the defaults, and queues the certificate; `BACKUP_RETENTION_DAYS` is in config / test: end dates set relative to the database's date, not a pinned app clock (ADR 0016): day 28 nothing; day 29 deletes and the certificate's dates are the run's date and date plus retention (FR-O6.6); a forced failure (storage pointed at a bucket that refuses) alerts every active Owner once in that pass and not a deactivated one, and the retry on day 30 deletes (NFR-O4); `config.test.ts` refuses 26; the sweep does not call `deleteTenantData` before T21 is in (lock-order exception) and does not add `deletion_attempts` itself (the command does) / needs: T19, T21
- [x] T21 Deleted tenants for operators - done when: operator commands on a `deleting` or `deleted` tenant are 409 `invalid_transition`, and the tombstone lists as `deleted` with its dates / test: each operator command on a tombstone is 409 and writes nothing; `test/operator-no-content.test.ts` passes with a deleted tenant in the list / needs: T19
- [x] T22 Phase demo - done when: `test/demo/phase-11.test.ts` runs the exit demo above against a listening server at full password cost, with end dates relative to the database's date (Q6) / test: itself, green in CI / needs: T21
- [x] T23 Docs and pre-deployment list - done when: the roadmap's list gains the backup schedule (no backup kept past `BACKUP_RETENTION_DAYS`, at most 25), `S3_EXPORT_TIMEOUT_MS` checked against the real store, and the export prefix in the bucket's lifecycle; codebase.md gains the read-only gate and describes the `x-when-read-only` contract mark, the deletion lock-order exception, and `TENANT_DATA_TABLES`; operator-design.md and design.md match the code / test: the docs match the code; `pnpm check` passes / needs: T22

## Slices

Each slice is one branch and one PR into `dev`, reviewed as a whole.
Estimates count source files, one test file per command or query, docs, and contracts; lockfiles and `schema.ts` are not counted.

| Slice | Branch | Tasks | Ends in | Changed files (estimate) | Contract change |
|---|---|---|---|---|---|
| A. Plan and contracts | `feat/phase-11a-contracts` | T1, T2 | This plan, ADR 0016 and 0017, both contracts, two handoffs | 10 | `operator.yaml` 0.5.0, `openapi.yaml` 0.20.0, both minor with handoffs |
| B. Database roles | `feat/phase-11b-roles` | T3 to T5 | The whole suite green as the app user; the audit tables refuse it | 19 | none |
| C1. Read-only | `feat/phase-11c1-read-only` | T6 to T8 | A seeded suspended tenant reads but changes nothing and gets no alerts | 25 | `openapi.yaml` 0.21.0 minor with handoff |
| C2. Suspend | `feat/phase-11c2-suspend` | T9, T10 | An operator suspends and resumes; the tenant list shows every state | 16 | 2 operations live; `operator.yaml` 0.6.0 minor with handoff (no contacts) |
| D1. Contacts | `feat/phase-11d1-contacts` | T11, T12 | Contacts recorded and emailed by the sweep | 16 | 1 operation live; `operator.yaml` 0.7.0 minor with handoff (`Tenant.contacts`) |
| D2. End | `feat/phase-11d2-end` | T13, T14 | An Owner ends a tenant; it turns read-only and the reminder goes out | 14 | 2 operations live |
| E1. Export build | `feat/phase-11e1-export` | T15, T16 | A read-only tenant's export is built, stored, and announced | 36 | none |
| E2. Export download | `feat/phase-11e2-download` | T17 | The GC downloads a complete export | 8 | `getTenantExport` live, tenant patch; carries the file-name rule of ADR 0017 into its description |
| F1. Deletion | `feat/phase-11f1-deletion` | T18, T19 | A due tenant's data and files are deleted and proven gone | 16 | none |
| F2. Deletion run | `feat/phase-11f2-run` | T21, T20 | Day 29 deletes without an operator; failures alert Owners; certificate | 15 | none |
| G. Proof | `feat/phase-11g-proof` | T22, T23 | The demo and the docs | 7 | none |

- Slice A carries this plan, so the plan, the contracts, and the ADRs merge together.
- Slice B comes before any lifecycle code because T4 changes the fixture every integration test uses, and a missing grant must show before new tables pile on.
- C1 builds the gate before any command can suspend, so the first suspension already meets a working gate.
- E follows D2, because the export is built for an end date; F needs B for the app role and T6 for the deletion day.

## Endpoints this phase delivers, in order

1. Tenant host: the read-only refusals and `Me.tenant.state` (C1).
2. Operator: `suspendTenant`, `resumeTenant`, the lifecycle fields of `Tenant` (C2).
3. Operator: `setTenantContacts` (D1), `setTenantEndDate`, `cancelTenantEnd` (D2).
4. Tenant host: `getTenantExport` (E).

## Where the two sides will most likely disagree

- Which buttons to hide in a read-only tenant: the frontend may read `permissions` and show actions that are refused.
  Check: the C1 handoff says `allowedActions` and `Me.tenant.state` decide, with an example of each refusal.
- The 409 codes on every changing operation: a client that maps 409 to "someone changed this" shows the wrong message.
  Check: the slice A handoff lists `tenant_suspended` and `tenant_ended` with their bodies.

## Risks

- The suite running as the app user (T4) may expose grants missing on sequences, functions, or advisory paths in many tests at once; T3's catalogue walk and running the full suite twice are the check, and B is its own slice for that reason.
- A managed Postgres may refuse `CREATE ROLE` to the migration owner (Q5); trigger to switch to Q5 (b) at the first deploy.
- The database-clock guard (Q6) makes deletion tests and the demo depend on the real date; tests compute end dates from the database's date.
  The demo starts its server once, pinned to the database's `now()` read in `beforeAll`, sets the end date to the database's Riyadh date, and reaches day 22 and day 29 by moving the end date back as the table owner and calling the sweep's pass, never by restarting the server.
- The deletion lock-order exception is safe only while the gate refuses every session from day 29 and deletion runs inside the sweep; a later caller of `deleteTenantData` outside the sweep breaks that, and the exception's reason names both conditions.
- An export build of a large tenant blocks the sweep's other steps for its length; the pass logs the build time, trigger to move exports to their own loop: a build longer than 30 seconds.
- A deletion run of a large tenant blocks the sweep's other steps for its length in the same way; the pass logs the run time and warns over 30 seconds, trigger to move deletion to its own loop: a run longer than 30 seconds.
- The export file is a second copy of request content; it must never be reachable from the operator host, and T17's test and the operator content walk prove the link is tenant-only.
- The certificate's backup date is a promise kept by infrastructure that does not exist yet; T23 puts the schedule on the pre-deployment list, and the date is only as true as that schedule.
- The ZIP writer (Q4) is the first new runtime dependency since the stack ADR; if Q4 picks (b), T15 grows by the ZIP64 edge cases and its own reader.

## Deferred hardening (each with the trigger that brings it back)

- Ordering suspension against in-flight commands (Q1 (b)): trigger, billing or a contract needs nothing written after the suspension instant.
- A tenant-wide clock pause during suspension (Q2 (b)): trigger, a GC disputes breach figures from a suspension.
- An e2e profile operator and a suspended tenant: trigger, the frontend answers #69 or asks for the read-only banner.
- An index on `tenants (ends_on)` for the sweep's due lists: trigger, either list shows up as slow.
- Exports in their own loop: trigger, a build longer than 30 seconds. This trigger is expected to fire at the pilot: the build runs inside the sweep pass, so Q3's scenario of 6 GB of files would stall escalations and outboxes for minutes (one tenant per pass, and a retry every 1 to 60 minutes while it fails).
- Deletion in its own loop: trigger, a run longer than 30 seconds (the pass logs the run's time and warns over `DELETION_SLOW_MS` = 30 000; one tenant per pass, so a tenant with many files stalls the other steps for its length).
- The deletion reminder step (`queueDeletionReminders`) re-attempts one insert per contact of every tenant in days 22 to 28 on every pass, and the outbox key refuses each repeat (T14): exclude contacts that already have a reminder queued in the read, trigger, more than 1 second spent in that step in one pass.
- The export notice step (`queueExportNotices`) re-attempts one insert per contact of every ready export on every pass of the read-only window, and the outbox key refuses each repeat: exclude contacts that already have a notice in the read when the contact count makes the pass slow (the same trigger as the reminder's).
- Stream `record-of-changes.json` and each `request.json` as newline-delimited JSON, with a new `formatVersion`, instead of building them in memory (E1): trigger, a tenant with a million events or one request with a very long thread.
- A larger part size in the ZIP upload (E1): one archive tops out near 48 GiB at 5 MiB parts and the store's 10,000 parts; trigger, a tenant with more than 40 GiB of files.
- An alert to an Owner after N failed export builds (E1, T16): trigger, the first real export that fails twice.
- List the prefix again after the deletion commit and remove what an upload in flight at midnight of day 29 left (F1, T19): trigger, the first orphan object found under a deleted tenant's prefix.
- Done in phase 12 (B5): delete the stored archive when an end is cancelled (E1 review): the trigger was that the bucket lifecycle rule of the pre-deployment list was not in place and archives of cancelled ends piled up.
- Raise the limit of one tenant deleted per pass (T20): trigger, a backlog of due tenants that drains too slowly at one per 60 seconds.
- Write each failed hourly deletion retry to the operator record, or trim it (F2 review): trigger, an Owner asks to see every attempt; today the count is in `tenants.deletion_attempts`.

## Notes for the retro

- T2: no guard added or changed (contract and code list only), so no mutation check.
  Added beyond the plan's list, because the contracts needed them: operator `ProblemCode` also lists `tenant_suspended` and `tenant_ended` (the invite resend and change refuse a tenant that cannot accept); operator `FieldErrorCode` gains `too_few` and `too_many` (the contacts list size); operator `renameTenant` gains a 409 for a deleting or deleted tenant; `getTenantExport` is `GET /tenant-export` and answers 403 to a caller without `tenant.export`; the closed `Permission` enum gains `tenant.export`, given to the GC.
  The handoff issue drafts are in the session scratchpad until the owner has reviewed T2.
- T3: guard mutation, the append-only grants of migration 0037.
  Removed: `REVOKE UPDATE, DELETE ON audit_events, operator_events` changed to revoke `UPDATE` only, so the app could delete.
  Caller: `test/database-roles.test.ts`, the catalogue walk "gives every table select, insert, update, and delete, and the record of changes only select and insert" failed; restored after.
  The member's own delete test did not fail under this mutation, because the append-only trigger also raises 42501; the walk is what proves the grant, the trigger is the second line.
  Deviation: the group role `watheeq_app` and the login `watheeq_member` are created by `compose/init-roles.sql` on a fresh server (the migration creates the group only if missing); an existing dev database needs `pnpm infra:reset`, or the two `CREATE ROLE` lines run by hand.
  The e2e profile creates the member; T4 moved its app and setup to the member.
  `MIGRATION_DATABASE_URL` is read by `loadMigrationConfig`, not `loadConfig`, so the running app never has it; it is required with no fallback to `DATABASE_URL`.
- T3 review fixes: three guards in migration 0037, each with a mutation result.
  `REVOKE ALL ON schema_migrations`: removed, the walk test failed (the migration record must hold no privilege).
  The app never reads it at run time: only `migrate.ts`, which connects as the owner, uses it, and the full suite runs as the member.
  `ALTER DEFAULT PRIVILEGES ... GRANT EXECUTE ON FUNCTIONS`: both lines removed, the later-function test failed (`proacl` lacks `watheeq_app=X`).
  The old check proved nothing, since every role may run a new function by default and `uuidv7()` is a built-in; it was replaced by an ACL check and an outside role.
  `ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`: removed, the same test failed (the outside role could run the function).
  Existing dev databases need `pnpm infra:reset`, because `init-roles.sql` runs only on an empty volume.
- T4: no guard added or changed, so no mutation check; T3's walk and the audit tables' refusals now run on every test as the member.
  No grant was missing: the suite passed as `watheeq_member` with migration 0037 unchanged.
  Owner connections (`ownerUrl`, `ownerDb`) are used only where a member cannot do DDL: `clearOperators` (lifts the `operator_events` trigger), `migrate.test.ts` and the 0034 backfill test (build databases from `template0`), `isolation.ts` (CREATE TABLE in the public schema), the four tests that add a failing trigger (`sweep.test.ts`, `fire-escalations.test.ts`, `move-request-stage.test.ts`, `send-back-request.test.ts`), the outbox tests that rename a table (`send-due-operator-emails.test.ts`), and the owner client in `database-roles.test.ts`.
  CI needed no change: both jobs start compose stacks that run `compose/init-roles.sql`, and `.env.example`, which CI copies, names the member in `DATABASE_URL` and the owner in `MIGRATION_DATABASE_URL`.
  Correction found in review: it first named the member in both, so the note was false until `test/env-example.test.ts` (which failed before the fix) pinned the two logins apart.
- T5: docs only, no guard, so no mutation check; the roadmap item became the concrete steps, and codebase.md section 6 names both URLs and points to section 7 for the migration step.
  No doc besides the roadmap and phase history said the app runs as the owner or superuser (design.md, operator-design.md and docs/codebase.md already describe the member; there is no README).
- T6 (correction found at T7): migration 0038 holds `customer_contacts` as well; migration 0039 is the contact outbox only.
- T7: guards, each removed alone with `test/tenant-read-only.test.ts` run before and after (25 tests; the file passes whole when restored).
  Gate state check, `src/organization/read-only-gate.ts` (both `throw` lines removed): 6 failed (the refuse-every-change walk for suspended and for ended, the requester's new request, the both-states case, the resumed-tenant case; the contract walk reads 404 and 422 where 409 is due).
  Day-29 session refusal, `src/auth/session.ts` (`access === 'closed'` removed): 2 failed (the day 28/29 case and "refuses a session at day 29 without touching it"); the first run of this mutation passed 25 of 25 because the day 29 case read `GET /me`, which answers 401 for a closed tenant itself, so that case now reads `GET /service-types`, and the touch case reads the session row by its own hash (it first read the latest row, which a tie of two sessions at one instant could be another's).
  Sign-in refusal, `src/auth/commands/login.ts` (closed check removed): 1 failed (the day 28/29 case).
  Sign-up silent no-op, `src/auth/commands/signup.ts` (`isOpen` before the transaction removed): 2 failed (the sign-up case for suspended and for ended).
  Email verification refusal, `src/auth/commands/verify-email.ts` (`requireOpenTenant` removed): 2 failed.
  Invitation refusal, `src/auth/commands/accept-invite.ts` (`requireOpenTenant` removed): 2 failed.
  Resend sends nothing, `src/auth/commands/resend-verification.ts` (tenant check removed): 4 failed (the resend case and the verify case, whose link the resend replaced).
- T8: guards, each removed alone with `src/sweep/quiet-tenants.test.ts` (6 tests) run before and after.
  Listing skip, `quiet.has` in `listEscalationCandidates`: 6 failed (the four states, the late-suspension case, and the email case through leftover rows).
  Check under the lock in `fireEscalations` (the `findTenantAccess` line): 2 failed (the suspension-after-listing case, and the email case through leftover rows).
  Quiet filter in `selectDueEmailIds` (`quietTenantIds.length > 0` branch off): 1 failed (the held-email case).
  `reset_password` removed from `SENT_WHILE_QUIET`: 1 failed (the reset was held).
  The plan named the account templates `password_reset` and `verify_email`; the real names are `reset_password` and `verify_email`; review added `account_exists` (sign-in help, FR-O5.2), so three are sent while quiet.
  Empty `allowedActions`, `src/requests/request-detail.ts` (`readOnly` forced false): 2 failed.
- T7 review fix, the holder-tenant checks inside `signup` (`signupOnce`), for an address that sits in another tenant than its domain's: `test/tenant-read-only.test.ts` "an address that moved from a suspended tenant to an open one" builds it with the real commands (tenant B holds a prepared, a pending, and an active account; `removeEmailDomain` by B, `addEmailDomain` by A, B suspended), one case per account, each answers 202 and leaves the snapshot unchanged (28 tests).
  Each `isOpen` line removed alone: the prepared-or-invited line (`isOpen(tx, holder, at)`), 1 failed (the prepared case); the pending line (`isOpen(tx, pending.tenantId, at)`), 1 failed (the pending case); the existing-account line (`isOpen(tx, existing.tenantId, at)`), 1 failed (the active case).
  T8 review fix: the plan's scenario as written, `src/sweep/quiet-tenants.test.ts` "alerts no one at 70% during a suspension, then alerts the GC once it is resumed" (7 tests): a pinned instant past 70% and before 100% of the 8 working hour notice (Sunday 16:00 Riyadh), the listing is empty while suspended, and after the resume the pass records `notice_at_risk` and the GC gets that one in-app alert and no email.
  `quiet.has` removed in `listEscalationCandidates` with the file run: 5 failed (the four states and the new case).
  `account_exists` removed from `SENT_WHILE_QUIET` with the file run: 1 failed (the held-email case, which now queues and sends a reset and a sign-in help email).
  A `beforeEach` now resumes the tenant, clears its dates, rows, and caught mail; the file passed 4 of 4 runs with `--sequence.shuffle`.
  Beyond the plan: `allowedMoveTargets`, `allowedCloseOutcomes`, and `allowedEditServiceTypes` are empty with `allowedActions` (their comments say they are empty whenever the action is not offered); `Me` is null (401) for a closed tenant; an invite or verification link of a closed tenant answers `token_invalid`.
  Cost per request: none extra for the gate; the session lookup joins `tenants` by primary key and probes the one-open-suspension index (`EXISTS`), in the query that already ran. `GET /requests/{id}` and the sign-in each run one more single-row read of the same facts.
- Flake sighting, 2026-12-22 (T7, one full run under no other load): `test/demo/phase-6.test.ts` "one contract_review alerts its handler at 70%..." failed with `EADDRINUSE` on a port `test/support/demo-server.ts` had picked free a moment before; the next full run did not repeat it.
  Cause read from the log, not fixed here: a free port is chosen, then the server is spawned, so two demo files starting together can pick the same one. Trigger to fix: a second sighting.
- Flake sighting, 2026-12-23 (second, so the trigger above fired; one full `pnpm check` with a load average of 14.6 from other work): `test/demo/phase-4.test.ts` "a question on day 2 and its answer on day 5 move the deadline by exactly the paused working time" failed with the same `EADDRINUSE` from `startDemoServer`.
  Fix: `startDemoServer` now picks a new port and starts again (up to 3 tries) when the server exits with `EADDRINUSE`, and fails at once on any other exit. No test of its own: the collision cannot be forced without a second process taking the port in the gap.
- Flake, `src/auth/routes.test.ts` "answers a registered and an unknown email identically (FR-8.2)" (sightings on F1 and on the slice G commit that only added the demo): the test compared the whole header set of two replies, and Node's `date` header changes once a second, so two replies a second apart differed in `date` alone. Not a product leak: no other header or the body differed.
  Fix: the comparison drops `date` only (`withoutDate`, with a comment) and still compares every other header and the body. A new test in the same file waits 1.1 s between the two replies so the dates differ; with the old whole-header comparison it failed on `date`, with the fix it passes, and 40 loops of the file's reset tests passed. No other test compares whole header sets of two replies.
- T9: guards, each removed alone and restored; the files named are run before and after.
  Tenant row lock, `findTenantRowForUpdate` in `changeTenantSuspension` (replaced by a plain read): `suspend-tenant.test.ts` 1 failed (two suspends at once, which then left two open rows or a 500 from the partial index).
  `lockOperatorCaller` in `changeTenantSuspension` (line removed): 2 failed (the caller deactivated, and the caller moved to Support, while the suspend waits).
  `requireTenantCanAcceptInvite` in `resendTenantAdminInvite` (line removed): 6 failed in `resend-tenant-admin-invite.test.ts` (five states: suspended, read-only, suspended and ended, deleting, deleted; and the wait for a suspension in flight).
  The same in `changeTenantAdminInvite`: 6 failed in `change-tenant-admin-invite.test.ts`, the same six.
  `lockTenantRowShared` in `requireTenantCanAcceptInvite` (plain read instead): 2 failed, one "waits for a suspension in flight" in each invite file.
  Beyond the plan: a new operator permission `manage_tenant_account` (Owner, Billing) in `core/operator-permissions.ts`, since no existing one fits (`manage_tenants` is Owner and Support); contacts (T11) will reuse it.
  The two invite commands refuse a deleting or deleted tenant with 409 `invalid_transition` as the contract says, not only the two codes the plan names; the check sits before the account is read, so a tenant with no invited account that is also suspended answers 409 and not 404.
  The invite commands take the tenant row `FOR SHARE` after the operator row and before the user row (lock order tenant, then users, kept), so a suspension in flight finishes before they judge.
  The Tenant reply of `suspendTenant` and `resumeTenant` still shows `ready` or `setting_up` until T10 adds the derived state; `Me.tenant.state` already shows `suspended`.
  Contract: `operator.yaml` 0.5.1 (patch, two operations live) was the version at T9; this branch ships `operator.yaml` 0.6.0 (T10), so 0.5.1 is never handed off on its own.
  T9 review fix, `resume-tenant.test.ts` (7 tests, 2 added: two resumes at once write one event pair; a caller deactivated or demoted while the resume waits is refused), each guard removed on the resume path only (`change === 'resume'`), 5 runs each:
  `findTenantRowForUpdate` replaced by an unlocked read for a resume: the race test failed 5 of 5 runs, the other 6 passed.
  `lockOperatorCaller` skipped for a resume: the deactivated and the demoted tests both failed, 5 of 5 runs; the race test still passed, as the lock under test is the tenant row's.
  T9 review fix, the invite races: "waits for a suspension in flight" in both invite test files now runs the real `suspendTenant` (`suspendInFlight` in `test/support/tenant-lifecycle.ts`): a held transaction inserts an open suspension row without locking the tenant, so the suspend locks the tenant row and waits on the one-open-suspension index; the invite command is started, and the test waits for two blocked sessions, rolls the held transaction back, and expects 409 `tenant_suspended`.
  `requireTenantCanAcceptInvite` in `resendTenantAdminInvite` replaced by the same four checks as an inline `findTenantAccess` read with no lock: 1 failed (the race test), 19 passed, 5 of 5 runs.
  The same in `changeTenantAdminInvite`: 1 failed (the race test), 23 passed, 5 of 5 runs.
  Lock order (`test/lock-order.test.ts`, extended with a `tenant` kind and the rule tenant before user): a user row lock (`forShare` on `users`) added before `findTenantRowForUpdate` in `changeTenantSuspension` made the order test fail 1 of 1 run, naming `changeTenantSuspension`, `suspendTenant`, and `resumeTenant`; restored. The test now also asserts it saw tenant locks in the five commands that take one. It cannot see the operator row (`operators` is not one of its kinds).
- T10: guard, removed alone and restored.
  A page of tenants costs 6 queries however many it holds: the page's own query and five batch reads (domains, user counts, tenants with a GC, Watheeq admins, open suspensions); `tenant-view.test.ts` pins the 6.
  `suspendedSince` is the start of the open suspension and is not null only for a suspended tenant: an ended tenant (`read_only`, `deleting`, `deleted`) can still have one open, and the contract says so.
  Decision, 2026-12-23: contacts stay out of 0.6.0 and `Tenant.contacts` ships with T11 as `operator.yaml` 0.7.0 (minor, handoff). This is a default taken during the build, following the reviewer's recommendation; the owner has not decided it and can overrule it (then 0.6.0 gains `contacts` and T10's handoff waits for T11).
  The query-count test (`tenant-view.test.ts`, now counting in `transformResult`, 5 tenants, a page of 1 against a page of 5) with `findOpenSuspensionsOf` called once per tenant in `buildTenantViews`: 1 failed (10 queries for the page of 5, 6 for the page of 1), 3 of 3 runs; restored.
- T11: guards, each removed alone and restored; `src/organization/commands/set-tenant-contacts.test.ts` (26 tests) run before and after.
  `requireOperatorPermission` at the top of `setTenantContacts`: 1 failed (the Support caller refused before any row is read; the other Support test still passes, because `lockOperatorCaller` judges the role again from the row, so the role is checked twice).
  `lockOperatorCaller`: 2 failed (the caller deactivated, and the caller moved to Support, while the set waits).
  `findTenantRowForUpdate` (a plain read instead): 1 failed (two sets at once; without the lock one hits the unique key on the same address).
  Lower bound of 1 (`list.length < MIN_CONTACTS` removed): 1 failed (the empty list). Upper bound of 5: 1 failed (six contacts).
  Address and name check (`parseOperatorInput` result ignored): 4 failed (no domain, a space, empty name, blank name).
  Duplicate address check: 1 failed. Closed (deleting, deleted) check: 2 failed. No-change early return removed: 1 failed.
  Decisions the plan did not settle: a suspended or read-only tenant accepts a new list (only deleting and deleted are 409 `invalid_transition`, as `operator.yaml` already said), so a wrong address can be fixed before a notice goes out; the same list in the same order is 200 and writes nothing (phase 10's no-change rule), and the same contacts in another order is a change.
  The list is replaced by delete and insert, each contact its own insert so the IDs, which order the list, follow it. T12's outbox must not hold a foreign key to `customer_contacts.id` that blocks this, or T12 changes the replace to keep the rows whose address stays.
  `tenant.contacts_set` carries `{ count }` as a number in the operator record only; `TenantEvent.data` now allows numbers. A contact's name and address are in neither record, pinned by a test that searches both.
  Contract: `operator.yaml` 0.7.0 (minor): `setTenantContacts` live (no `x-status`), `Tenant.contacts` (required, an array of `{ name, email, locale }`, at most 5, empty until set) and the `CustomerContact` schema. The 0.5.0 text is kept; added sentences say suspended and read-only tenants accept the list, the same list again is 200 with nothing written, and the reply keeps the order sent.
  `listTenants` now costs 7 queries a page (the contacts read joins the batch); `tenant-view.test.ts` pins 7. T13 reads the list with `findCustomerContactsOf(db, [tenantId])` in `organization/queries.ts`.
  The erasure walk needed no change: migration 0038's `customer_contacts.name` and `.email` were already classified `company_record` at T6, and `locale` and `created_at` are not text columns.
- T12: guards, each removed alone and restored; `src/sweep/send-due-contact-emails.test.ts` (8 tests) and `contact-email-templates.test.ts` (6) run before and after.
  Isolation, the try around `sendContactEmail` in the sweep (removed): 1 failed (a throwing contact send stopped the tenant email).
  Isolation, the try around `findDueContactEmails` (rethrown): 1 failed (the contact table unreadable stopped the tenant emails).
  Retry, `markContactEmailRetry` (made a no-op): 2 failed (the retry case and the give-up case, which never reached 8). Give-up, `markContactEmailFailed` (no-op): 1 failed.
  No content (NFR-2), a link and a request count added to two templates: 1 failed (the test strips the tenant name and dates and expects no digit, no address, no link).
  Queue once, `onConflict ... doNothing` removed: 1 failed.
  Decision: the outbox row holds the contact's address and language, not `contact_id`, and no foreign key to `customer_contacts`; `setTenantContacts` stays a delete and insert, and a queued email still goes to the address it was queued for (a test replaces the list after queuing).
  The tenant's name and the dates are read when the email is sent from `tenants`, which stays as the tombstone, so the row holds no text but the address.
  The address is `company_record` in `ERASURE_COLUMNS` like the list; sent and failed rows keep it for 30 days after `sent_at` or the last attempt, then the sweep's clean-up (`purgeContactEmails`) deletes them (slice D1 review).
  Unique key is `(tenant_id, template, ends_on, recipient_email)`: the plan's three columns would have allowed one contact per notice.
  Contact emails are not held for quiet tenants (the export notice goes to a read-only tenant). Sent after the operator emails, in their own try, with `deliverEmail`'s retries (not copied).
  Dates are `YYYY-MM-DD` in Riyadh; the deletion date is `deletesOnOf(ends_on)`, day 29; a certificate queued before the tenant is deleted is marked failed with `not_deleted` (slice D1 review, see Defaults taken).
  `queueContactEmail` is the one writer (idempotent, returns whether it wrote); T14, T16 and T20 call it.
  Subjects: export ready "Your data export is ready - <tenant> - Watheeq" / "تصدير بياناتك جاهز - <tenant> - وثيق"; reminder "Your data is deleted on <date> - <tenant> - Watheeq" / "تُحذف بياناتك في <date> - <tenant> - وثيق"; certificate "Deletion certificate - <tenant> - Watheeq" / "شهادة الحذف - <tenant> - وثيق".
- T12 review fixes (slice D1), guards removed alone and restored:
  `not_deleted` in `sendContactEmail` (made a throw again): `send-due-contact-emails.test.ts` 1 failed of 10 (the certificate-before-deletion case), 1 run.
  `end_changed` (check replaced by `false`): 1 failed (the cleared-then-moved case), 1 run.
  Retention, the cutoff in `deleteOldContactEmails` moved back 400 days: 2 failed (`purge-contact-emails.test.ts` and the sweep case), 1 run.
  `purgeContactEmails` removed from the sweep's clean-up list: 2 failed (the sweep case, and "tenant emails are still sent", which now also expects the purge's logged failure), 1 run.
  `status <> 'pending'` removed from the delete: 1 failed (the pending row of the unit test), 1 run.
  Field paths: `setTenantContacts` now emits `contacts.<n>.<field>`, like `toFieldErrors`; `operator.yaml` says `contacts.n.email`; a route test pins that a schema failure and a command failure on one list share the format (a format fix, no guard).
  The day-29 rule has one home, `deletesOnOf` in `tenant-lifecycle.ts`, and day 28 `readOnlyUntilOf`; the sender holds no constant.
  Templates: the export notice says "through <readOnlyUntil>" and "حتى نهاية يوم <readOnlyUntil>"; the Arabic reminder reads "تُحذف بيانات X من وثيق بتاريخ DATE".
  The 0039 header comment was edited in place (the migration is not on `dev` yet; a local database that applied it refuses the new checksum, so `pnpm infra:reset` it).
  Docs: `setTenantContacts` is in codebase.md's tenant row lock list; `OperatorEvent.data` allows counts; operator-design.md lists the outbox as built.
- T13 (planned note): `cancelTenantEnd` needs nothing extra for pending contact emails: `sendContactEmail` marks a row failed with `end_changed` when its end date is no longer the tenant's, so the sender drops them.
- T13: guards, each removed alone and restored; `set-tenant-end-date.test.ts` and `cancel-tenant-end.test.ts` (34 tests together) run before and after, 1 run each unless a count is given.
  Owner-only role, `manage_tenant_end` also given to Billing in `operator-permissions.ts`: 2 failed (Billing refused 403 in each command file; the unit table `operator-permissions.test.ts` has its own cells, not run in this mutation).
  Past date and over 2 years (`endsOn` check replaced by `false`): 3 failed (the two 422 cases and the Riyadh-midnight case).
  No contact (check replaced by `false`): 1 failed. Cancel on day 29 (`'closed'` check changed): 3 failed (day 29, day 30, deleted).
  Tenant row lock, `findTenantRowForUpdate` replaced by a plain read, 5 runs each: `setTenantEndDate` 2 failed 5 of 5 (the real race of two Owners setting the same date at once, and the in-flight case); `cancelTenantEnd` 1 failed 5 of 5 (the in-flight case only).
  Review fix, the cancel lock: the stand-in "waits on another in flight" test is removed (the real race covers the same property) and `cancel-tenant-end.test.ts` has "records one cancel when two Owners cancel at once" (both Owners' operator rows held, two real `cancelTenantEnd` calls, one `tenant.end_cancelled` in each record). Mutation in `cancel-tenant-end.ts` only, `findTenantRowForUpdate` replaced by a plain read, 5 runs: that test failed 5 of 5, the other 13 passed. The set-versus-cancel race test ("keeps the stored date equal to the last event when a set races a cancel") passed under the mutation in all 5 runs, as the set holds the lock itself; it stays as a consistency check and is not counted as a guard proof.
  Review fix, the permission at each caller: the first run of this mutation (`'manage_tenant_account'` in `set-tenant-end-date.ts` only, then `cancel-tenant-end.ts` only) failed no test, 0 of 22 and 0 of 14: Billing also holds `manage_tenant_account`, and `lockOperatorCaller` re-checks `manage_tenant_end`, so the 403 outcome was the same. Added in each file "refuses Billing and Support with 403 before any database use", with a database that throws on any use (set also sends a past date, so the 403 must come before the 422). Same mutation, 1 run each: set 1 failed (Billing) of 24, cancel 1 failed (Billing) of 16. Both restored.
  Review fix, "two sets race": the old "records a true chain" claim for the set lock is the real same-date race, not the different-dates test; that test (two sets of different dates, stored date equals last event) did not fail with the lock removed, so it is renamed as a consistency check and is not a guard proof.
  `lockOperatorCaller` removed: set 2 failed in 5 of 5 runs (deactivated, demoted); cancel 2 failed in 1 run.
  The set's in-flight case holds the tenant row with a stand-in transaction (it can reach no state a command cannot: an uncommitted end date); the set lock also has a test with two real commands, and so has the cancel lock (see the review fix below).
  Decisions (taken in away mode, see Defaults taken): a set on a read-only tenant is 409 `invalid_transition` for a different date, and the same date is 200 with nothing written (review fix: it first refused the same date too, against the contract; the order is closed 409, same date, read-only 409; the test "answers the same date again on day 1" failed with 409 before the fix and passes after); refusals come in the order 403, 422, 404, 409; "today", the 2-year limit and the state all come from one `now()` read at the start; permission `manage_tenant_end` (Owner only) added beside `manage_tenant_account`.
  Contract: `operator.yaml` 0.7.1 (patch): `x-status: planned` removed from `setTenantEndDate` and `cancelTenantEnd`, and the sentence about planned operations; no planned operation is left, and `test/operator-no-content.test.ts` now expects none.
  Review fix, contract: `operator.yaml` 0.7.2 (patch, unmerged 0.7.1 text reworded): the refusal order is written in both operations (set 403, 422, 404, 409 with a schema-breaking body 422 first; cancel 403, 404, 409), checked against the code (the permission, then the date check, then in the transaction the operator lock, the tenant 404, then the closed 409, the same date, the read-only 409, and the contact 409), and the same-date sentence now says it holds while read-only but not once deleting or deleted. No code differed from the order.
  Review fix, the invite races against a real end: `endInFlight` in `test/support/tenant-lifecycle.ts` starts the real `setTenantEndDate(today)` and pauses it, through a Kysely plugin on that call's connection, before its first audit insert, so it holds the tenant row after writing the date (a held transaction cannot block the set after its locks). One new test in each of `resend-tenant-admin-invite.test.ts` and `change-tenant-admin-invite.test.ts`: the command waits (1 blocked session), the set commits, the command is 409 `tenant_ended` and writes nothing. Mutation in `requireTenantCanAcceptInvite` (`tenant-access.ts`, shared by both commands), `lockTenantRowShared` replaced by a plain read, 1 run: 4 failed of 46 (the suspension and the end test in each file), restored.
- T14: `queueDeletionReminders` (`notifications/commands`), run by the sweep before the contact sender in its own try. The day rule is `reminderDueEndDates(today)` in `tenant-lifecycle.ts` (end dates now on day 22 to 28); one read per pass (`findReminderRecipients`, tenants joined to contacts, pinned by a test that counts selects), then one idempotent `queueContactEmail` per contact. A cancelled end has no date and matches nothing; a deleted tenant is skipped. Deferred hardening: every pass in days 22 to 28 re-attempts each insert and the key refuses it; exclude queued rows in the read when the contact count makes that slow.
- T14: guards, each removed alone and restored; `queue-deletion-reminders.test.ts` (8) and `tenant-lifecycle.test.ts` run before and after, 1 run each.
  `ON CONFLICT` of the unique key dropped (`insertContactOutboxEmail`): 3 failed (the second pass, the contact added later, the select count).
  Window narrowed to day 22 only (`reminderDueEndDates` from): 3 failed (the unit table, the day 28 case, the added contact).
  `deleted_at is null` removed: 2 failed. Reminder step without its own try: 1 failed (the contact sender case). End date of the key replaced by a constant: 2 failed (second pass, new end date).
- T16 (built as the sweep option, see Defaults taken): when a read-only tenant's contacts change after the export notice was sent, the sweep queues `tenant_export_ready` for the new addresses; the unique key per tenant, template, end date, and address makes that safe to repeat.
- T19 (to build): the plan already keeps `customer_contacts` and `contact_outbox_emails` out of the deletion ("What survives deletion"), so the question whether the contact rows are deleted with the tenant is answered: kept.
  The criterion's text walk skips `company_record` columns for that reason; the sweep's 30-day clean-up, not the deletion run, removes sent and failed outbox rows.
- T19: `deleteTenantData` (`organization/commands/delete-tenant-data.ts`), `deleteObjectsWithPrefix` (`platform/storage/delete-prefix.ts`), `TENANT_DATA_TABLES` beside the command and the kept list in `test/support/tenant-kept-tables.ts`.
  Steps: (1) read the tenant's deletion facts (404 unknown; deleted returns the stored dates and does nothing, not even a store call; not due on the database's Riyadh date is 409 `invalid_transition` before anything is touched); (2) delete the objects under `attachments/<tenantId>/` and `exports/<tenantId>/`, outside any transaction, 5 s per call; (3) one transaction: lock the tenant row `FOR NO KEY UPDATE`, read the deletion again, clear `tenants.watheeq_admin_id`, delete the rate-limit rows (`login_failures`, `verification_resends`) of its users' addresses and of any address on its domains, delete `TENANT_DATA_TABLES` in order (`audit_events` through `delete_tenant_audit_events`), set `deleted_at` and `backups_expire_on`, write `tenant.deleted` `{ deletedOn, backupsExpireOn }` to the operator record with no operator. A failure in step 2 leaves every row; a failure in step 3 rolls it all back and the retry finds the files already gone.
  Result: `{ deleted, deletedOn, backupsExpireOn }`; a second run returns the stored dates with `deleted: false`. The caller passes `{ backupRetentionDays }` (T20 reads `BACKUP_RETENTION_DAYS`; the config key lands there). `deletedOn` is the Riyadh date of the app's clock when the run commits.
  `TENANT_DATA_TABLES` (children first): clock_pauses, escalations, notifications, outbox_emails, attachments, messages, requests, section_members, sections, erasure_decisions, requester_lookups, invitations, email_verifications, password_resets, sessions, role_grants, audit_events, users, calendar_days, working_calendars, sla_policies, request_counters, email_domains, tenant_exports. Kept (`TENANT_KEPT_TABLES`, in the test support, because `test/operator-record-writer.test.ts` allows no file of `src/` but three to name the operator record's table, and the run never touches the kept tables): tenants (tombstone), customer_contacts, contact_outbox_emails, tenant_suspensions, operator_events.
  Prefixes were read from the code, not guessed: uploads are stored at `randomKey('attachments/<tenantId>')` (`upload-attachment.ts`) and the export at `exports/<tenantId>/<endsOn>/export.zip` (`build-tenant-export.ts`); `putStream` is the only writer to the store.
  Decisions taken: (a) the lock-order exception is written in the command's comment and in codebase.md section 7, and NOT in `test/lock-order.test.ts` `EXCEPTIONS`, because that test reads explicit row locks and the run takes none on users or requests, so an entry matches no violation and fails the test's stale-exception check (a deviation from the Flows text); (b) the command's due check reads the database's `tenant_deletion_due(ends_on, now())`, the clock the audit function checks, so the two cannot disagree; (c) the due check is not repeated under the lock (day 29 cannot be undone: set and cancel refuse a closed tenant, and the audit function checks again); (d) rate-limit rows are matched by the lowercase address of the tenant's users and by `%@<domain>` for each of its domains, since an address typed on its domain with no account would otherwise leave the domain in a text column; (e) the deletion marks (`deletion_attempts`, `deletion_failed_at`, `deletion_next_at`) are left to T20; (f) `deleteObjectsWithPrefix` refuses a prefix not ending in `/`.
  Not covered, with triggers: an unfinished multipart upload under a prefix is not an object and is not removed (`putStream` aborts its own on failure; trigger: the store's lifecycle rule in T23 should abort incomplete uploads); an upload that started before midnight of day 29 could put an object after the prefix delete (the session hook closes the tenant at 00:00, so the window is an upload in flight at that second; trigger: the first orphan found under a deleted tenant's prefix, then list the prefix again after the commit).
  Guards, each removed alone and restored, running `delete-tenant-data.test.ts` (9) with `test/tenant-deletion-schema.test.ts` (2), 1 run each, baseline 11 of 11:
  Due check before the store, `!before.due` (command): 2 failed (the not-yet-due case, which found its files gone; and the no-end-date case). The same check under the lock was removed as unreachable (no test can fail it) and is not a guard.
  Deleted check under the lock, `locked.deleted_at` (command): 1 failed (two runs at once). Tenant row lock, `findTenantRowForUpdate` (command): 1 failed (two runs at once).
  Deleted shortcut before the store, `before.deleted_at` (command): 1 failed (second run, whose store throws on any call; the first version of that test passed under this mutation).
  `clearWatheeqAdmin`: 6 failed (the foreign key from the tombstone to users). Rate limit rows removed entirely: 3 failed; the domain clause only: 3 failed; the address clause only: 3 failed (a person outside the domains, found by the second login failure row).
  Drop one table from `TENANT_DATA_TABLES`: `request_counters` 2 failed (the schema test and the no-trace test), `sessions` 7 failed, `audit_events` 7 failed (both tests of the task fail in each).
  `audit_events` through a direct delete: 6 failed (42501, the member has no right). Tenant filter of `deleteTenantRowsOf` removed: 6 failed.
  Store after the rows (moved after the commit): 1 failed (the store failure case, whose rows were gone). One prefix only (`exports/` dropped): 2 failed (the no-trace case, the store failure case). The first version of the order mutation put the store call inside the transaction and passed, since a throw rolls back; the real swap is the one counted.
  `deleteObjectsWithPrefix` guards (`delete-prefix.test.ts`, 8 tests), each removed alone: the trailing slash check 4 failed; `abortSignal` per call 1 failed; the refused-keys check 1 failed (a stub store that answers 200 with an Error in the body).
  Moved to `test/support/column-walk.ts`: `textColumns` and `columnsHolding` (now with an optional `skip`), used by `erasure-leaves-no-trace.test.ts` and the deletion test.
- Real-looking names and domains from older work, left as they are on `dev` (slice D1 review only replaced its own): `nakheel.sa` and `Layla Al-Otaibi` in `contracts/operator.yaml` (createTenant and Tenant-Admin invite examples, the `OperatorEvent.data` example), `src/organization/operator-routes.test.ts`, `src/organization/commands/create-tenant.test.ts`, `test/demo/phase-10.test.ts`; `walk.sa` in `test/operator-no-content.test.ts` and `role-table.sa` in `test/operator-permissions.test.ts` (their createTenant and invite rows).
- T15: guard mutations in the ZIP writer (`src/platform/archive/zip.ts`, tests in `zip.test.ts`).
  Removed: the abort in `putStream`'s catch (`upload.ts`), changed to never run; caller `putZip` with an entry that fails after 8 MiB; the test "aborts the multipart upload when an entry fails partway, leaving no object and no part" failed (an open upload stayed listed); restored after.
  Removed: `feed().catch(fail)` in `zipChunks` (a failure of the entries list); the test "fails the stream when the entries list throws" failed (it hung to the 5 s limit); restored after.
  The first version of the abort test passed under the mutation: the error destroyed the output before 5 MiB reached `putStream`, so no upload had started; the entry now waits 100 ms before failing.
  A failing `content()` is also caught by yazl's own error event, so the test "fails the stream when an entry cannot be opened" does not prove `feed().catch(fail)`; the list test does.
  The 4 GiB test takes about 8 s, all of it yazl's JS CRC-32 over 4 GiB (measured alone, 7.8 s); the sink drops runs of zeros of 16 KiB or more and remembers only their place, so memory and disk stay small, and `yauzl.fromRandomAccessReader` reads the sizes from the ZIP64 records (an entry of 4 GiB + 7 is only readable through them).
  Limit: the store allows 10,000 parts and `putStream` sends 5 MiB parts, so one archive tops out near 48 GiB; trigger to raise the part size: a tenant with more than 40 GiB of files.
- T16: guards, each removed alone and restored; `src/organization/commands/build-tenant-export.test.ts` (16 tests) and `src/platform/storage/read-object.test.ts` (2) run before and after, 1 run each.
  Skip internal notes, `includeInternalNotes: false` in `exportedRequests` (`requests/request-export.ts`): 1 failed (the thread test: notes missing).
  Tenant filter of `findRequestsAfter` removed (`requests/queries.ts`): the suite's `beforeAll` failed, 16 skipped: the other tenant's requests reach the export and `personRef` throws on a person of another tenant, so the NFR-3 case is caught by the build itself before its own asserts run. The second-tenant test (`holds nothing of a second tenant's...`) is the proof when a tenant filter slips with no throw; its own mutation is in the E1 review notes below.
  Ready-only notices, `status = 'ready'` removed in `findExportNoticeRecipients` (`notifications/queries.ts`): 1 failed (the storage failure test: a notice queued for a building export).
  Notice's end date replaced by a constant: 2 failed (the one-per-pass test and the retry test).
  Timeout, `abortSignal` removed in `readObject`: 3 failed (both `read-object.test.ts` cases and the export's "ends at S3_EXPORT_TIMEOUT_MS", each after its 4 s limit).
  Config wiring, `deps.config.S3_EXPORT_TIMEOUT_MS` replaced by 600000 in `tenantExportEntries`: 1 failed (ends at S3_EXPORT_TIMEOUT_MS).
  Window, `ends_on <= to` removed in `findNextExportDue`: 1 failed (the window test); `ends_on >= from` removed: 1 failed (the same test).
  `deleted_at is null` removed in `findNextExportDue`: 2 failed (deleted tenant, and the added-contact case which then met an export of the deleted tenant first).
  Build once, the `status = 'building'` condition of `startExportAttempt`'s update replaced by `attempts >= 0`: 1 failed (builds it once, which rebuilt a ready export).
  Retry time, `next_attempt_at <= now` replaced by a far date: 1 failed (the retry test).
  The failure test also proves the pass queues no notice for a build that did not finish, and that a pass at the same instant does not retry before the recorded time.
  Beyond the plan: `putStream` and `putZip` return the bytes stored (the export's `size_bytes`); `messageReplies` and `historyItems` (from `getRequestHistory`) and `allAuditEvents` (from `listAuditEvents`) are exported shapers so the archive uses the same reads as the screens; `findRequestAttachments` and `findMessageAttachments` also select `storage_key`; a new read `users/all-people.ts`; `readOnlyWindowEndDates` in `tenant-lifecycle.ts` (day 1 to day 28 end dates), tested in its unit file.
  The `request.json` fields are the request's own columns as `RequestDetail` names them (no clock, no `allowedActions`), `messages` (each with its kind and `attachments` with `path`), `history`, and `attachments`; the tenant's `tenant_exports` rows are removed by T19 with the rest.
  Limits found in the plan: one export per tenant per end date (primary key `(tenant_id, ends_on)`), one tenant built per pass, retry 1, 5, 15, 60 minutes (a default, see above).
  `record-of-changes.json` and each `request.json` are built in memory (a tenant with a million events or one request with a very long thread is the trigger to stream them as newline-delimited JSON, with a new `formatVersion`).
  A cancelled end deletes its `tenant_exports` row and its export notices (review fix, below) and leaves the stored object until a rebuild overwrites it or deletion removes the prefix. T17's `getTenantExport` must read the row for the tenant's current `ends_on`.
  The dev database needs `pnpm infra:reset` (migration 0039 changed in place at slice D1, and 0040 is new); `schema.ts` was generated against a scratch database migrated as the owner.
  Dependencies of T19: the prefix to delete is `exports/<tenantId>/`; T23 puts the same prefix in the bucket lifecycle and checks `S3_EXPORT_TIMEOUT_MS` against the real store.
- E1 review, finding 1 (stale export after a cancel): guards, each removed alone and restored, `build-tenant-export.test.ts` (18 tests), 1 run each.
  `deleteTenantExport` removed in `cancelTenantEnd`: 2 failed (the set-again test and the in-flight test).
  `cancelExportNotices` removed in `cancelTenantEnd`: 1 failed (the set-again test: no new notice).
  `attempts = <attempt>` removed in `markExportReady`: 1 failed (the in-flight test: a build marked the newer attempt's row ready).
  The in-flight test is a race with the real commands on both sides: the store wrapper runs `cancelTenantEnd` when the archive's put arrives, so the cancel lands between the store and the mark.
  The `status = 'building'` condition has no mutation of its own: the attempt condition decides the same cases while a row is building, and a ready row is never given the same attempt number again.
- E1 review, finding 2 (file names in the archive): guards of `pathPartOf` (`src/requests/request-export.ts`), each removed alone and restored, `request-export.test.ts` (28 cases, Arabic names included), 1 run each.
  Device-name prefix removed: 7 failed. 200-byte cap removed: 3 failed. `<>:"|?*` removed from the replaced characters: 2 failed. Trailing dot and space trim removed: 4 failed.
  E2 (T17) must carry the same rule: `getTenantExport`'s description in `contracts/openapi.yaml` states the layout and changes there, not in E1.
- E1 review, finding 3 (NFR-3 for people): `.where('tenant_id', '=', tenantId)` removed in `findUsersPage` (`users/queries.ts`), which `allPeople` reads: `holds nothing of a second tenant's people, requests, files, or events` failed, 1 failed of 18, 1 run; restored after.
- E1 review, finding 4 (a failed store left the entry stream open): `zipChunks` now destroys the entry being read and calls `return()` on the entries list in its `finally`; a closed entry stream also ends the wait for it, so the writer's loop cannot hang on it. Test "destroys the entry being read and closes the entries list" in `zip.test.ts`, 1 run each.
  `reading?.destroy()` removed: 1 failed (the stream was still open). `iterator.return()` removed: 1 failed (the entries list was not closed). Both restored.
- E1 review, finding 6 (the build stalls the sweep): the build runs inside the pass, so a tenant with Q3's 6 GB of files holds escalations and outboxes for minutes. It is not moved to its own loop now; the "build longer than 30 seconds" trigger in Deferred hardening is expected to fire at the pilot, and the first real export should be timed.
- E1 review, finding 8 (process): slice E was planned at 24 files and came to 43 against the limit of 40, because the export touched the shared readers (history, messages, audit events, people), storage, config, and docs as well as the build. It is cut in two: E1 (T15, T16; 36 files against `dev`, `pnpm-lock.yaml` and `schema.ts` not counted) on `feat/phase-11e1-export`, E2 (T17) on `feat/phase-11e2-download`. Next time, count the readers a task has to change before estimating the slice.
- T17: `getTenantExport` (`organization/commands/get-tenant-export.ts`); `openapi.yaml` 0.21.1 (patch: `x-status: planned` removed, the layout description follows the real archive, the example key has the end date); the reply is unchanged, so no handoff. Tests: `src/organization/routes.test.ts` (8 cases), the NFR-3 case in `test/tenant-isolation.test.ts`, and `test/tenant-read-only.test.ts` (a read: 404 for an open or only-suspended tenant, 200 for an ended one with a stored export).
  Guards, each removed alone and restored, running `src/organization/routes.test.ts`, `test/tenant-isolation.test.ts`, and `test/tenant-read-only.test.ts` (124 tests) before and after, 1 run each:
  Role check, `actor.permissions.includes('tenant.export')` replaced by `false`: 1 failed (the 403 case).
  Window, the `lifecycle.state !== 'read_only'` test removed: 1 failed (404 for an end date to come).
  Ready check, `status !== 'ready'` removed: 1 failed (the 409 case with a building row that already names a file); the first version of that case passed under the mutation, because a building row has no file key and the key check answered 409 too, so the case now plants a key.
  Current `ends_on`, `where ends_on = ...` replaced by an oldest-first order: 1 failed (the current end date only case); a newest-first order is not a mutation, it picks the right row.
  Tenant scope, `where tenant_id` removed in `findTenantExport`: 2 failed (the NFR-3 case, and the suspended-and-ended case which then met other tenants' rows).
  The download test runs at the real clock, since the store checks the signature against its own; the other cases use the pinned instant and never fetch.
  E2 check of E1's changes: `startExportAttempt` returns the attempt number and `markExportReady` needs it; T17's tests build through `buildTenantExport` or seed `ready` and `building` rows directly, neither depends on the number, so they stand. New case, cancel then download: the real `cancelTenantEnd`, then 404 and no `tenant_exports` row. Guard `deleteTenantExport` removed in `cancel-tenant-end.ts`: 1 failed of 29 in `routes.test.ts` (that case), 1 run; restored.
  Small fix: an unused `afterAll` import in `build-tenant-export.test.ts` (a lint warning) is removed in its own commit.
- T18: migration 0041 adds `tenant_deletion_due(ends_on, at)` (the day-29 rule in Riyadh time, a pure SQL function) and `delete_tenant_audit_events(tenant_id)` (`SECURITY DEFINER`, owner-owned, `SET search_path = pg_catalog, public, pg_temp`, refuses with 55000 unless day 29 is on or before the database's Riyadh date, or when no end date is set).
  The bypass: the function sets the transaction-local setting `watheeq.deleting_audit_tenant` to the tenant ID and clears it before returning; the new `audit_events_delete_guard` trigger (UPDATE keeps `audit_events_append_only`, TRUNCATE keeps its trigger) lets a row go only when the setting equals the row's tenant and `current_user` is the function's owner.
  A member cannot use it: it can set the setting but has no `DELETE` right and is not the owner; the owner is trusted and can do anything anyway.
  Decision: 0041 also runs `REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC`, because the two trigger functions of 0001 and 0034 predate 0037's default and the new catalogue walk (`test/database-roles.test.ts`, every non-extension function in `public` is executable by the owner and `watheeq_app` only) found PUBLIC on them; a trigger fires without `EXECUTE`.
  Decision: the SQL and TS date rules are tested against each other through `tenant_deletion_due(date, timestamptz)` with instants around Riyadh midnight (no pinned database clock needed); the function itself reads `now()` and is tested with end dates relative to the database's date.
  `schema.ts` is unchanged (kysely-codegen lists no functions).
  Guards, each removed alone and restored, running `test/audit-deletion-path.test.ts` (17) and `test/database-roles.test.ts` (11 after the two new cases) before and after, 1 run each:
  Date check dropped from `delete_tenant_audit_events`: 1 failed (the not-due test).
  `WHERE tenant_id = target_tenant_id` dropped: 3 failed (the due-tenant test, the update and truncate test, the cleared-mark test).
  `REVOKE EXECUTE ... FROM PUBLIC` for the function replaced by a grant to PUBLIC: 2 failed (the outsider 42501 test and the function walk).
  `REVOKE EXECUTE ON ALL FUNCTIONS ... FROM PUBLIC` removed: 1 failed (the function walk).
  Bypass tenant match (`= OLD.tenant_id::text`) loosened: 1 failed (the one-tenant mark test).
  Bypass cleared at the end of the function removed: first run survived because the test only deleted another tenant; the test now re-inserts an event for the same tenant and then 1 failed.
  Bypass owner check removed: 1 failed (the other-role test).
  `SECURITY DEFINER` removed: 3 failed.
- F1 review, item 1 (security): a member made a live tenant look due with `CREATE TEMP TABLE tenants`, because PostgreSQL searches the session's temp schema first for a relation when `pg_temp` is not in `search_path`.
  Migration 0041 (edited in place, not merged or deployed; a local database that applied it needs `pnpm infra:reset`) now sets `search_path = pg_catalog, public, pg_temp` on its three functions and names every relation `public.` or `pg_catalog.`.
  `refuse_audit_change` and `refuse_operator_event_change` (0001, 0034) read no relation, so they stay.
  New tests: the temp `tenants` attack as a member (refused 55000, events stay), a temp `audit_events` shadow (the real events still go), each on a fresh session since a session that already ran the function holds its cached plan; and a catalogue walk in `test/database-roles.test.ts`: every `SECURITY DEFINER` function in `public` has a `search_path` ending in `pg_temp`.
  Mutations, each 1 run over `test/audit-deletion-path.test.ts` and `test/database-roles.test.ts` (29 tests): `pg_temp` and every `public.` prefix removed from the migration: 4 failed (the temp `tenants` attack, the temp `audit_events` shadow, the config check, the walk); `pg_temp` removed from the definer function only: 2 failed (the config check and the walk; the attacks still pass, because the `public.` prefixes alone stop them).
- F1 review, item 6: the date-rule test in `test/audit-deletion-path.test.ts` had its expected values computed by `deletesOnOf` and `riyadhDate`; it is now a hand-written table of 8 instants around Riyadh midnight of 2027-04-07 (day 29 of 2027-03-10), each with its `due`, and both the SQL function and the TypeScript rule are compared with it.
  Mutation, `ends_on + 28` changed to `+ 29` in the SQL rule, 1 run over the file (20 tests): 7 failed.
- F1 review, items 5 and 7: `deleteRateLimitRowsOf` matched a tenant's domains with `LIKE '%@domain'`, so a `_` in a domain was a wildcard and could delete another tenant's sign-in failures; it now compares `split_part(lower(email), '@', 2)` with the lowercased domains in an `IN` list (no condition when the tenant has no domain).
  New case in `delete-tenant-data.test.ts`: a tenant with domain `ac_<id>.sa` and a neighbour `acx<id>.sa`; the neighbour's row stays.
  Mutation, the old LIKE restored, 1 run over the file (10 tests): 1 failed.
  The doc comment of `findEmailDomainNamesOf` now says it returns the tenant's domain names.
- F1 review, item 4: the no-trace walk could not see the tenant's domain in `operator_events.data` (from `tenant.created {name, domain}`), because the seed never went through `createTenant`. The seed in `delete-tenant-data.test.ts` now creates the tenant with the real `createTenant` (with an active Owner operator), then adds its people and the Commercial section, and the walk skips `operator_events.data` with the reason in its comment; the operator record count is 3 (created, suspended, deleted).
  Decision (taken in away mode, see Defaults taken): the operator record keeps the name and domain; the owner is asked to confirm (see Waiting for the owner).
  Check, the skip of `operator_events.data` removed, 1 run over the file (10 tests): 3 failed (the no-trace case and the two retry cases), each naming `operator_events.data`; so the walk does see the real event.
- F1 review, items 2 and 3: `deleteTenantData` begins with a short transaction that locks the tenant row, re-reads the facts (not found, already deleted, or not due on the database's date, as before), and adds one to `deletion_attempts`; the old check outside any lock is gone. `requireDeletionNotStarted` (`tenant-access.ts`) is called by `cancelTenantEnd` and `setTenantEndDate` under their tenant-row lock, after the app-clock `closed` check. The lock-order comment, codebase.md section 7, and Flows now name T21 as a precondition, and T20 `needs` T21.
  Tests: `delete-tenant-data.test.ts` runs the real run and the real cancel at once behind a held tenant lock, in both orders (the app clock pinned weeks behind the database, so the app thinks the tenant is not closed): the cancel is 409 `invalid_transition`, the run finishes, no live tenant loses files; a cancel that came first on a not-due tenant wins and the run then refuses with the store never called; one stand-in transaction (no test can move the database clock across midnight with a real cancel in flight) shows the run waiting for a cancel and then refusing before the store; `deletion_attempts` counts one per begun run and none for a refused or finished tenant. `cancel-tenant-end.test.ts` has the database-date refusal with an app clock 40 days behind, and the mark refusal on a tenant that is not due.
  Five test files that set or cancel an end with the pinned app clock now pin the clock to the database's day (see Defaults taken; `LIVE_DAY_INSTANT` was replaced by `liveDay(db)` per case in the re-review): the two command tests, `operator-routes.test.ts`, the cancelled-end block of `build-tenant-export.test.ts`, and the cancel case of `routes.test.ts`; 14 tests failed before that change, for this reason only.
  Mutations, each alone and restored, 1 run over `delete-tenant-data.test.ts`, `cancel-tenant-end.test.ts`, and `set-tenant-end-date.test.ts` (57 tests, all green before):
  `requireDeletionNotStarted` removed from `cancelTenantEnd`: 4 failed (both cancel tests and both race orders).
  `requireDeletionNotStarted` removed from `setTenantEndDate`: 2 failed (the database-date and the mark case; the first version of those cases passed, because a set on a tenant the app already calls read-only is refused anyway, so they now use an app clock 40 days behind and a future end date).
  The mark clause (`deletion_attempts > 0`) removed from the guard: 1 failed (the mark case).
  The due clause (`due`) removed from the guard: 2 failed (the database-date case and the cancel-first race).
  The due re-check (`!facts.due`) removed from the run's first step: 4 failed (the not-due refusal, the no-end-date refusal, the cancel-wins case, and the cancel in flight).
  The tenant row lock removed from the run's first step: 1 failed (the cancel in flight); the two race orders still pass without it, because the cancel refuses on the database date either way, so the lock is proven only by the stand-in.
- F1 re-review, item 1 (must-fix): a member could backdate `ends_on` (`watheeq_app` holds `UPDATE` on `tenants`) and then call `delete_tenant_audit_events` on a live tenant, so ADR 0016's promise did not hold.
  Root cause: the due check trusted a column the app role can write.
  Migration 0041 now has `guard_tenant_ends_on()` and `BEFORE INSERT OR UPDATE OF ends_on ON tenants` (`tenants_ends_on_guard`): it refuses a new end date before the database's Riyadh date, and any change to an end date that `tenant_deletion_due` calls due, when the value changes and the role is not the owner; `search_path = pg_catalog, public, pg_temp` and every name qualified.
  A trigger function needs no `EXECUTE` to fire; the default privileges of 0037 already keep PUBLIC off it, and the catalogue walk in `test/database-roles.test.ts` stays green.
  `setTenantEndsOn` returns `set`, `in_past`, or `due`; `setTenantEndDate` turns the first refusal into 422 and the second into 409, `cancelTenantEnd` into 409, so no path gives a raw 500.
  Tests seed past and due end dates as the owner (`t.ownerDb`, `setEndsOn(t.ownerDb, ...)`), 7 test files and the `setEndsOn` callers; the in-flight end cases of the two invite commands pin the app clock to the database's day (`liveDay`), and the stand-in cancel of `delete-tenant-data.test.ts` holds its transaction as the owner, since a real cancel of a due tenant is now refused by the trigger.
  New tests in `test/audit-deletion-path.test.ts`, as a member: the reviewer's backdate, a backdate of a set date and an insert with a past date, clearing and moving a due date, setting today and a future date, moving, and cancelling a not-due one, and the owner seeding a past date.
  Mutations, each alone and restored, 1 run over `test/audit-deletion-path.test.ts` (35 tests): trigger dropped: 3 failed (the two backdate tests and the due test); the past-date condition replaced by `false`: 2 failed (both backdate tests); the due condition replaced by `false`: 1 failed (the due test).
  Mapping check: `set-tenant-end-date.test.ts` has a case where the app clock lags a day behind the database, so the command accepts yesterday and the trigger refuses it: 422 `invalid_value`, nothing written; with the past-date condition replaced by `false` that case fails (1 failed of 25). The due refusal cannot be reached through a command, because `requireDeletionNotStarted` refuses first, so it has no command test.
- F1 re-review, item 2: `LIVE_DAY_INSTANT` read the real clock once at import, so a run that crossed Riyadh midnight (21:00 UTC) could break every case of a file, such as "works on day 28 of the window".
  It is gone: `liveDay(db)` reads the database's Riyadh date per case and `useLiveDay` calls it before each case in `cancel-tenant-end`, `set-tenant-end-date`, `operator-routes`, and the cancelled-end block of `build-tenant-export`, with `now: () => day.instant`; the cancel case of `routes.test.ts` and the in-flight cases of the two invite commands call `liveDay` themselves. Table cases hold day offsets and compute the date inside the case. No guard changed, so no mutation check; the window is now one case.
- F1 re-review, item 3: the no-trace walk skipped `operator_events.data` for every needle, so a person's text written there would pass.
  The skip stays; `operatorRecordLeftovers` in `delete-tenant-data.test.ts` now walks only that column with every needle except the tenant's domain (its name is not a needle), and expects `[]`, in the full no-trace case.
  Mutation: a person's email written into an operator event data in the seed, 1 run over the file (15 tests): 1 failed (the no-trace case, naming `operator_events.data`); the old walk alone did not see it.
- T21: every operator command that changes a tenant (renameTenant, suspendTenant, resumeTenant, setTenantContacts, setTenantEndDate, cancelTenantEnd, resendTenantAdminInvite, changeTenantAdminInvite) calls `requireTenantNotClosed` (`tenant-access.ts`) under its tenant row lock (`FOR NO KEY UPDATE`, `FOR SHARE` for the two invite commands): 409 `invalid_transition` when the app clock says closed (day 29 or `deleted_at`), or `requireDeletionNotStarted` (the database's Riyadh date, or `deletion_attempts > 0`). The operator contract has no domain add or remove (those are tenant API), and `getTenant` and `listTenants` are reads. No contract change: operator.yaml 0.7.2 (then) already listed every 409; no handoff needed.
  Before T21, `renameTenant` had no state check at all (a deleted tenant's name could change), the suspension, contacts, and invite commands judged only the app clock, and set and cancel did both checks inline; they now share the one helper, so the rule is stated once.
  Tests: `test/operator-deleted-tenant.test.ts` (29): the contract walk fails on an unclassified `/tenants/{id}` operation; each of the 8 commands on a tenant deleting by the database date (app clock 6 weeks behind), deleting by the run mark alone (end date 60 days away, `deletion_attempts` 1), and a tombstone from the real `deleteTenantData`: 409 `invalid_transition`, contract-valid, and the tenant's rows in every table with a `tenant_id`, the tenants table, and the operator record unchanged; `getTenant` and `listTenants` show `deleting` and `deleted` with `deletesOn`, `deletedOn`, `backupsExpireOn` (on an app clock at the database's day; the mark-only state cannot arise in production, the view does not read the mark, and that case is skipped for the view); one case with the app clock ahead of the database. `test/operator-no-content.test.ts` now seeds a second tenant, deletes it with the real run, and passes (52 of 52) with the tombstone in the list.
  Mutations, each alone and restored, 1 run each over `test/operator-deleted-tenant.test.ts` (28 run, 1 skipped, all green before):
  `requireTenantNotClosed` swapped for the plain `findTenantAccess` in renameTenant (call removed): 3 failed (three states); changeTenantSuspension: 6 failed (suspend and resume, three states); setTenantContacts: 3 failed; requireTenantCanAcceptInvite (resend and change): 6 failed; setTenantEndDate: 1 failed (the mark state only); cancelTenantEnd: 1 failed (the mark state only).
  setTenantEndDate and cancelTenantEnd fail only on the mark state because, without the helper, the database trigger (migration 0041) still refuses a set or cancel on a due tenant and the old tombstone path is a due end date too; the helper is what refuses the mark alone.
  In the helper: `requireDeletionNotStarted` removed: 14 failed (the database-date and mark states for six commands, the mark for the two end commands); the `closed` line removed: 1 failed (the app-clock-ahead case; the three-state walk stays green, since a tombstone is also due by its end date).
  Lock-order exception text (command comment, codebase.md section 7): now true, both updated to say the operator commands refuse (T21 in place). `test/lock-order.test.ts` unchanged.
  Three existing test files (`set-tenant-contacts`, `resend-tenant-admin-invite`, `change-tenant-admin-invite`) set read-only end dates from the pinned app clock, which the database's date now calls deleting; their read-only and ended cases take the database's day (`liveDay`) and run on an app clock at it, as the F1 re-review did for five others. 6 failed before that change, for this reason only.
- T20: the sweep step `deleteDueTenant` (`sweep/sweep.ts`) lists one due tenant (`findTenantDeletionDue`, the database's `tenant_deletion_due(ends_on, now())`; only `deletion_next_at` is compared with the app clock), runs `deleteTenantData` with `BACKUP_RETENTION_DAYS`, and on a failure logs it and calls `recordDeletionFailure` in its own try.
  `deleteTenantData` now also queues the certificate in its transaction; `recordDeletionFailure` (`organization/commands`) sets `deletion_failed_at` and `deletion_next_at`, writes `tenant.deletion_failed {attempts}`, and queues the alerts. The sweep never adds an attempt.
  Tests: `src/sweep/delete-due-tenants.test.ts` (11): day 28 nothing; an app clock 40 days ahead deletes nothing on day 28; an app clock 6 weeks behind still deletes on day 29; day 29 deletes with the certificate dates (retention 14 in config) and both mails delivered in the same pass; one tenant per pass; a forced failure (a bucket that does not exist) alerts the two active Owners once, not a deactivated, invited, or Billing operator, and queues no certificate; retry at 59:59 no, at 1 h yes, 3 failed passes send 2 alerts; the retry on day 30 deletes; a second alert on the first failure after day 30; a waiting tenant does not block the next; a recording failure stays contained. `config.test.ts` refuses 26, 0, -5, 1.5 and more; `tenant-lifecycle.test.ts` pins `deletionOverdueFrom`.
  Guards, each removed alone and restored, 1 run each over `delete-due-tenants.test.ts` (11 tests, all green before):
  Due filter (`tenant_deletion_due` where, `findNextTenantDeletionDue`): 1 failed (day 28).
  Retry time (`deletion_next_at <= now` replaced by `is not null`): 2 failed (the hourly retry case and the waiting tenant case).
  Alert once per failure (`if (!worthAnEmail) return 0` removed, `recordDeletionFailure`): 2 failed (the hourly retry case, the second-alert case).
  No alert to a deactivated or invited Owner (`status = 'active'` removed, `findActiveOwnerIds`): 3 failed.
  Isolation of the step (rethrow added in the sweep's outer catch): 6 failed. Isolation of the recording (rethrow in the inner catch): 1 failed.
  Certificate only after deletion (the queue moved into the first transaction, before the files go): 2 failed (the forced failure case, which found rows, and the day 30 retry case).
  Housekeeping from T21: `test/operator-deleted-tenant.test.ts` no longer has a skipped case; the view case is registered only for the two states that can occur, since the mark-only state (an end date 60 days away with `deletion_attempts` 1) cannot arise in production and the view does not read the mark.
  Beyond the plan: migration 0042 (the outbox check gains `tenant_deletion_failed`); `findActiveOwnerIds`; `deletionOverdueFrom`. Dev databases need no reset (the migration is new).
- F2 review, item 2: the test "an app clock 6 weeks behind still deletes on day 29" (`delete-due-tenants.test.ts`) now asserts `backups_expire_on` and the `tenant.deleted` data against `day.date` and `day.date` plus 25.
  Before the fix it failed: `expected '2026-12-07' to be '2027-01-18'` (the app clock's date 6 weeks back); after, it passes. `delete-tenant-data.test.ts` and the day 30 retry case, which pinned the app clock's instant and date, now assert the database's day.
- F2 review, item 7: "alerts the second time at exactly 00:00 Riyadh of day 31 and not one second before" (`delete-due-tenants.test.ts`) with the hand-written instant `${day.date}T21:00:00Z` (day 30 is today by the database, and 00:00 Riyadh is 21:00Z). Between the two passes it clears `deletion_next_at`, since the hourly wait would otherwise hide the pass at the exact instant. The comment of the second-alert case now says the app clock reads 12:00 Riyadh of day 31, twelve hours after day 30 ended.
  Mutation, `overdue <= at` changed to `overdue < at` in `record-deletion-failure.ts`, 1 run over the file (12 tests): 1 failed (this case). Restored.
- F2 review, item 3 (taken in away mode by the orchestrator on 2026-12-24): `tenant.deletion_failed` is written to the operator record only on the failures that send an alert (the first, and the first from day 31); the other hourly failures update `deletion_failed_at` and `deletion_next_at` only.
  Why: the operator record cannot be deleted, and an hourly row for a store that stays down grows it by 24 a day with no cap; the attempt count is in `tenants.deletion_attempts` and the failure time in `deletion_failed_at`, so nothing is lost.
  Test: "retries after an hour and not before..." (three failed passes, three attempts, one event) and the boundary case (events with attempts 1 and 3). Mutation, the event moved back before the alert decision in `record-deletion-failure.ts`, 1 run over `delete-due-tenants.test.ts` (12 tests): 2 failed (those two). Restored.
- F2 review, items 4 and 5: "logs the run at warn when it takes over 30 seconds, at info otherwise" (the clock alternates start and end reads and is the test's own) and "does not let a tenant whose failure cannot be recorded hold the next due tenant" (two tenants; the operator record refuses the event for the first; the second pass, app clock a day back so the first tenant's hour has not passed, deletes the second). The "stays contained" case now also asserts `deletion_next_at` is set.
  Mutations, each alone and restored, 1 run over `delete-due-tenants.test.ts` (14 tests): the fallback `delayDeletionRetry` removed from the inner catch of `deleteDueTenant` (`sweep.ts`): 2 failed (the two-tenant case and "stays contained"); the slow comparison `durationMs > 10 * DELETION_SLOW_MS`: 1 failed (the timing case).
- F2 review, item 6 (taken in away mode by the orchestrator on 2026-12-24): `holdDeletionRetry` is deleted; `queue-deletion-reminders.test.ts`, `send-due-contact-emails.test.ts`, and the sweep block of `build-tenant-export.test.ts` set their end date to the database's Riyadh date (`liveDay`, day 1 by both clocks) and move the app clock by offsets from it, so the database never calls those tenants due. `build-tenant-export.test.ts` reads it once in `beforeAll` for the whole file (its tenants A and B share the date, so a sweep in a later block cannot delete them).
  Why: a retry time in 2999 is a state production cannot reach, and it hid the database's due decision from these tests.
  No case needs a due tenant. The window case ("not from day 29") moved the app clock 28 days on instead of using an end date 28 days back (which the database calls due and the deletion step, which runs before the export step, would delete), and sets its tenants' end dates to null afterwards so the next cases do not find them. No guard changed, so no mutation check; every assertion keeps its meaning.
- F2 review, item 8: the `setTenantEndDate` body in `test/operator-deleted-tenant.test.ts` reads `liveDay(t.deps.db)` (60 days on) instead of `new Date()`. A test-only change, no guard, no mutation check.
- T22: `test/demo/phase-11.test.ts` (6 cases, about 2.4 s) runs the exit demo against a spawned server at full password cost, with operators and people signed in over HTTP, and no guard added or changed, so no mutation check.
  The tenant, its people, and the two operators are made in the database (`makeTenant`, `addActiveOperator`); everything the exit criterion names is HTTP, and the sweep's pass is called from the test.
  Day 1 is real: the Owner sets the end date to the database's Riyadh date and the app clock is pinned to 09:00Z of it.
  Day 22 and day 29 move the end date back from the owner connection, with the rows that name it (`tenant_exports`, the export notice), so no second export is built and no second notice sent.
  The exit criterion's "opens a request" is read as "reads one it already has": a new one is the refusal (`createRequest` is the submit), and the name "Nakheel" is replaced by a made-up one.
  The no-trace walk uses `columnsHolding` with only `operator_events.data` skipped (the company-record columns are walked too, unlike the command test) and `rowCountsOf`, moved from `delete-tenant-data.test.ts` to `test/support/column-walk.ts`.
- T23: docs only, no guard, so no mutation check.
  For the orchestrator: the operator.yaml 0.8.0 handoff (the /tenants/<id> route, sign-in returns to it) opens when slice F2 merges.
  It is not opened yet.
  Docs checked against the code by grep: the gate and the six marked operations (`openapi.yaml`, `read-only-gate.ts`, `contract.ts`), `TENANT_DATA_TABLES` and `TENANT_KEPT_TABLES`, `SENT_WHILE_QUIET`, the sweep's step order, migrations 0038 and 0040, `record-deletion-failure.ts`, `liveDay`.
  Disagreements found and fixed in the docs, no code bug: operator-design.md named the held-email exceptions `password_reset` and `verify_email` (the code has `reset_password`, `verify_email`, `account_exists`), said `tenant.deletion_failed` is written on every failure (only on the two that alert), said the deletion lock exception is listed (it is not in `EXCEPTIONS`), said operators meet no tenant lock order, and still called section 6 a plan; design.md said the deletion run and certificate were not built and listed the old sweep steps.
  Pre-deployment list (roadmap section 2): backups, `S3_EXPORT_TIMEOUT_MS` against the real store, the `exports/` lifecycle (35 days, a number the plan chose: longer than the 29 days from the earliest build (day 1) to the day-30 retry; the rule matters mainly for archives left by a cancelled end, because T19 removes the prefix) with the multipart abort rule, and the two questions still waiting for the owner; the `REVOKE TEMPORARY` question was on the roadmap only in the phase 11 paragraph and now sits in the list once.
  The ADR 0016 database steps were already listed.
- Process, for the retro: `~/agentic/scripts/check-commits.sh` runs only `pnpm typecheck` by default (`CHECK_CMD` overrides it), so commit fd6d873 in slice F2 passed the commit check while failing `test/import-rules.test.ts`.
  The owner approved joining it with its fix, so it is now be73788.
  The unit project does not include `test/import-rules.test.ts`, so only `CHECK_CMD="pnpm check"` with the stack up catches such a commit.
  Candidate to move to a mechanism: set `CHECK_CMD` in the profile to the full check, and have the script check the stack is up first, since a stopped database failed every commit.

## Retro (2026-12-24)

All slices are merged into `dev`: amoorihesham/watheeq-backend #85 (C1), #86 (C2), #87 (D1), #88 (D2), #89 (E1), #90 (E2), #91 (F1), #92 (F2), and #93 (G).
Each was green on GitGuardian, `check`, and `e2e-profile`.
The owner was away for slices D2 to G, so nothing global is changed here; the edits that would be global are listed under "Proposed for the owner".

### Exit criteria

- Demo: met.
  `test/demo/phase-11.test.ts` runs suspend, resume, end, export, the day 22 reminder, and the day 29 deletion with the certificate against a listening server, every step asserted.
  Its "opens a request" is read as "reads one it already has" (the task notes in T22).
- Export holds every request with its history (FR-O6.3, carried from phase 9): met.
  `src/organization/commands/build-tenant-export.test.ts`.
- Read-only rule over every operation (FR-O5.1, FR-O6.2): met.
  The operation walk in `test/tenant-read-only.test.ts`, which fails on an operation nobody classified.
- No alerts at 70% while suspended, only account emails (FR-O5.2): met.
  `src/sweep/quiet-tenants.test.ts`.
- Day 28 reads and signs in, day 29 refuses sign-in: met.
  Day 28 and day 29 are in `test/tenant-read-only.test.ts`; the demo asserts the day 29 sign-in is 401, and `src/sweep/delete-due-tenants.test.ts` proves nothing is deleted on day 28.
- No trace after deletion (FR-O6.5): met.
  `src/organization/commands/delete-tenant-data.test.ts` with `test/tenant-deletion-schema.test.ts` (a table nobody classified fails), and the demo's own walk.
- Forced failure alerts every active Owner in that pass, and the day 30 retry deletes (NFR-O4): met.
  `src/sweep/delete-due-tenants.test.ts`.
- Audit records are append-only for the app user, and the deletion path removes only a due tenant's rows (NFR-O3): met.
  `test/database-roles.test.ts` and `test/audit-deletion-path.test.ts`.
- Permission cells (FR-O1.6): met.
  `test/operator-permissions.test.ts`, with the per-command refusals in each command's test.
- Both records for suspend, resume, end, and cancel (FR-O0.4): met.
  `suspend-tenant.test.ts`, `resume-tenant.test.ts`, `set-tenant-end-date.test.ts`, and `cancel-tenant-end.test.ts` in `src/organization/commands/`.
- No request content or export link in an operator reply (FR-O0.2): met.
  `test/operator-no-content.test.ts`, with a deleted tenant in the list.
- Every new operation answers contract-valid replies: met.
  The route tests in `src/organization/operator-routes.test.ts` and `src/organization/routes.test.ts`, and `test/contract-coverage.test.ts`.

No criterion is partly met, not met, or unverified; every named test file exists.

### Changes versus plan

- Slice E was cut into E1 (T15, T16) and E2 (T17): it reached 43 files against the limit of 40, because the export changed the shared readers, storage, config, and docs.
- T21 moved before T20: the lock-order exception holds only while operator commands refuse a deleting tenant, and T21 needed T19's tombstone, not T20's list.
- The review of F1 found that a member could shadow `tenants` with a temporary table and make a live tenant look due; migration 0041 now puts `pg_temp` last in `search_path` and names every relation.
- The re-review of F1 found that a member could backdate `ends_on` and then call the audit deletion function on a live tenant; migration 0041 gained the `tenants_ends_on_guard` trigger.
  Why: the due check trusted a column the app role can write.
- A cancel could race the deletion run and lose files of a live tenant; both now take the tenant row lock and refuse on the database's due rule or the attempt mark (commit 86eccc1).
- A cancelled end left its export and notices behind, so setting the same date again served the old archive with no notice; the cancel now deletes both rows (cc66fad).
- Archive file names that Windows refuses (reserved names, `<>:"|?*`, trailing dots) are made safe (b01f7f2, ADR 0017).
- The tombstone and certificate dates came from the app clock; they now come from the database's `now()` (7326010).
- The phase 11 demo was pinned at 09:00Z, so its signed download links expired from 10:00Z; it now runs at the database's `now()` (a6977f4).
- A failed hourly deletion retry no longer writes an operator event; only the two failures that alert do (fc43c13), so the append-only record does not grow 24 rows a day.
- A failing tenant can no longer block the next due tenant when its failure cannot be recorded (be73788).
- Commit fd6d873 passed the commit check but failed `test/import-rules.test.ts`; the owner approved joining it with its fix, which is now be73788.
- The flake in `src/auth/routes.test.ts` compared whole header sets of two replies, and Node's `date` header changes each second; the comparison now drops `date` only (bcbc58e).
- `startDemoServer` retries on `EADDRINUSE`, up to 3 tries (the phase 6 and phase 4 demo flakes).
- Five test files that set or cancel an end moved from one clock read at import to `liveDay(db)` per case, after 14 tests failed for that reason.
- `operator.yaml` 0.8.0 (the page link of the deletion-failure alert) and migration 0042 (the outbox check gains `tenant_deletion_failed`) were not in the plan's list; both came from T20.

### Decisions taken in away mode

All are open to the owner; each one is in "Defaults taken in this plan" above, with its reason.

- Deletion safety: the cancel and set refusal under the tenant row lock, the attempt mark, and the end-date trigger raising 23514.
- Order: T21 before T20; one tenant deleted per pass; an hourly retry with no cap; the tombstone's dates from the database clock.
- Alerts: the first failure and the first failure from day 31, to active Owners only, by the operator email `tenant_deletion_failed` linking to `/tenants/<tenantId>` (the route is assumed and is for the frontend to confirm in #75).
- Retention: `BACKUP_RETENTION_DAYS` is 1 to 25, default 25.
- Test clock: tests that read the database's date pin the app clock to 09:00Z of that day with `liveDay(db)`.
- What survives deletion: the tombstone, contacts, the contact outbox, suspensions, and the operator record with the tenant's name and domain (confirmed by the owner, see "Decided by the owner").
- Export and contacts: the archive layout and file-name rule, the stored key with the end date, retries at 1, 5, 15, then 60 minutes, `S3_EXPORT_TIMEOUT_MS` 1000 to 600000, a 1 hour link, and contact emails with their own outbox.
- Also taken, and not written as a default before: a 35 day expiry rule for `exports/` in the bucket lifecycle (longer than the 29 days from the earliest build to the day 30 retry; it matters mainly for archives left by a cancelled end), on the roadmap's pre-deployment list.
- Also taken: the deletion reminder step re-inserts one row per contact on every pass of days 22 to 28 and the outbox key refuses the repeat; the trigger to change it is more than 1 second spent in that step in one pass (under "Deferred hardening").

### Issues

- Handoffs we opened on watheeq-front this phase, all open and the frontend's to close: #70 (operator 0.5.0), #71 (tenant 0.20.0), #72 (tenant 0.21.0), #73 (operator 0.6.0), #74 (operator 0.7.0), #75 (operator 0.8.0).
- No frontend issue was addressed to this backend phase, so none was closed.
- Contract versions this phase: `openapi.yaml` 0.20.0, 0.21.0, 0.21.1; `operator.yaml` 0.5.0 to 0.8.0.
  Every minor version has a handoff: 0.20.0 #71, 0.21.0 #72, operator 0.5.0 #70, 0.6.0 #73, 0.7.0 #74, 0.8.0 #75.
  The patches (`openapi.yaml` 0.21.1, `operator.yaml` 0.5.1, 0.7.1, 0.7.2) change no reply shape and have none.
  No gap.
- #70 and #71 still say "(planned)" in their titles; the operations they describe are live now, which the later handoffs state.
- No operation in either contract still has `x-status: planned`; only the contracts' description text mentions the mark.

### Notes decided

Each of the 54 bullets under "Notes for the retro" and each of the 14 items under "Deferred hardening" is decided here.
Counts: next phase 0; later 14 deferred items and 6 notes; roadmap 2 notes; owner 3 notes; drop 43 notes.

Later, each keeps its trigger as written in the plan:

- All 14 items under "Deferred hardening" stay, one line each in that section; none is dropped or moved to phase 12.
- Note "T14" (the reminder step re-inserts every pass), "E1 review, finding 6" (the export build stalls the sweep), "T15" (48 GiB part limit), and "T16" (streaming the JSON files): duplicates of deferred items, trigger kept there.
- Note "T19" (not covered): an object an upload in flight at midnight of day 29 put after the prefix delete, trigger the first orphan under a deleted tenant's prefix; the unfinished multipart upload is covered by the lifecycle rule on the roadmap.
- Note "Real-looking names and domains from older work": later, trigger the next change to any file it lists, then replace them with reserved domains and made-up names.

Roadmap, already in docs/roadmap.md section 2 (pre-deployment list):

- Note "T3" (an existing dev database needs `pnpm infra:reset`; the owner and app login steps): the role steps are on the list.
- Note "T23": backups no older than `BACKUP_RETENTION_DAYS`, `S3_EXPORT_TIMEOUT_MS` against the real store, the 35 day `exports/` rule with the abort rule for multipart uploads.

Owner, under "Decided by the owner" or "Defaults taken":

- Note "F1 review, item 1": decided on 2026-12-24, `REVOKE TEMPORARY ON DATABASE <name> FROM PUBLIC` is not run.
- Note "F1 review, item 4": decided on 2026-12-24, the operator record keeps the tenant's name and domain after deletion.
- Note "T10": contacts shipped in `operator.yaml` 0.7.0 and not in 0.6.0, a default the owner can overrule.

Drop, with why (43 notes):

- The three flake notes (two `EADDRINUSE` sightings, the `date` header): fixed, the root cause is recorded in "Changes versus plan" and in Lessons.
- Every mutation record for T2 to T23 and the review fixes (guard, caller, failing test): history; the tests stay and fail without their guard.
- The notes that only restate what the code or its docs now say (T4, T5, T6 correction, T7 and T8 extras, T11, T12, T13 planned note, T16 sweep option, T17, T18, the F1 and F2 review items, T20, T21, T22): the decision is in "Defaults taken" or in the code.
- Notes "E1 review, finding 8" and "Process": moved to Lessons.
- Note "T23" handoff line: #75 is open.

### Lessons

- `check-commits.sh` ran only the typecheck by default.
  Holds in every repo.
  Commit fd6d873 failed `test/import-rules.test.ts` and passed the check, and a stopped database then made every commit fail with ECONNREFUSED.
  Phase 10 also had commits that did not pass alone, so this is the second time, and it needs a mechanism, not more text.
  Proposed for the owner: the script reads the check command from the repo's Agent profile and fails fast when the stack is not up.
- A test compared whole header sets of two replies, including `date`.
  Holds in every repo.
  Proposed for the owner: one line in `~/.claude/rules/` on testing (exact text below).
- A `SECURITY DEFINER` function was bypassed twice before merge: once by a temporary table shadowing a name, once by a backdated input it trusted.
  Holds in every repo that uses Postgres.
  Proposed for the owner: a rule (exact text below).
- A test pinned to a fixed instant signed a link with an expiry, so the link expired from 10:00Z.
  Holds only in this repo; the rule now sits in codebase.md section 8 next to the `liveDay` rule.
- The slice estimate missed again.
  Holds only in this repo's planning.
  E reached 43 files despite the phase 10 lesson to cut near 30; the estimate missed docs and test files again.
  Next time, count the test files per guard (each guard has its own test and its own mutation check) and the readers a task has to change, before estimating.

### Proposed for the owner

The owner answered on 2026-12-24: 1 is declined, and 2 and 3 are applied as repo rules in [codebase.md](../codebase.md) (sections 8 and 7), not as global edits.

1. In `~/agentic/scripts/check-commits.sh`: read the check command from the repo's Agent profile (the "Check command" line) instead of defaulting to `pnpm typecheck`, and stop with a clear message when the stack the check needs is not up.
2. In `~/.claude/rules/` on testing: "When comparing two HTTP replies for sameness, exclude headers that vary by time (`date`), and say why."
3. In `~/.claude/rules/` on Postgres: "A `SECURITY DEFINER` function sets `search_path = pg_catalog, public, pg_temp`, schema-qualifies every name, and re-checks every precondition from rows it locks, never from the caller."

### Roadmap

Phase 13 (seat-days counted and priced, O3) needs no change of scope.
Two things from this phase help it: `tenant_suspensions` already stores intervals, so the seat report can leave out suspended days (FR-O3.3), and `customer_contacts` is the table its plan and prices hang beside.
Read-only days after an end count no seat-days (FR-O3.3), so the seat report leaves them out too.
No change of scope was proposed; phase 12, task T4, renumbered this phase to 13 in docs/roadmap.md.

### Mistake most likely to repeat

A commit that passes the weak check but fails the full one.
The check that catches it: run `CHECK_CMD="pnpm check" check-commits.sh` with the stack up, before every push.
