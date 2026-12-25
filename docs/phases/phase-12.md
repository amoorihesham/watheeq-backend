# Phase 12 - A tenant's end follows the 35-day timeline, and a stuck deletion is stopped and escalated (backend)

Inputs: the owner's decisions of 2026-12-24 (A: the new end timeline, B: the export of a cancelled end, C: docs; and that this work is phase 12, with billing moved to phase 13 and support to phase 14), [roadmap.md](../roadmap.md), [phase-11.md](phase-11.md) (Defaults taken, Waiting for the owner, Deferred hardening, Retro), [operator-prd.md](../operator-prd.md) O6, FR-O6.1 to FR-O6.6, NFR-O4, D4b, D11, [prd.md](../prd.md) FR-8.12b and FR-8.12c, [operator-design.md](../operator-design.md) section 6, [design.md](../design.md), [codebase.md](../codebase.md) sections 2, 7, 8, 9, ADR [0001](../decisions/0001-residency-and-portable-infrastructure.md), [0016](../decisions/0016-database-roles-and-the-deletion-path.md), [0017](../decisions/0017-tenant-read-only-gate-export-and-deletion-run.md), contracts [openapi.yaml](../../contracts/openapi.yaml) v0.21.1 and [operator.yaml](../../contracts/operator.yaml) v0.8.0.
Status: approved at gate 1 on 2026-12-24 with Q2 (c) and the defaults; later on 2026-12-24 the owner replaced Q1's resolution with their own design (no new state, one record per deletion attempt, a deletion summary on the tenant page, a read-only attempt list), and this plan follows it.
T1 to T22 are built and merged, and the retro ran on 2026-12-25.

## Goal

A tenant whose end date is 1 March reads and downloads for 30 days through 30 March, its contacts are reminded on 24 March, and on 31 March the system deletes every row and stored file of it.
A failed run is retried once a day, at most 5 times (1 to 5 April), and when the fifth retry fails the retries stop, every active Owner gets an urgent email, and the tenant page shows that the deletion stopped.
Every attempt is recorded with when it ran and whether it succeeded or failed, and operators can read that list.
A cancelled end deletes the export file at once.
The PRDs promise deletion within 35 days of the end.

## Exit criteria for this side

- [x] Demo, run by `test/demo/phase-12.test.ts` against a listening server at full password cost: an Owner ends a made-up tenant today (its end date is day 1); on day 24 the contact gets the reminder; on day 30 the GC still signs in and downloads the export; from day 31 sign-in is 401; the first run on day 31 is forced to fail and every active Owner gets the failure alert; the run is retried once a day and alerts no one; on day 33 `getTenant` shows the state `deleting` with the deletion summary failed, 3 attempts, the next run at 00:00 Riyadh of day 34, and not stopped; when the fifth retry fails on day 36 every active Owner gets the urgent email, `getTenant` shows `deleting` with failed, 6 attempts, no next run, and stopped, `listTenantDeletionRuns` lists 6 failed attempts, and no further retry runs; a second tenant due on day 31 is deleted with no trace, its contact gets the certificate, `getTenant` shows `deleted` with succeeded and 1 attempt, and its attempt list survives the deletion; a third tenant's end is cancelled after its export was built, and no file of that export is left in the store.
  `test/demo/phase-11.test.ts` also stays green.
  Met: `test/demo/phase-12.test.ts`; `test/demo/phase-11.test.ts` passes with no edit.
- [x] Rule: the database rule (`tenant_deletion_due`) and the app rule (`tenant-lifecycle.ts`) agree on a hand-written table of instants around 00:00 Riyadh of day 31, and both refuse day 30 at 23:59:59 Riyadh.
  Met: the hand-written table of `test/audit-deletion-path.test.ts` (`the SQL date rule and deletesOnOf agree with a table written by hand`).
- [x] Rule: the read-only gate, the session refusal, sign-in, the export window, the end-date trigger, and the cancel all move together: day 30 reads, signs in, downloads, and can still be cancelled; day 31 cannot.
  Met: `test/tenant-read-only.test.ts` (the operation walk and `the day an ended tenant closes`), `GET /tenant-export` in `src/organization/routes.test.ts`, `test/audit-deletion-path.test.ts` (`the end date of a tenant, written as a member`), and `src/organization/commands/cancel-tenant-end.test.ts`.
- [x] Rule: the reminder is queued on any pass from day 24 through day 30, once per end date and address, and never on day 23.
  Met: `src/sweep/queue-deletion-reminders.test.ts`.
- [x] Rule: a forced failure on day 31 alerts every active Owner once in that pass; the retries run once a day on days 32 to 36 and alert no one; a success on any of them deletes and sends the certificate.
  Met: `src/sweep/delete-due-tenants.test.ts` (`a failed deletion` and `the stop after the last retry`) and `test/demo/phase-12.test.ts`.
  A success on a retry is shown on days 32 and 33; days 34 to 36 take the same path and have no success case of their own.
- [x] Rule: when the fifth retry fails, every active Owner gets the urgent email once, the operator record gets one `tenant.deletion_stopped`, no sixth retry runs, and `getTenant` and `listTenants` show the state `deleting` with `deletion` set to failed, 6 attempts, `nextRunAt` null, and `stopped` true (Q1).
  `TenantState` gains no value.
  Met: `src/sweep/delete-due-tenants.test.ts` (`the stop after the last retry`), the deletion summary cases of `src/organization/tenant-view.test.ts` and `src/organization/list-tenants.test.ts`, and `test/demo/phase-12.test.ts`.
  That `TenantState` gains no value is read from `contracts/operator.yaml`; no test pins the enum.
- [x] Rule: every attempt leaves one record in `tenant_deletion_runs`: it is opened in the transaction that adds one to `deletion_attempts`, closed as `succeeded` in the transaction that sets `deleted_at`, or closed as `failed` in the transaction that records the failure; a run whose process died is closed as `failed` by the next pass; the records survive the deletion; `listTenantDeletionRuns` lists them, newest first, to Owner, Support, and Billing, with no tenant content (Q1).
  Met: `src/sweep/delete-due-tenants.test.ts` (`the record of each run`), `src/organization/commands/delete-tenant-data.test.ts`, `src/organization/list-tenant-deletion-runs.test.ts`, `test/operator-permissions.test.ts`, and `test/operator-no-content.test.ts`.
- [x] Rule: a cancelled end deletes its stored export and its row in the cancel's own call; when the store call fails or times out, the cancel still answers 200 and the sweep's next pass deletes the file; a late retry never deletes a newer export of the same end date (Q2 (c)).
  Met: `a cancel removes the stored export` in `src/organization/commands/cancel-tenant-end.test.ts`, and `src/sweep/discard-exports.test.ts`.
- [x] Rule: a tenant ended before this change follows the new days with no data rewrite, including one whose `deletion_attempts`, `deletion_failed_at`, and `deletion_next_at` were set under the old hourly retry.
  Met: `test/end-timeline-existing-data.test.ts`.
- [x] Rule: no file in `src/` or `migrations/` written by this phase states a day number of the end window except `tenant-lifecycle.ts` and the new migration; tests seed a tenant's end window through the named helpers of `test/support/tenant-lifecycle.ts`, except the two hand-written tables, the hand-written closing-day block of `test/tenant-read-only.test.ts` (`the day an ended tenant closes`), the phase 12 demo's assertions on the day numbers, and the old data of `test/end-timeline-existing-data.test.ts`.
  Met: the day numbers are in `src/organization/core/tenant-lifecycle.ts:6` and `migrations/0043_end_timeline.sql:2`; the helpers are `test/support/tenant-lifecycle.ts:22-33`; the exceptions are those of `docs/codebase.md:309`.
  Read as positions in the window: the promised lengths in the urgent emails (`src/notifications/core/operator-email-templates.ts:69` and `:81`) and end dates that open no window (a date still ahead, or a long-deleted tenant's) are not counted.
- [x] Docs: both PRDs, ADRs 0001, 0016, and 0017, `operator-design.md`, the roadmap, and both contracts state the new days for what each covers: 30 read-only days, deletion from day 31, at most 5 daily retries, and deletion within 35 days of the end.
  Met: `docs/prd.md:76` and `:413`; `docs/operator-prd.md:59-60`, `:200`, and `:229` (days 32 to 36); `docs/decisions/0001-residency-and-portable-infrastructure.md:37-38`; `docs/decisions/0016-database-roles-and-the-deletion-path.md:48` and `:54`; `docs/decisions/0017-tenant-read-only-gate-export-and-deletion-run.md:63-69`; `docs/operator-design.md:101` and `:150`; `docs/roadmap.md:33` and `:291`; `contracts/openapi.yaml:30` and `:2786`; `contracts/operator.yaml:79` and `:760`.
- [x] Docs: the roadmap lists this phase as phase 12, billing (O3) as phase 13, and support (O4) as phase 14, and every other mention of phase 12 or 13 that meant billing or support says 13 or 14, except migration 0038's header, which is never edited.
  Met: `docs/roadmap.md:33-35`, `:277-279`, and `:283`; `docs/operator-design.md:99`; `docs/phases/phase-11.md:864` and `:867`.
- [x] Docs: the owner's decisions on `REVOKE TEMPORARY`, the operator record, the two repo rules, the phase 11 retro, and the two tenant kinds of phase 13 (billing) are recorded.
  Met: `docs/roadmap.md:76-80` and `:283-286`; `docs/codebase.md:286` and `:305`; `docs/phases/phase-11.md:822-823` and `:856`.

## Issues from the other side

- Sync, checked on 2026-12-24: no issue on this repo is newer than #41, so nothing the frontend asked for belongs to this phase.
- Our handoffs watheeq-front #70 to #75 are open for the frontend to close; #75 asks the frontend to confirm the `/tenants/<id>` route, which the urgent email reuses.
- The owner said on 2026-12-24 that the frontend starts its operator screens on its own; the e2e profile gets no operator in this phase (phase 11's trigger is unchanged).
- `.product-sync` says `phase: 11`; T4 sets it to 12 and slice A commits it with this plan.

## Carry-overs into this phase

- Phase 11 deferred hardening: "Delete the stored archive when an end is cancelled" is done here by slice B5 (T19 to T21), because the owner's rule B now asks for it; the other 13 deferred items stay in phase-11.md with their triggers.
- Phase 11 "Waiting for the owner" and "Proposed for the owner": the owner answered all of them on 2026-12-24; T3 records the answers.
- Phase 11 retro, the seat-days question: answered (read-only days count no seat-days, FR-O3.3); T3 records it, and it now belongs to phase 13 (billing).
- Phase 11 lesson: count the test files per guard and the readers a task changes before estimating a slice; the test seeding moves in its own slice (B1) for that reason, and each slice below is estimated that way.
- Phase 11 mistake most likely to repeat: a commit that passes the weak check but fails the full one.
  Before a push, run `check-commits.sh` with its default typecheck on each commit, and `pnpm check` once on the last commit.
  The owner dropped the full check on every commit on 2026-12-24, because it delays each push by minutes; this replaces the instruction at the end of phase-11.md's retro.
  Accepted cost: a middle commit can fail a test that the last commit passes.
- Phase 11 and phase 10 carry-overs kept with their triggers, unchanged: the e2e profile operator, the unnamed T8 failure of phase 10, failure IDs made in one millisecond by two connections, and the unproven `ORDER BY id` in the operator row locks.

## Open questions

Both are resolved; the resolution is written under each.

- **Q1. How an operator sees a tenant whose deletion stopped.**
  Scenario: the made-up tenant "Acme Trading" ended on 1 March; the store refuses every delete from 31 March to 5 April, the fifth retry fails, and Reem, an Owner, opens the tenant list on 6 April.
  (a) A new `TenantState` value `deletion_stopped`, derived first after `deleted`, and a new `Tenant` field `deletionStoppedAt` (the instant the retries stopped, else null).
  Cost later: one more enum value for every client (operator.yaml already says a client shows an unknown state as raw text), a minor bump with a handoff, and the lifecycle function learns one more fact.
  (b) Keep `deleting` and add `deletionAttempts` and `deletionStoppedAt` to `Tenant`.
  Cost later: the list cannot be filtered or sorted by "needs action" on the state alone, and every screen must combine two fields to tell a waiting tenant from a stopped one.
  (c) Nothing in the API; the urgent email and the operator record are the only signs.
  Cost later: an Owner who missed the email sees `deleting` for weeks with nothing to tell them it has stopped.
  Pick: (a); a stopped deletion is a different situation that needs a person, and one state is the one place every screen already looks.
  I'd switch to (b) if the frontend has already shipped a closed list of states it cannot extend before this lands.
  Resolution (2026-12-24, at gate 1): (a); replaced the same day by the owner's own design below, so (a) is not built.
  Resolution (2026-12-24, replacing the one above): no new `TenantState` value; the states stay `setting_up` and `ready` (active), `suspended`, `read_only` (ended, day 1 to day 30), `deleting` (from day 31 until an attempt succeeds), and `deleted`.
  Each deletion attempt gets its own record in a new table `tenant_deletion_runs` (when it started and ended, and its result, `succeeded` or `failed`), which is Watheeq's operator-side history, not tenant data, so the deletion keeps it.
  `getTenant` and `listTenants` show a deletion summary, `Tenant.deletion` = `{ result, attempts, lastRunAt, nextRunAt, stopped }`, null until the first attempt ends.
  Operators read the list of attempts through a new read-only operation, `GET /tenants/{id}/deletion-runs` (`listTenantDeletionRuns`), with `getTenant`'s permissions and no tenant content.
  Unchanged: the stop after the 6th attempt (the first run plus 5 daily retries), the urgent email `tenant_deletion_stopped` to every active Owner, the first-failure alert, and the operator events `tenant.deletion_failed` and `tenant.deletion_stopped`; retries stop when `tenants.deletion_stopped_at` is set.
  The choices the owner left to the plan (the counter, a crashed run, the success record, and where the list lives) are under Defaults taken.
- **Q2. How the export file of a cancelled end is deleted.**
  Scenario: Acme's end of 1 March is cancelled on 10 March, after its 6 GB export was built; the store is slow that minute and the delete call times out after 5 seconds.
  (a) Delete the object inside the cancel's transaction, before the commit.
  Cost later: the tenant row stays locked up to the store's timeout, a store failure fails the cancel (against the owner's rule that the cancel succeeds), and a rollback after a successful delete leaves an ended tenant with a `ready` export whose file is gone.
  (b) Delete the object right after the commit, with the 5 s timeout; on failure, leave it to the bucket's 35-day lifecycle rule.
  Cost later: a failed delete keeps a customer's data for up to 35 days with nothing retrying it, and a delete that lands late can remove the new export of the same date set again, because both use the key `exports/<tenantId>/<endsOn>/export.zip`.
  (c) The cancel's transaction deletes the export row and records its key in a new table `tenant_export_discards`; right after the commit the cancel deletes the object (5 s timeout) and the discard row, and on any failure it still answers 200 and the sweep retries every pass until the object is gone; each build gets its own key, `exports/<tenantId>/<endsOn>/<buildId>/export.zip`, so a retry can only ever delete the file it was given.
  Cost later: one small table, one sweep step, and a stored key layout that ADR 0017 must amend; the bucket rule stays as the last backstop.
  Pick: (c); it deletes "at the same moment" in the normal case, nothing is lost when the store fails, and the unique key removes the only way a retry could hurt.
  I'd switch to the sweep alone deleting on its next pass (at most 60 seconds later, no store call in the operator's request) if the owner accepts "within a minute" for "at the same moment".
  Needs an amendment to ADR 0017 (the stored key), written in T1.
  Resolution (2026-12-24): (c).
  The cancel deletes the export row and records the file's key as a discard in its own transaction, deletes the file right after the commit with a 5 s timeout, and still answers 200 when that fails; the sweep deletes any discard left on its next pass; each build stores its file under its own build folder, and ADR 0017 is amended for that layout.

## Defaults taken in this plan (override any of them)

- Days are counted as today: the end date is day 1 (a Riyadh date); read-only from 00:00 of day 1 through day 30; deletion due from 00:00 of day 31 (`ends_on + 30`); the reminder on any pass from day 24 (deletion day minus 7) through day 30; the export window days 1 to 30; `cancelTenantEnd` and `setTenantEndDate` refuse from day 31.
  Why: the owner's example, and the reminder keeps phase 11's "any pass in the window" so a sweep down on day 24 still warns before deletion.
- `tenant_deletion_due` is replaced in a new migration with `CREATE OR REPLACE FUNCTION`, same signature, `search_path`, and grants; `guard_tenant_ends_on` calls it and follows without edits; migration 0041 is not edited.
  The same new migration also replaces `delete_tenant_audit_events` with `CREATE OR REPLACE FUNCTION`, same signature, `search_path`, and grants: it reads the tenant row `FOR NO KEY UPDATE` and calls `pg_catalog.now()` and `pg_catalog.set_config()`.
  Today it reads with no lock, so a direct call as `watheeq_app` can act on an end date whose cancel, begun before midnight, has not committed yet.
  The app's caller, `deleteTenantData`, already holds that lock, so it waits no longer than before.
  Why: a migration that has run is never edited, and one function is the one SQL home of the rule; `CREATE OR REPLACE` keeps the ACL, which the catalogue walk of `test/database-roles.test.ts` checks.
- A failed run is retried from 00:00 Riyadh of the day after the run started (`deletion_next_at`, from the app clock), not 24 hours after the failure.
  When the failure is recorded after that time (a run that crossed midnight, or a crash closed the next day), the retry is due at once, and still at most one run starts per Riyadh day, except the run after a cleared stop.
  Why: one retry per calendar day keeps the fifth retry on day 36, the deadline, even when the first attempt ran late in day 31.
- The cap is 6 counted runs (`DELETION_MAX_ATTEMPTS = 6`: the first and 5 retries), counted by the existing `tenants.deletion_attempts`, which stays the counter; it is not derived from the run records (Q1).
  Why: the cancel, the end-date guard, and `tenantAccessAt` already read it under the tenant lock; a tenant ended under the old hourly retry has attempts and no run records (T9 case 2), so a count of records would let a cancel revive a tenant whose files a run may have removed; and the summary stays a read of the tenant row with no join.
- Each attempt's record is opened in the same transaction that adds one to `deletion_attempts`, so the counter and the records agree for every run since migration 0045; a test pins `deletion_attempts` equal to the count of records for a tenant with no legacy marks.
  Why: two writes in one transaction cannot drift, and the pin catches a path that writes one without the other.
- A run that failed before it could open its record is counted and recorded as `failed` in the failure's own transaction, unless the tenant is stopped, deleted, or no longer due by the database's rule, or its retry time is still ahead.
  Why: without the count such a tenant would fail daily with no stop and no urgent email; without the checks a cancel that landed after the due list would leave a failure mark on a live tenant.
- The success record is closed as `succeeded` in step 3's transaction, the one that sets `deleted_at`, deletes `TENANT_DATA_TABLES`, and writes `tenant.deleted`; `tenant_deletion_runs` is in `TENANT_KEPT_TABLES` with the reason "Watheeq's operator-side history of each deletion attempt, with no tenant content", so the run never deletes it and `test/tenant-deletion-schema.test.ts` classifies it.
  Why: the record and the deletion commit together or roll back together, so a deleted tenant always shows its success and a rolled-back run never does.
- A run whose process died after it began is recorded like this: its record was written as started (`finished_at` and `result` null), and the deletion step of the next pass, before it reads the due list, closes every open record as `failed` through `recordDeletionFailure`, which sets the next retry, sends the first-failure alert, or stops at the cap as for any failure.
  Why: the sweep runs its steps under one advisory lock, so an open record seen by a pass that holds the lock belongs to a run that can no longer finish; recording it as a normal failure means a crash never retries early, never skips the alert, and never stops silently.
- A partial unique index allows at most one open record per tenant.
  Why: a second open run on the same tenant is the case the lock order of `deleteTenantData` rules out, and the index turns it into an error instead of a silent second record.
- The summary is derived from the tenant row only: `result` is `succeeded` when `deleted_at` is set, else `failed`; `attempts` is `deletion_attempts`; `lastRunAt` is when the last ended attempt ended (`deleted_at` on success, else `deletion_failed_at`); `nextRunAt` is `deletion_next_at`, null when deleted or stopped; `stopped` is `deletion_stopped_at is not null`; the summary is null while no attempt has ended.
  Why: `listTenants` gets it with no join and no extra query, and a legacy tenant with attempts and no records still shows a true summary.
- The attempt list is its own operation, `listTenantDeletionRuns`, not embedded in `getTenant`; it answers `{ items: [{ id, startedAt, finishedAt, result }] }` newest first, with `finishedAt` and `result` null for an open run, 404 for an unknown tenant, an empty list for a tenant that never ran, and no pagination.
  Why: `getTenant` serves every tenant on every page view while only the few deleting or deleted tenants have records, so the page keeps its query count and shape; the cap bounds the list to 6 records per stop; trigger for pagination: a tenant with more than 50 records.
- The run records hold no failure reason.
  Why: a store or database error text can carry object keys or row values, and the reply must hold no tenant content; the server log keeps the error; trigger: an operator asks why a run failed.
- The stop is a new column `tenants.deletion_stopped_at`, set by `recordDeletionFailure` in the same transaction that closes the record as `failed`, writes `tenant.deletion_stopped`, and queues the urgent emails; the due list skips a stopped tenant, and the summary's `stopped` reads it.
  Why: the column makes the stop, its record, and its alert happen together or not at all, and it is the one fact the engineer clears to allow one more run; deriving the stop from `deletion_attempts >= 6` would leave nothing to clear.
- When `recordDeletionFailure` itself fails, the fallback `delayDeletionRetry` sets `deletion_next_at` to the next 00:00 Riyadh by the database's clock (today one hour) and leaves the record open, so the next pass closes it as `failed` like a crashed run.
  Why: the cap counts attempts, so an hourly fallback would spend the five retries in five hours, and closing the record late keeps the alert and the stop on the normal path.
- Alerts: the first failure keeps `tenant_deletion_failed` (its text now says Watheeq retries once a day for 5 days and promises deletion within 35 days of the end); the day-31 "overdue" alert and `deletionOverdueFrom` are removed in B2 (T8), since with the new days the overdue instant is the deletion day itself; the stop sends the new operator email `tenant_deletion_stopped` once to every active Owner.
  Why: the owner's decision.
- The urgent email's subject starts with "URGENT" and "عاجل"; its text says the deletion of a tenant's data keeps failing (no count, since 6 runs have failed at the first stop and more at a later one), the retries have stopped, the deadline of 35 days after the end date promised to the customer has come, and someone must act now, with the `/tenants/<tenantId>` link; it names no tenant, person, or date.
  Why: the operator outbox holds a link only (FR-O0.2, migration 0033), and the page shows the dates; trigger to add the date to the email: the owner asks for it.
- The operator record gets `tenant.deletion_failed { attempts }` on the first failure (as today) and `tenant.deletion_stopped { attempts }` on the stop, and nothing for the retries between.
  Why: phase 11's rule that the append-only record does not grow on each retry, and a stop is its own fact a reader can filter.
- After the stop there is no operator command to retry; an engineer clears `deletion_stopped_at` and `deletion_next_at` on the tenant row in the database once the cause is fixed, and the next pass runs once more with its own record (a failure then stops it again and sends the urgent email again, since the count is already at the cap); the steps are written in operator-design.md.
  Why: a manual retry is an operator command with its own permission, contract, and tests, for an event the pilot may never see; trigger for `retryTenantDeletion`: the first tenant that reaches the stop outside tests, or an Owner asks for the button.
- Existing data needs no migration of rows: every date (read-only until, deletes on, the reminder window, the export window, due) is derived from `ends_on`, so a tenant already ended moves to the new days by itself; `deletion_attempts`, `deletion_failed_at`, and `deletion_next_at` set under the old hourly retry stay, count toward the cap, and keep the cancel refused.
  Why: no environment outside development has run the old rule (the first deployment is still ahead, roadmap section 2), and rewriting the marks would let a cancel revive a tenant whose files a run may already have removed; T9 pins every case in a test.
- Tests seed end dates through named helpers in `test/support/tenant-lifecycle.ts` (for example `endDateOnDay(today, n)`, `lastReadOnlyDay`, `deletionDay`, `reminderFirstDay`), built from constants exported by `tenant-lifecycle.ts`; the unit table of `tenant-lifecycle.test.ts`, the SQL table of `test/audit-deletion-path.test.ts`, and the closing-day block of `test/tenant-read-only.test.ts` stay hand-written, and test titles name a day by its role, not its number.
  Why: phase 11 spread `-28` and `-29` through 20 test files, so the next change of the rule would touch them all again; the two hand-written tables and the closing-day block still fail if a constant moves.
- `test/demo/phase-11.test.ts` gets no task of its own: T6 moves its day offsets to the named helpers and its titles and header comment to day roles, so T8's new rule leaves it green with no further edit; the new day numbers are asserted by `test/demo/phase-12.test.ts` (T22); the exit text in phase-11.md stays as history.
  Why: the phase 11 demo proves phase 11's story (suspend, resume, end, export, delete), which is unchanged, and asserting the new numbers in two demos would make the next rule change edit both.
- The phase 12 demo asserts day numbers in its titles and checks (day 24, 30, 31, 32 to 36, 37), and reaches each day as the phase 11 demo does: the end date and the rows that name it, plus `deletion_failed_at` and `deletion_next_at` on the retry days, move back through the owner connection, while the server and the sweep stay at the database's `now()`.
  Why: the demo is the owner's timeline made visible, so it names the days; moving every stored instant together keeps "no guard changed" and never restarts the server.
- Comments in `src/` name the day by its role ("the deletion day", "the last read-only day") and point at `tenant-lifecycle.ts`; only `tenant-lifecycle.ts` and the new migration state the numbers.
  Why: the comments are where phase 11's numbers went stale first.
- The `exports/` bucket lifecycle stays at 35 days after the object is created; an export built on day 1 (1 March) expires no earlier than day 36 (5 April), after the last download on day 30 (30 March).
  Why: it still outlives every download, and with Q2 it is the backstop for a discard that never succeeded, not the main path; the roadmap's wording changes from "the day-30 retry" to "the last download on day 30".
- The deletion certificate keeps `deleted on + BACKUP_RETENTION_DAYS` (at most 25); the promise becomes backups gone at most 60 days after the end date (35 plus 25).
  Why: D11's 25 days after deletion is unchanged; only the deletion date moved.
- Contract versions follow codebase.md section 9: a changed meaning of an existing field is minor with a handoff; a new enum value, field, event action, or email page is minor with a handoff; an example-only change is a patch without one.
  Why: the owner's instruction and the phase 10 lesson.
- Each contract changes in the first task of the slice that changes the behaviour it describes, and its handoff opens when that slice merges.
  Why: phase 10's Q5: a reply and its contract land together, so the contract never describes days the code does not use.
- The discard step deletes up to 20 discarded exports per pass, oldest first, every pass, with each store call under `S3_TIMEOUT_MS`; a discard row is deleted only after its object is gone.
  It runs after the emails; a refused call leaves its row and the rest go on, and a call that gets no answer (a timeout, no connection) ends the step.
  Why: a store that is down then costs one timeout a pass and not 20, so the next pass and its emails are not held for 100 seconds.
- The claim that starts a build writes that build's key on the export row before anything is uploaded, and a claim that takes over an unfinished earlier build records the earlier key in `tenant_export_discards` in the same transaction.
  Why: a process that dies mid-build then leaves a key that the next build or a cancel can discard, where a key written only at the ready mark would be lost with the process.
- A building row holds a key whether or not the object exists, so only `status = 'ready'` makes an export downloadable.
  Why: removing an object that was never stored succeeds, but handing out a link to one does not.
- The ready mark matches the row by the build's own key, not by its attempt number.
  Why: the attempt number restarts at 1 when a cancelled date is set again, so a build from before the cancel could mark the new row with its old archive.
- A build whose `markExportReady` matches no row (the end was cancelled, the tenant was deleted, or a later build claimed the row) records its own key in `tenant_export_discards`.
  Why: a discard of that key may already be done with, from before the object was stored.
- A failed build whose row still holds its key records no discard: the row keeps the key, which the retry's claim discards, or a cancel discards (T20), or the tenant's deletion removes with the `exports/<tenantId>/` folder.
  Why: the last failed attempt of a window has no retry, and from then on only the deletion is left, which removes the folder whatever the rows say.
- A build whose upload fails after its row let go of the key (cancelled, taken over, or deleted) records that key as a discard.
  Why: the store may have completed the upload all the same.
- `tenant_export_discards` is a tenant table in `TENANT_DATA_TABLES`, and its `storage_key` is classified in `ERASURE_COLUMNS` as not personal (it holds IDs and a date only); `tenant_deletion_runs.result` is classified there as not personal too.
  Why: the deletion schema test and the erasure walk fail on an unclassified table or column.
- `.product-sync` says `phase: 12` from slice A (T4) and gets the new `contract_sha` when each handoff opens.
  Why: the owner made this work phase 12 on 2026-12-24.
- Migration 0038's header says "phase 12" for billing and stays as it is; T4 records here that it means phase 13.
  Why: a migration that has run is never edited, since the runner refuses a changed checksum.
- Slice branches are named `feat/phase-12<slice>-<topic>` like phase 11's; slice A is built on the current branch `feat/tenant-end-timeline` or renamed to `feat/phase-12a-docs` when it is pushed.
  Why: the phase convention; the branch name has no effect on the work.
- The slices after A are cut so each stays near 20 files: the tests move to named helpers first (B1) with no behaviour change, so the slice that moves the days (B2) touches few test files; the stop and its records (B3) and what operators read of them (B4) are two slices, since together they counted about 28 files.
  Why: phase 11's slice E reached 43 files because it counted the readers and tests too late.

## Waiting for the owner

- Nothing at gate 1.

## Mini design

### Timeline, for an end date of 1 March

```
day 1   1 Mar   read-only starts; the export is built and announced
day 24  24 Mar  reminder (any pass from day 24 through day 30)
day 30  30 Mar  last day to read, sign in, download, and cancel
day 31  31 Mar  00:00 Riyadh: no sign-in; first deletion attempt; on failure, alert every active Owner
day 32-36       1 to 5 Apr: one retry a day at 00:00 Riyadh; no alert
day 36  5 Apr   fifth retry fails: retries stop, urgent email, tenant.deletion_stopped, summary stopped (35 days after the end)
                certificate on success: deleted on, backups expire on (at most 25 days later, by 30 Apr)
```

### Data

```
0043 end timeline    CREATE OR REPLACE tenant_deletion_due(ends_on, at): ends_on + 30 <= Riyadh date of at
                     CREATE OR REPLACE delete_tenant_audit_events(tenant_id): reads the tenant row FOR NO KEY UPDATE,
                     calls pg_catalog.now() and pg_catalog.set_config(); same signature, search_path, grants
0044 deletion stop   tenants + deletion_stopped_at timestamptz?
                     operator_outbox_emails template check + 'tenant_deletion_stopped'
0045 deletion runs   tenant_deletion_runs (id, tenant_id -> tenants, started_at, finished_at?, result?)   (Q1)
                     check result in ('succeeded', 'failed'); check (finished_at is null) = (result is null)
                     unique (tenant_id) where finished_at is null; index (tenant_id, started_at desc)
                     grants as the other kept tables; in TENANT_KEPT_TABLES, never deleted by the run
0046 export discards tenant_export_discards (id, tenant_id, storage_key, created_at)   (Q2 (c))
0047 one per record  tenant_export_discards: UNIQUE (storage_key) dropped
```

The deletion summary on `Tenant` (read from the tenant row, Q1):

```
deletion: null                         until the first attempt ends
deletion: {
  result:    'succeeded' | 'failed'    deleted_at set -> succeeded, else failed
  attempts:  integer >= 1              tenants.deletion_attempts
  lastRunAt: date-time                 deleted_at on success, else deletion_failed_at
  nextRunAt: date-time | null          deletion_next_at; null when deleted or stopped
  stopped:   boolean                   deletion_stopped_at is not null
}
```

The attempt list (Q1):

```
GET /tenants/{id}/deletion-runs   listTenantDeletionRuns   Owner, Support, Billing (as getTenant)
200 { items: [{ id, startedAt, finishedAt: date-time | null, result: 'succeeded' | 'failed' | null }] }   newest first
404 not_found, as getTenant
```

Contract examples, for a tenant ended on 2027-03-01 (Riyadh midnight is 21:00Z the day before):

```
retrying  state deleting  { result: failed,    attempts: 3, lastRunAt: 2027-04-01T21:00:04Z, nextRunAt: 2027-04-02T21:00:00Z, stopped: false }
stopped   state deleting  { result: failed,    attempts: 6, lastRunAt: 2027-04-04T21:00:04Z, nextRunAt: null, stopped: true }
deleted   state deleted   { result: succeeded, attempts: 2, lastRunAt: 2027-03-31T21:00:06Z, nextRunAt: null, stopped: false }
```

### Contract

- Tenant `openapi.yaml` 0.22.0 (minor, B2, handoff): 30 read-only days; `Me.tenant.deletesOn` is day 31; `getTenantExport` answers through day 30; no sessions from day 31.
- Operator `operator.yaml` 0.9.0 (minor, B2, handoff): `readOnlyUntil` is `endsOn` plus 29 days, `deletesOn` plus 30; `read_only` is days 1 to 30, `deleting` from day 31; cancel until day 31; the reminder 7 days before deletion; `tenant.deleted` from day 31; a failed run is tried again until one succeeds.
- Operator 0.10.0 (minor, B3, handoff): the deletion run is retried once a day up to 5 times and then stops; the action `tenant.deletion_stopped { attempts }`; the urgent email `tenant_deletion_stopped` links to `/tenants/<id>`; `deleting` lasts from day 31 until an attempt succeeds, including after a stop; `TenantState` is unchanged.
- Operator 0.11.0 (minor, B4, handoff): `Tenant.deletion`, the nullable deletion summary, with the three examples above; the new read-only operation `listTenantDeletionRuns` and its row in the permission table (Owner, Support, Billing).
- Operator 0.11.1 (patch, B4, same handoff): `listTenantDeletionRuns` is served, so its `x-status: planned` mark is gone (codebase.md section 9).
- Tenant 0.22.1 (patch, B5, no handoff): the `getTenantExport` example key gains the build folder.

### Flows

- Open records first: the deletion step of each pass, under the sweep's advisory lock and before it reads the due list, finds every record with `finished_at` null and runs `recordDeletionFailure` on its tenant, which closes it as `failed`.
- Deletion run: the first step as today (lock, re-check due on the database clock, add one to `deletion_attempts`) also inserts the run's record as started; the due list also needs `deletion_stopped_at is null`.
- Success: step 3's transaction, which sets `deleted_at`, also closes the record as `succeeded` with `finished_at` from the app clock, the one that wrote `started_at`; `deleted_at` stays on the database clock, and the success clears `deletion_stopped_at` and `deletion_next_at`.
- Failure: under the tenant lock, `recordDeletionFailure` closes the open record as `failed`, or, when there is none and the tenant is not stopped, deleted, or no longer due, adds one to `deletion_attempts` and inserts a record already closed as `failed`; it sets `deletion_failed_at` (the same instant) and `deletion_next_at` (the first 00:00 Riyadh after the run started); on the first failure it writes `tenant.deletion_failed` and alerts; when `deletion_attempts >= 6` it also sets `deletion_stopped_at`, writes `tenant.deletion_stopped`, and queues `tenant_deletion_stopped` to every active Owner; otherwise nothing else.
- Reads: `getTenant` and `listTenants` derive `deletion` from the tenant row they already read, with four more columns (`deletion_attempts`, `deletion_failed_at`, `deletion_next_at`, `deletion_stopped_at`); `listTenantDeletionRuns` reads `tenant_deletion_runs` for one tenant after the same existence check as `getTenant`.
- Build: one transaction claims the export row (one more attempt, this build's key, the time of the next try) and records the key of an earlier unfinished build as a discard; the upload follows outside any transaction; the ready mark matches the row by the build's key, and a mark that matches no row, or a failed upload whose row no longer holds the key, records that key as a discard.
- Cancel (Q2 (c)): in the transaction as today, plus one `tenant_export_discards` row for the key the deleted export row held, in any state (`deleteTenantExport` returns it); after the commit, delete the object by that key under `S3_TIMEOUT_MS`, then the discard row; any failure is swallowed and the sweep's discard step, which runs every pass, finishes it.

### Where the old days live (grep of 2026-12-24)

Code, each moves in B2 or B3 unless marked as a comment for T5:

- `migrations/0041_deletion_path.sql`: `tenant_deletion_due` (`ends_on + 28`), used by `delete_tenant_audit_events` and by the "due" check of `guard_tenant_ends_on` (trigger `tenants_ends_on_guard`); its header comments say day 29; replaced by the new migration 0043, never edited.
  0043 also replaces `delete_tenant_audit_events` itself, to lock the tenant row and qualify its function calls.
- `migrations/0038_tenant_lifecycle.sql` header (day 28, day 29): superseded by 0043's header, never edited.
- `src/organization/core/tenant-lifecycle.ts`: `READ_ONLY_LAST_DAY = 28`, `DELETION_DAY = 29`, `REMINDER_DAY = 22`, `deletionOverdueFrom` (`addDays(endsOn, 30)`, the day-31 alert, removed in B2 by T8), and the doc comments.
- `src/organization/commands/record-deletion-failure.ts`: `DELETION_RETRY_MS` (hourly, B3), the day-31 "worth an email" rule (removed in B2 by T8), the "30 days" comment.
- `src/organization/queries.ts`: `delayTenantDeletionRetry` (`now() + interval '1 hour'`), the day-29 comments (lines 461, 756).
- `src/notifications/core/operator-email-templates.ts`: `tenant_deletion_failed` text "every hour" and "within 30 days", English and Arabic.
- Comments (T5): `src/sweep/sweep.ts` (166, 170), `src/notifications/core/contact-email-templates.ts` (21, 23), `src/notifications/commands/queue-deletion-reminders.ts` (7 to 9), `src/auth/me.ts` (17, 29), `src/auth/session.ts` (23), `src/auth/commands/login.ts` (83), `src/organization/commands/cancel-tenant-end.ts` (19, 20, 30), `set-tenant-end-date.ts` (23, 42, 43), `delete-tenant-data.ts` (73 to 115), `get-tenant-export.ts` (10), `src/organization/tenant-access.ts` (95, 110).
- The contact email texts use computed dates only (`readOnlyUntil`, `deletesOn`), so their words stay true ("the last day before the data is deleted"); the reminder's wording has no day count.

Tests (T6 moves them to the helpers; B2 changes only the hand-written tables and the closing-day block):

- `src/organization/core/tenant-lifecycle.test.ts`, `test/audit-deletion-path.test.ts` (hand-written tables: day 29 of 2027-03-10, eight instants), `test/tenant-read-only.test.ts` (day 28 and 29, in its hand-written closing-day block), `test/demo/phase-11.test.ts` (day 22 and 29 offsets, titles, and header comment).
- `src/sweep/delete-due-tenants.test.ts` (day 28, 29, 30, 31, the hourly retry, the 00:00 day 31 alert), `src/sweep/queue-deletion-reminders.test.ts` (days 21, 22, 28), `src/sweep/send-due-contact-emails.test.ts`, `src/sweep/quiet-tenants.test.ts` (-28, -29).
- `src/organization/commands/`: `build-tenant-export.test.ts` (window not from day 29), `cancel-tenant-end.test.ts`, `set-tenant-end-date.test.ts`, `delete-tenant-data.test.ts`, `set-tenant-contacts.test.ts`, `suspend-tenant.test.ts`, `resend-tenant-admin-invite.test.ts`, `change-tenant-admin-invite.test.ts` (titles "day 28", "day 29" and offsets -28).
- `src/organization/operator-routes.test.ts`, `src/organization/routes.test.ts`, `src/organization/tenant-view.test.ts`, `test/operator-deleted-tenant.test.ts`, `test/operator-no-content.test.ts`, `test/support/tenant-lifecycle.ts`.

Docs and contracts:

- `docs/prd.md` journey line ("28 days", "within 30 days"), FR-8.12b ("28-day read-only window"), FR-8.12c and its check.
- `docs/operator-prd.md` O6 journey steps 2 and 3, FR-O6.1 ("before deletion starts", unchanged words), FR-O6.2 and check, FR-O6.3, FR-O6.5 and check, NFR-O4 (day 30, day 55, the check), glossary "Read-only window", D4b, D11.
- ADR 0001 (amendment: deleted on day 29, backups past day 30), ADR 0016 ("end date plus 28 days", "day 29"), ADR 0017 (context "28 read-only days", "day 29", "retried hourly").
- `docs/operator-design.md` section 6 (window, day 29 refusal, cancel until day 29, reminder days 22 to 28, hourly retry with no cap, the two alerts, day 29 locks and audit function), `docs/codebase.md` sections 2 (lines 38, 55, 63), 7 (244 to 247), 8 (301 to 303), `docs/roadmap.md` (FR-8.12c "within 30 days", the `exports/` rule wording).
- `contracts/openapi.yaml`: the read-only paragraph (line 30), `getTenantExport` (2324, 2325), `Me.tenant.state` and `deletesOn` (2783 to 2790).
- `contracts/operator.yaml`: overview (76, 78), `listTenants` (399), `setTenantContacts` (629, the reminder on day 22), `setTenantEndDate` (666), `cancelTenantEnd` (702, 704), the `invalid_transition` text (795), `TenantState` (889), `tenant.deleted` (1053), `readOnlyUntil` and `deletesOn` (1092, 1093).

### Mentions of phase 12 and 13 that mean billing or support (grep `-i 'phase 1[234]'` of 2026-12-24)

- `docs/roadmap.md`: the phase table rows 12 (billing, O3) and 13 (support, O4); the heading "Operator API, phases 10 to 13"; the split sentence "four phases' worth ... phase 12 billing (O3), phase 13 support (O4)".
- `docs/operator-design.md` section 6: "so phase 12 can count no seats on suspended days" (billing, to 13).
- ADR 0017: "billing (phase 12) or a customer contract" in the Q1 trigger (to 13).
- `docs/phases/phase-11.md`: the Q1 pick "billing (phase 12)" (to 13); the suspension-intervals default "phase 12 counts no seats" (to 13); the quiet-outbox default "a failed email would need phase 13 to retry" (failed emails are support, O4, to 14); the customer contacts default "phase 12 hangs the plan and prices" (to 13); the survives-deletion default "phase 12 reads suspensions" (to 13); the retro's Roadmap paragraph "Phase 12 (seat-days ...)" and "before phase 12 is planned" (to 13).
- `test/support/tenant-kept-tables.ts`: "the suspension intervals phase 12 reads" (to 13).
- `migrations/0038_tenant_lifecycle.sql`: "so phase 12 can count no seats" (billing); not edited, see Defaults taken.
- Left as written: phase-11.md retro "none is dropped or moved to phase 12", which meant "the next phase" when it was written and is a record of that moment.

## Tasks

Every guard names itself and is mutation-checked at its own caller, with the result in the notes before the task is ticked (codebase.md section 8).
Every refusal test asserts that no row, no event in either record, and no email was written.
Every task is ticked only after `pnpm check` passes, run outside VS Code (`systemd-run --user`), with its last lines in the report.

- [x] T1 Plan and decision records - done when: this plan carries the owner's resolutions of Q1 and Q2 (done at gate 1); ADR 0016 and ADR 0017 gain an "Amendment, 2026-12-24" section (30 read-only days, due from day 31, retries once a day up to 5, the stop, the run records kept by the deletion as operator-side history, and per Q2 (c) the stored key with its build folder); ADR 0001's amendment says deletion within 35 days and backups gone within 60 days of the end / test: docs only; `pnpm check` passes / needs: none
- [x] T2 PRDs follow the timeline - done when: `prd.md` and `operator-prd.md` state the new days at every place listed under "Where the old days live", FR-8.12c and FR-O6.5 promise deletion within 35 days of the end, FR-O6.1 says a cancelled end deletes its stored export at once and still succeeds when the file store fails, with retries until the file is gone (its check: after a cancel, no export file of that end is left), NFR-O4 says gone by day 36 and backups by 60 days after the end, and D4b and D11 carry a dated "amended 2026-12-24" sentence / test: a grep of both PRDs finds no "28 days", "28-day", "day 29", "day 30 is kept", or "within 30 days" in the end window's sense / needs: T1
- [x] T3 The owner's other decisions - done when: phase-11.md moves both "Waiting for the owner" items to decided (`REVOKE TEMPORARY` is not run; the operator record keeps a deleted tenant's name and domain), its retro's owner notes and "Proposed for the owner" record the answers (1 declined, 2 and 3 applied as repo rules), and its retro drops the seat-days question (FR-O3.3 counts no read-only day) and its Roadmap paragraph says so; roadmap.md removes both questions from the pre-deployment list and records them as decided; codebase.md section 8 gains the rule on comparing two HTTP replies without time-varying headers (`date`) with a comment, and section 7 the `SECURITY DEFINER` rule (`search_path = pg_catalog, public, pg_temp`, every table and function schema-qualified, every precondition re-checked from rows it locks, never from caller-supplied values) / test: docs only / needs: none
- [x] T4 Phase 12 in the roadmap, billing and support renumbered - done when: the table in `docs/roadmap.md` gains row 12 ("A tenant's end follows the 35-day timeline, and a stuck deletion is stopped and escalated", journey O6 (changes), endpoints "end date, export window, deletion run, and certificate on the new days; the deletion summary on `Tenant` and `listTenantDeletionRuns`; the urgent deletion email", size M) and billing and support become rows 13 and 14; the heading reads "Operator API, phases 10 to 14", the split sentence names phase 12 (added 2026-12-24 at the owner's decision) and links this plan, and the billing entry records the two tenant kinds for phase 13 (a paid tenant with a contract record, a trial tenant for a potential customer; phase 13 planning settles trial length, seat limit, and how a trial ends or converts, qualifying the PRD default "no ready tenant without a contract record"); every mention listed under "Mentions of phase 12 and 13" is renumbered except migration 0038, which is never edited; `.product-sync` says `phase: 12` / test: `grep -rniE 'phase 1[234]' docs src test contracts migrations` finds only mentions that mean the phase they name, plus migration 0038's header and the retro line left as written; `pnpm check` passes / needs: none
- [x] T5 Comments name the day by its role - done when: every comment listed under "Comments (T5)" names the day as "the last read-only day" or "the deletion day" and points at `tenant-lifecycle.ts`, with no behaviour change / test: `pnpm check` passes; a grep of `src/` for `\bday (2[0-9]|3[0-9])\b` outside `tenant-lifecycle.ts` and the `*.test.ts` files (T6 rewords those) finds nothing / needs: none
- [x] T6 Tests seed the end window by name - done when: `tenant-lifecycle.ts` exports its day constants, `test/support/tenant-lifecycle.ts` has the named helpers (see Defaults taken), every test file listed under "Tests" except the two hand-written tables and the closing-day block of `test/tenant-read-only.test.ts` seeds through them, `test/demo/phase-11.test.ts` included (offsets, titles, and header comment by role), and test titles and comments name days by role; codebase.md section 8 states the rule / test: `pnpm check` passes whole, twice, outside VS Code (it touches about 20 test files, and every case in them counts); check: shift `DELETION_DAY` by one with the helpers following, and the TS hand-written table and the closing-day block fail while the helper-based tests that do not read the database's due rule still pass, which shows the helpers carry the rule (tests that read `tenant_deletion_due` fail too, since the SQL rule did not move) / needs: none
- [x] T7 Contracts for the new days - done when: `openapi.yaml` 0.22.0 and `operator.yaml` 0.9.0 carry the B2 changes of the Mini design at every line listed; the two `handoff` issues are drafted with one example each (a tenant ended on 2027-03-01: `deletesOn` 2027-03-31, `readOnlyUntil` 2027-03-30) and open when B2 merges / test: `redocly lint` on both contracts reports no errors; `pnpm vitest run src/platform/contract test/contract-coverage.test.ts` passes / needs: T1
- [x] T8 The day rule moves, in SQL and TypeScript together - done when: migration 0043 replaces `tenant_deletion_due` (header states it supersedes the day comments of 0038 and 0041); 0043 also replaces `delete_tenant_audit_events` with `CREATE OR REPLACE`, same signature, `search_path`, and grants, reading the tenant row `FOR NO KEY UPDATE` and using `pg_catalog.now()` and `pg_catalog.set_config()` (the app's caller `deleteTenantData` already holds that lock, so there is no new wait); `deletionOverdueFrom` and the overdue alert are removed, so only the first failure alerts; `tenant-lifecycle.ts` reads 30, 31, and 24; both land in one commit, since either alone fails the suite; `test/demo/phase-11.test.ts` passes with no edit in this task; guards changed: the SQL rule, the end-date trigger's due check, the TS boundary used by the gate, the session hook, sign-in, the export window, and the reminder window; guard added: the row lock in `delete_tenant_audit_events` / test: `test/audit-deletion-path.test.ts`'s table rewritten by hand around 00:00 Riyadh of day 31 (day 31 of 2027-03-01: 2027-03-30T20:59:59Z false, 21:00:00Z true), compared with both rules; `tenant-lifecycle.test.ts` table at day 30 23:59 and day 31 00:00, reminder day 23 none and day 24 one; the closing-day block of `test/tenant-read-only.test.ts` rewritten by hand for an end date of 2026-11-08 (`deletesOn` 2026-12-08, 2026-12-07T20:50:00Z on day 30, 2026-12-07T21:10:00Z on day 31): day 30 reads and signs in, day 31 is 401; `delete-due-tenants.test.ts` day 30 nothing, day 31 deletes; the trigger refuses moving a date whose day 31 has come and accepts one on day 30; the owner connection clears a due `ends_on` without committing, a member calls `delete_tenant_audit_events`, and the call waits and then, after the commit, is refused with 55000; `delete-due-tenants.test.ts`: only the first failure alerts, and a tenant whose `deletion_failed_at` is before 00:00 of day 31 and fails again from day 31 alerts no one; mutations: removing `FOR NO KEY UPDATE` from 0043 fails the waiting-call case, restoring the overdue alert fails the no-second-alert case, `+ 30` to `+ 29` in 0043 fails the SQL table, `DELETION_DAY` to 30 fails the TS table, `READ_ONLY_LAST_DAY` to 29 fails the day 30 read case, the reminder start to 23 fails the day 23 case / needs: T6, T7
- [x] T9 Tenants ended under the old rule - done when: no data migration, and a new `test/end-timeline-existing-data.test.ts` pins the behaviour with end dates seeded as the owner relative to `liveDay(db)` / test: (1) an end 28 days back with no marks (old day 29) is read-only, the GC signs in and gets the export link, the sweep deletes nothing, and a cancel succeeds and deletes nothing; (2) an end 29 days back with `deletion_attempts` 2, `deletion_failed_at` set, and `deletion_next_at` an hour on (old hourly retry): the sweep does nothing, and `cancelTenantEnd` and `setTenantEndDate` are 409 `invalid_transition` and write nothing; (3) an end 30 days back is due by the database and the sweep deletes it with its certificate; (4) the tenant of (2) on day 31: the sweep runs it and deletes it, with the tombstone's dates from the run / needs: T8
- [x] T10 Docs for the new days - done when: operator-design.md section 6 (only the first failure alerts), design.md, codebase.md sections 2 and 7, and the roadmap's FR-8.12c line and `exports/` rule wording ("longer than the 30 days from the earliest build on day 1 to the last download on day 30") match the code / test: docs match the code by grep; `pnpm check` passes / needs: T8, T9
- [x] T11 Operator contract for the retries and the stop - done when: `operator.yaml` 0.10.0 carries the B3 changes of the Mini design, with `TenantState` unchanged and `deleting` described as lasting until an attempt succeeds; its `handoff` issue is drafted with one example of the urgent email and the `tenant.deletion_stopped` event, and opens when B3 merges / test: `redocly lint`; the contract tests pass / needs: T10
- [x] T12 Daily retry, the cap, and the stop - done when: migration 0044 adds `deletion_stopped_at` and the new template to the outbox check; `recordDeletionFailure` sets the next 00:00 Riyadh, keeps alerting only on the first failure, and at `deletion_attempts >= 6` stops; `delayDeletionRetry` uses the next 00:00 Riyadh on the database clock; the due list skips a stopped tenant; `DELETION_RETRY_MS` is gone; guards added: the cap, the stop filter, the daily schedule / test: `delete-due-tenants.test.ts` with a bucket that refuses: day 31 alerts the active Owners once; a pass at 23:59 of day 31 does not retry and one at 00:00 of day 32 does; days 32 to 35 fail with no alert and no operator event; the day 36 failure stops; a pass on day 37 runs nothing; `deletion_attempts` is 6; a success on day 33 deletes with the certificate; the fallback case sets the next Riyadh midnight; a legacy tenant (T9 case 2) stops after 4 more failures; mutations: the cap removed (a seventh attempt runs), the stop filter removed (day 37 runs), next midnight replaced by one hour (the 23:59 case retries) / needs: T11
- [x] T13 One record per attempt - done when: migration 0045 adds `tenant_deletion_runs` as in the Mini design; `deleteTenantData` opens the record in the transaction that adds one to `deletion_attempts` and closes it as `succeeded` in the transaction that sets `deleted_at`; `recordDeletionFailure` closes it as `failed`; the deletion step closes every open record through `recordDeletionFailure` before it reads the due list; the table is in `TENANT_KEPT_TABLES` with its reason and `result` in `ERASURE_COLUMNS`; guards added: the open-record close, the one-open-record index, the success record in step 3's transaction / test: `delete-tenant-data.test.ts`: a success leaves one `succeeded` record after every tenant row is gone, and a step 3 that throws leaves the record open and no `deleted_at`; `delete-due-tenants.test.ts`: three failed passes leave three `failed` records and `deletion_attempts` equals their count; a run killed after its first step (the store wrapper throws an uncatchable stop, or the record is left open by hand) is closed as `failed` by the next pass, which then does not retry before the next 00:00 Riyadh and sends the first-failure alert if it was the first; a second open record for the same tenant is refused by the index; `test/tenant-deletion-schema.test.ts`, `test/erasure-leaves-no-trace.test.ts`, and `test/database-roles.test.ts` pass with the table classified; mutations: the open-record close removed fails the killed-run case, the success close moved out of step 3's transaction fails the throwing-step case, the table removed from `TENANT_KEPT_TABLES` fails the schema test / needs: T12
- [x] T14 The urgent email - done when: `tenant_deletion_stopped` is an operator template in English and Arabic with the subject and text of the default, queued once per active Owner in the stop's transaction with `tenant.deletion_stopped { attempts }`; `tenant_deletion_failed`'s text says once a day for 5 days and 35 days; guard added: the stop email is sent once / test: `operator-email-templates.test.ts` (both languages, the link, no tenant name, person, or date); `delete-due-tenants.test.ts` the stop delivers one urgent email to each active Owner and none to an invited, deactivated, or Billing operator, and a second pass sends none; mutation: the stop email queued on every failure past the cap fails the second-pass case / needs: T13
- [x] T15 Docs for the retries, the records, and the stop - done when: operator-design.md describes the daily retry, the cap, the stop, the run records and how a crashed run is closed, the urgent email, and the engineer's steps to clear the stop; codebase.md section 7 follows; in the amendment of ADR 0016, the sentence "The daily retries, the stop, and the attempt records are not built yet; until they are, a failed run is retried hourly with no limit." is removed; in the amendment of ADR 0017, the sentence "The daily retries, the stop, the attempt records, and the new handling of a stored export are not built yet; until they are, the code follows the decision above for them." is reworded to name only the new handling of a stored export / test: docs match the code; `pnpm check` passes / needs: T14
- [x] T16 Operator contract for the deletion record - done when: `operator.yaml` 0.11.0 adds `Tenant.deletion` (nullable) with the three examples of the Mini design, the operation `listTenantDeletionRuns` with its reply, its 404, and its row in the permission table; its `handoff` issue is drafted with the retrying, stopped, and deleted examples and one attempt list, and opens when B4 merges / test: `redocly lint`; `test/contract-coverage.test.ts` fails until T18 serves the operation and passes after; the contract tests pass / needs: T15
- [x] T17 The deletion summary on the tenant page - done when: `getTenant` and `listTenants` answer `deletion` derived from the tenant row as in Defaults taken, with no new query / test: `tenant-view.test.ts`: null before any attempt and while the first attempt is open; the three contract examples from seeded facts; a legacy tenant with attempts and no records shows failed with its attempts; the page's query count unchanged; `list-tenants.test.ts`: the same summary for each row with the list's query count unchanged; guard changed: `nextRunAt` null when stopped or deleted; mutation: `nextRunAt` read without the stop check fails the stopped example / needs: T16
- [x] T18 The attempt list - done when: `listTenantDeletionRuns` serves `GET /tenants/{id}/deletion-runs` to Owner, Support, and Billing, newest first, with no tenant content; operator-design.md and codebase.md section 7 follow; guard added: the operation's permission / test: a new test next to the query: an unknown tenant is 404, a tenant that never ran answers an empty list, a stopped tenant answers 6 `failed` records newest first, a deleted tenant answers its records with the last `succeeded`, an open record has null `finishedAt` and `result`; `test/operator-permissions.test.ts` covers the operation; `test/operator-no-content.test.ts` finds no tenant content in its reply; `test/operator-deleted-tenant.test.ts` reads it on a tombstone; mutation: the permission removed fails the permission test / needs: T17
- [x] T19 One key per build and the discard list - done when: migration 0046 adds `tenant_export_discards`; the build stores at `exports/<tenantId>/<endsOn>/<buildId>/export.zip`; a build whose ready mark matches no row records its key as a discard; the table is in `TENANT_DATA_TABLES` and its text column in `ERASURE_COLUMNS`; guards added: the unique key, the orphan discard / test: `build-tenant-export.test.ts` two builds of the same date get different keys; a build cancelled in flight (the existing race, the store wrapper running the real cancel) leaves a discard row for its key; `test/tenant-deletion-schema.test.ts` and `test/erasure-leaves-no-trace.test.ts` pass with the table classified; mutations: a fixed key fails the two-builds case, the orphan discard removed fails the in-flight case / needs: T18
- [x] T20 The cancel deletes the export at once - done when: `cancelTenantEnd` records the cancelled date's key as a discard in its transaction and, after the commit, deletes the object under `S3_TIMEOUT_MS` and then the discard row; a store failure or timeout leaves the row and the reply is still 200; guard added: the discard insert / test: `cancel-tenant-end.test.ts` after a cancel no object sits under the build folder and no discard row is left; with a store that refuses or hangs past the timeout the cancel is 200 within the timeout plus a margin, the tenant is ready, and one discard row is left; mutation: the discard insert removed fails the hanging-store case / needs: T19
- [x] T21 The sweep finishes the discards - done when: a sweep step, in its own try, deletes up to 20 discards per pass oldest first, each object before its row, each call under `S3_TIMEOUT_MS`; `openapi.yaml` 0.22.1 (patch) updates the example key; operator-design.md, codebase.md, and the roadmap's `exports/` paragraph follow, and phase 11's deferred item "delete the stored archive when an end is cancelled" is marked done; in the amendment of ADR 0017, what T15 left of the sentence "The daily retries, the stop, the attempt records, and the new handling of a stored export are not built yet; until they are, the code follows the decision above for them." (the new handling of a stored export) is removed, and the sentences "Phase 12 builds the changes below." and "The new days are built (migration 0043)." are reworded to say that all the changes below are built; guards added: object before row, the limit / test: `src/sweep/discard-exports.test.ts`: a left discard is deleted on the next pass; the same date set again and rebuilt keeps its new export while the old discard is deleted (the scenario Q2 (b) loses); a store still down leaves the row; a throwing step does not stop the tenant emails; mutations: row deleted before the object fails the store-down case, the key compared by date prefix fails the rebuilt case / needs: T20
- [x] T22 Phase demo - done when: `test/demo/phase-12.test.ts` runs the exit demo against a listening server at full password cost with the phase 11 demo's methods (`liveDay(db, { atDatabaseNow: true })` read once in `beforeAll`, the server started once without a sweep, the sweep's pass called from the test, each later day reached by moving `ends_on` and the rows that name it, plus `deletion_failed_at`, `deletion_next_at`, and the run records' `started_at` and `finished_at` on the retry days, back through the owner connection, and no guard changed); tenant A (made-up name, reserved domain) is ended today by an Owner, its export is built and announced, its contact gets the reminder on day 24, its GC signs in and downloads the export on day 30, sign-in is 401 on day 31, its first run fails against a store that refuses deletes and both active Owners get `tenant_deletion_failed` while an invited Owner and a Billing operator get nothing, a second pass on day 32 after its retry runs nothing, days 32 to 35 fail with no email, on day 33 `getTenant` shows `deleting` with `deletion` failed, 3 attempts, `nextRunAt` at 00:00 Riyadh of day 34, and `stopped` false, the day 36 failure delivers the urgent email to each active Owner, `getTenant` then shows `deleting` with failed, 6 attempts, `nextRunAt` null, and `stopped` true, `listTenantDeletionRuns` answers 6 `failed` records newest first, and a pass on day 37 runs nothing (`deletion_attempts` 6, still 6 records, no new email); tenant B is due on day 31 with a working store and is deleted with no tenant row or stored object left, its contact gets the certificate with the deletion date and the backup expiry date, `getTenant` shows `deleted` with succeeded and 1 attempt, and `listTenantDeletionRuns` answers its one `succeeded` record; tenant C is ended today, its export is built, an Owner cancels through the operator host, and no object is left under `exports/<tenantId>/` and no discard row is left; `test/demo/phase-11.test.ts` is not edited / test: itself, green in CI, and both demos pass in one full `pnpm check` run outside VS Code / needs: T18, T21

## Slices

Each slice is one branch and one PR into `dev`, reviewed as a whole.
Estimates count source files, one test file per command or guard, docs, and contracts; lockfiles and `schema.ts` are not counted.

| Slice | Branch | Tasks | Ends in | Changed files (estimate) | Contract change |
|---|---|---|---|---|---|
| A. Decisions and wording | `feat/phase-12a-docs` | T1 to T5 | The roadmap names phase 12 and renumbers billing and support; the PRDs, ADRs, and retro state the owner's decisions; no comment in `src/` states a stale day | 24 (this plan, 3 ADRs, 2 PRDs, roadmap, phase-11.md, codebase.md, operator-design.md, `.product-sync`, `test/support/tenant-kept-tables.ts`, 12 source comments) | none |
| B1. Test days by name | `feat/phase-12b1-test-days` | T6 | The suite, the phase 11 demo included, seeds every end window by name and is green with no behaviour change | 24 (lifecycle constants, the support helper, about 21 test files, codebase.md) | none |
| B2. The new days | `feat/phase-12b2-days` | T7 to T10 | A tenant reads through day 30 and is deleted on day 31 | 17 (migration, lifecycle, `record-deletion-failure.ts`, 6 test files, the existing-data test, 2 contracts, 4 docs, plus the support helper if it changes) | `openapi.yaml` 0.22.0 and `operator.yaml` 0.9.0, both minor with handoffs |
| B3. Retries, attempt records, and the stop | `feat/phase-12b3-stop` | T11 to T15 | A failing deletion retries daily, records each attempt, closes a crashed one as failed, and stops after 5 retries with an urgent email | 23 (2 migrations, 6 source files, `erasure-columns.ts`, 4 test files, 3 schema and role tests if their lists need an entry, the support helper and `tenant-kept-tables.ts`, contract, 2 docs, 2 ADRs) | `operator.yaml` 0.10.0 minor with handoff |
| B4. The deletion record for operators | `feat/phase-12b4-deletion-record` | T16 to T18 | The tenant page shows the deletion summary and operators read the attempt list | 15 (5 source files with the new query, 7 test files with the new one, contract, 2 docs) | `operator.yaml` 0.11.0 minor and 0.11.1 patch with one handoff |
| B5. Cancelled exports and the demo | `feat/phase-12b5-discards` | T19 to T22 | A cancel removes the export file at once, the sweep finishes any it could not, and the phase 12 demo runs the whole timeline | 20 (migration, 6 source files, 1 new command and its test, 4 test files, the demo, contract, 3 docs, 1 ADR, this plan's exit ticks) | `openapi.yaml` 0.22.1 patch |

- A carries this plan, so the plan and the owner's decisions merge together, the roadmap names phase 12 before any code, and the comments lose their numbers before any number moves.
- B1 comes before B2 because it changes about 21 test files with no behaviour change, so B2's diff is the rule and its proofs only; it is also the slice where a missing helper shows as a failing test, not a wrong day, and where the phase 11 demo stops naming day numbers.
- B2 is the riskiest slice (the guard of ADR 0016 moves) and is reviewed alone; B3 to B5 build on its days.
- B3 and B4 were one slice of about 28 files by the count with readers and tests, so they are cut before building: B3 writes the records and the stop, B4 reads them for operators, and each has its own contract version and handoff.
- B5 comes last because its demo needs every behaviour of B2 to B5; at 20 files it holds the demo without a slice of its own.

## Endpoints this phase delivers, in order

One operation is added (`listTenantDeletionRuns`, B4) and none is removed; the others change what they answer.

1. Tenant host (B2): `GET /me` (`tenant.deletesOn` is day 31), `getTenantExport` (answers through day 30), sign-in and sessions (refused from day 31).
2. Operator (B2): `getTenant` and `listTenants` (`readOnlyUntil`, `deletesOn`, the state days), `setTenantEndDate` and `cancelTenantEnd` (allowed through day 30).
3. Operator (B3): no reply changes; the operator record gains `tenant.deletion_stopped`, and the urgent email links to `/tenants/<id>`.
4. Operator (B4): `getTenant` and `listTenants` gain `Tenant.deletion`; the new `listTenantDeletionRuns` (`GET /tenants/{id}/deletion-runs`).
5. Operator (B5): `cancelTenantEnd` deletes the export at once, with its reply unchanged; tenant `getTenantExport`'s example key gains the build folder.

## Risks

- The new migration replaces a function that a guard and a trigger call; if `CREATE OR REPLACE` dropped the ACL or the `search_path`, the member could no longer call it or the temp-table attack of phase 11 returns; the catalogue walk and the temp-table tests of `test/database-roles.test.ts` and `test/audit-deletion-path.test.ts` must stay green, and T8 re-runs them under the mutation.
- `tenant_deletion_due` is `IMMUTABLE` and its result for the same inputs changes; no index, generated column, or check uses it today (grep of migrations 0038 to 0042), and a later one must not, or the replace leaves stale stored values.
- During a deploy the migration runs before the new code starts, so for a moment old code says day 29 while the database says day 31: old sessions close two days early and old code cannot delete early, since both the due list and the audit function read the database; the safe direction, no step needed.
- A tenant whose run began under the old rule can be readable again on days 29 and 30 with some of its files already removed; only development databases can hold one, and T9 pins what it does; trigger to make a begun run close the tenant in `tenantAccessAt`: a deployed environment holds such a tenant.
- If `recordDeletionFailure` keeps failing for a run that began, its record stays open and the tenant is never retried, stopped, or alerted; for a run that never began, the daily tries go on and nothing is counted; the only sign is the error log line of each pass or try (Deferred hardening).
- The urgent email rides the operator outbox; if mail is down on day 36, it is retried with the outbox's schedule, and the summary's `stopped` on the tenant page is the second sign (Q1).
- Closing every open record as failed relies on the sweep's advisory lock being the only way a run starts; a caller of `deleteTenantData` outside the sweep, or a pass that loses its lock while a run is still working, would see a live run as crashed and record a false failure; the advisory lock is held on one connection while the work uses others, so if that one connection drops, another instance can mark a live run failed, and a failure of that live run can then be counted a second time only when the run crossed midnight (Riyadh time), or when a stop was cleared before it failed; trigger to close only records older than a time bound: any caller of `deleteTenantData` outside the sweep, or a second app instance in a deployed environment.
- A tenant ended under the old rule can have `deletion_attempts` above the number of its records, so its attempt list is shorter than its summary's `attempts`; only development databases can hold one, and T17 pins its summary.
- The summary and the records are written by the same transactions but read from different places (the tenant row and `tenant_deletion_runs`); a later path that writes one without the other makes the page and the list disagree, which T13's pin of `deletion_attempts` against the record count catches.
- The run records are a new kept table whose rows outlive the tenant; if a later change adds tenant content to them (an error text, a file name), the deletion would keep that content; `test/operator-no-content.test.ts` and the "no failure reason" default guard it.
- B1 changes the seed of about 21 test files at once; a helper with an off-by-one would move many tests to a wrong day silently, which T6's check (shift the constant, only the hand-written tables and the closing-day block fail) is there to catch.
- The tests that read the database's date (`liveDay`) keep their one-case window at Riyadh midnight; B2 adds cases at 23:59:59 of day 30 that must use hand-written instants against `tenant_deletion_due(date, timestamptz)`, never the live clock.
- The phase 12 demo walks one tenant through 37 days in one run; a run that crosses 21:00Z (Riyadh midnight) moves the database's day under it, as in the phase 11 demo, and the demo states that limit in its header rather than guarding it.
- A frontend that hard-coded "28 days" or "day 29" shows wrong words; the B2 handoffs give the example dates, and the contracts say the values are derived.
- Q2 (c) adds a store call to the operator's cancel request; the reply can take up to `S3_TIMEOUT_MS` (5 s) longer when the store is slow, which the operator screen should show as a normal wait.

## Deferred hardening (each with the trigger that brings it back)

- A cancel sent as direct SQL, begun before midnight, that waits behind `delete_tenant_audit_events` still passes the end-date trigger, since the trigger reads `now()`, the transaction's start; the app is covered by the `deletion_attempts` mark: trigger, any writer of `ends_on` outside `setTenantEndDate` and `cancelTenantEnd` (candidate fix: `clock_timestamp()` in the trigger).
- An operator command `retryTenantDeletion` for a stopped tenant: trigger, the first tenant that reaches the stop outside tests, or an Owner asks for it.
- The deadline date in the urgent email (needs data on the operator outbox row): trigger, the owner asks for it.
- A begun deletion run closes the tenant regardless of the day (`tenantAccessAt` reading `deletion_attempts`): trigger, a deployed environment holds a tenant whose run began before its deletion day.
- A backoff or a skip per discard row: 20 or more of the oldest discards that always fail would hide every newer one, and one that always times out ends the step for all newer ones.
  Neither is expected while the store is healthy: the app writes the keys, deleting an absent object succeeds, and no object lock or per-key rule is set, so a refusal hits every `exports/` key alike and clears for all of them.
  Trigger: `sweep: removing a discarded export failed` repeats for the same key in a deployed environment with the store healthy.
- A build that another instance's deletion run overtakes: a file stored after the run emptied `exports/<tenantId>/` but before it removed the rows loses its export row or its discard row with the object still stored (the bucket rule is then the only backstop): trigger, a second app instance in a deployed environment.
- Pagination of `listTenantDeletionRuns`: trigger, a tenant with more than 50 records (the stop bounds a tenant at 6 records, plus one for each stop an engineer clears).
- A failure reason on each run record, kept free of tenant content: trigger, an operator asks why a run failed.
- A time bound on closing open records (only those older than the longest run): trigger, any caller of `deleteTenantData` outside the sweep, or a second app instance in a deployed environment (a dropped lock connection lets it mark a live run failed).
- An alert when a failed run cannot be recorded (today only log lines, and a tenant whose record stays open is never retried, stopped, or alerted): trigger, `sweep: recording a failed deletion failed` in a deployed environment, or a tenant still `deleting` after day 36 that is not stopped.
- A silent network drop of the sweep's lock connection (no close reaches the process): the pass keeps believing it holds the lock until the socket reports the drop, and the unlock at its end can wait on TCP: trigger, a pass that stays unfinished, or a shutdown that hangs on one, in a deployed environment, or the database moving to another host than the app (candidate fix: TCP keepalive and a query deadline on the pool).
- Phase 11's deferred list stays as written there, except "delete the stored archive when an end is cancelled", which B5 does.

## Handoff drafts, slice B2

Both open on watheeq-front with the label `handoff` when slice B2 merges; the backend PR number is added then.

### Draft 1

Title: `handoff: tenant contract 0.22.0, 30 read-only days and deletion from day 31`

`contracts/openapi.yaml` goes from 0.21.1 to 0.22.0 (minor: no shape changes, but the dates mean something new).
This is slice B2 of phase 12.

#### What changed

- An ended tenant is read-only for 30 days, days 1 to 30 counting the end date as day 1 (was 28).
- `getTenantExport` answers through day 30.
- `Me.tenant.deletesOn` is day 31, the end date plus 30 days (was day 29).
- From day 31 the tenant has no sessions and no sign-in.
- A tenant that already has an end date follows the new days.
- The `MeRequester` and `MeGc` examples now carry `tenant.state` and `tenant.deletesOn`.

#### Breaking changes

None in shape.
A screen that states "28 days" or "day 29", or works out a date from them, is now wrong.

#### Example

`GET /me` for a tenant ended on 2027-03-01, on any of its read-only days, through 2027-03-30 (fields not shown are unchanged):

```json
{ "tenant": { "id": "01933b6e-0000-7000-8000-000000000001", "name": "Example Co", "state": "read_only", "deletesOn": "2027-03-31" } }
```

#### For the frontend

- Take the deletion date from `deletesOn`; do not calculate it.
- Change any text that says 28 days to 30 days.

### Draft 2

Title: `handoff: operator contract 0.9.0, 30 read-only days and deletion from day 31`

`contracts/operator.yaml` goes from 0.8.0 to 0.9.0 (minor: no shape changes, but the dates mean something new).
This is slice B2 of phase 12.

#### What changed

- `readOnlyUntil` is `endsOn` plus 29 days, and `deletesOn` is `endsOn` plus 30 days.
- `TenantState` `read_only` is days 1 to 30, and `deleting` starts on day 31.
- `cancelTenantEnd` works through day 30; from day 31, `cancelTenantEnd` and `setTenantEndDate` are 409 `invalid_transition`.
- `cancelTenantEnd` is also 409 `invalid_transition` for a tenant whose deletion run already began, even while it is `read_only` (development data only).
- The customer contacts get the reminder 7 days before deletion (day 24).
- `tenant.deleted` is written from day 31.
- `tenant.deletion_failed` is written on the first failed run only, and Owners are alerted once (the second alert on day 31 is gone).
- A failed run is tried again until one succeeds; a daily schedule with a limit comes in a later version.
- A tenant that already has an end date follows the new days.

#### Breaking changes

None in shape.
A screen that states "28 days", "day 22", or "day 29" is now wrong.

#### Example

`getTenant` for a tenant ended on 2027-03-01, during its read-only days (fields not shown are unchanged):

```json
{ "state": "read_only", "endsOn": "2027-03-01", "readOnlyUntil": "2027-03-30", "deletesOn": "2027-03-31", "deletedOn": null, "backupsExpireOn": null }
```

#### For the frontend

- Show the dates from the reply; do not calculate them.
- Change the text of the end and cancel screens to 30 days and day 31.

## Handoff draft, slice B3

Opens on watheeq-front with the label `handoff` when slice B3 merges; the backend PR number is added then.

Title: `handoff: operator contract 0.10.0, daily deletion retries and the stop`

`contracts/operator.yaml` goes from 0.9.0 to 0.10.0 (minor: a new event action and a new email that links to the tenant page).
This is slice B3 of phase 12.

#### What changed

- A failed deletion run is retried once a day, at 00:00 Riyadh time, at most 5 times (was: tried again until one succeeds).
  A failure recorded after that time is retried at once, still at most one run per Riyadh day, except the run after Watheeq clears a stop.
- A run that fails before it can begin counts as one of the runs.
- When the fifth retry fails, the retries stop.
- At the stop, every active Owner gets the urgent email `tenant_deletion_stopped`, which links to `/tenants/<id>`.
- At the stop, the operator record gets the new action `tenant.deletion_stopped` with `attempts`, and `operator` is null.
- The tenant stays `deleting` until a run succeeds, also after the stop.
- `TenantState` is unchanged, and no operation or reply shape changes.

#### Breaking changes

None.
A screen that says a failed deletion is retried until it succeeds is now wrong.

#### Example

A tenant ended on 2027-03-01 whose six deletion runs all failed, the last one on 2027-04-05 Riyadh time.

The urgent email is in Arabic and English, its subject starts with "URGENT" and "عاجل", it names no tenant, person, or date, and it links to this page:

```
<OPERATOR_APP_BASE_URL>/tenants/01933b6e-0000-7000-8000-000000000001
```

The event in `listOperatorEvents`:

```json
{ "id": "01933b6e-0000-7000-8000-0000000000e1", "action": "tenant.deletion_stopped", "operator": null, "tenantId": "01933b6e-0000-7000-8000-000000000001", "targetType": "tenant", "targetId": "01933b6e-0000-7000-8000-000000000001", "data": { "attempts": 6 }, "at": "2027-04-04T21:00:04Z" }
```

#### For the frontend

- Open `/tenants/<id>` from the urgent email too, with sign-in first and a return to the page.
- Show `tenant.deletion_stopped` in the operator record; a client that does not know it shows the raw text.
- Do not say that a failed deletion is retried until it succeeds.

## Handoff draft, slice B4

Opens on watheeq-front with the label `handoff` when slice B4 merges; the backend PR number is added then.

Title: `handoff: operator contract 0.11.1, the deletion record of a tenant`

`contracts/operator.yaml` goes from 0.10.0 to 0.11.1 (0.11.0 minor: a new field and a new read-only operation; 0.11.1 patch: the operation is served).
This is slice B4 of phase 12.

#### What changed

- `Tenant` gains `deletion`, so `getTenant`, `listTenants`, and every other reply that is a `Tenant` carry it.
- It is `{ result, attempts, lastRunAt, nextRunAt, stopped }`, and null until the first counted deletion run has ended and been recorded.
- `attempts` counts the runs so far, one still working among them.
- `lastRunAt` of a run that died is when a later pass recorded it as failed.
- `lastRunAt` of a deleted tenant is the time it was marked deleted, on the database clock, so it can differ slightly from the `finishedAt` of the newest record.
- `nextRunAt` can be in the past: that retry is due or already working, and the sweep takes it up on a coming pass.
- `nextRunAt` is null when deleted, when stopped, and after Watheeq clears a stop, until the run that follows has ended.
- The new operation `listTenantDeletionRuns` (`GET /tenants/{id}/deletion-runs`, Owner, Support, and Billing) lists one record per run, newest first, without pagination, and 404 for an unknown tenant.
- A record is `{ id, startedAt, finishedAt, result }`, with `finishedAt` and `result` null while it is open.
- A tenant whose runs started under the old hourly retry can have more `attempts` than records.
- A deleted tenant's records need not hold a `succeeded` one, in the rare case of a run recorded as `failed` while it was still working.

#### Breaking changes

None.

#### Example

`deletion` of a tenant ended on 2027-03-01 (fields of `Tenant` not shown are unchanged).

Retrying, `state` is `deleting`:

```json
{ "deletion": { "result": "failed", "attempts": 3, "lastRunAt": "2027-04-01T21:00:04Z", "nextRunAt": "2027-04-02T21:00:00Z", "stopped": false } }
```

Stopped, `state` is `deleting`:

```json
{ "deletion": { "result": "failed", "attempts": 6, "lastRunAt": "2027-04-04T21:00:04Z", "nextRunAt": null, "stopped": true } }
```

Deleted, `state` is `deleted`:

```json
{ "deletion": { "result": "succeeded", "attempts": 2, "lastRunAt": "2027-03-31T21:00:06Z", "nextRunAt": null, "stopped": false } }
```

The attempt list of that deleted tenant:

```json
{ "items": [
  { "id": "01933b6e-0000-7000-8000-0000000000d2", "startedAt": "2027-03-31T21:00:01Z", "finishedAt": "2027-03-31T21:00:06Z", "result": "succeeded" },
  { "id": "01933b6e-0000-7000-8000-0000000000d1", "startedAt": "2027-03-30T21:00:01Z", "finishedAt": "2027-03-30T21:00:04Z", "result": "failed" }
] }
```

#### For the frontend

- Show the summary on the tenant page and make a stopped deletion stand out.
- Do not show a past `nextRunAt` as a missed run; show it as due.
- Show an open record as not finished yet, with its `startedAt`, and do not claim it is running: the run is working, or it died and no later pass has closed it yet.
- `finishedAt` of a run that died is when a later pass closed it.
- Show the runs from `listTenantDeletionRuns`, and do not count them to get `attempts`.

## Notes for the retro

- This plan was written on 2026-12-24 as `docs/plans/tenant-end-timeline.md`, a feature between phases, and moved here the same day when the owner made it phase 12; billing moved to phase 13 and support to phase 14.
- After gate 1 the owner replaced Q1's resolution the same day; the stop and its records grew from one slice of 19 files to two slices (B3, B4) of about 35 together, and the cancelled-export slice became B5 with its tasks renumbered T19 to T22.
- The slice A review changed T8: migration 0043 also replaces the audit function, and the overdue alert is removed there instead of in T12.
- T6 shift check (2026-12-24, run again after the slice B1 review): with `DELETION_DAY` alone moved from 29 to 30, 22 cases failed and 5014 passed.
  They are the two hand-written tables (12 in `tenant-lifecycle.test.ts`, 5 in `test/audit-deletion-path.test.ts`), the 3 cases of the closing-day block in `test/tenant-read-only.test.ts`, and the 2 overdue-alert cases of `delete-due-tenants.test.ts`, whose seed (`deletionDay + 1`) now follows the shift while `deletionOverdueFrom` does not.
  The five SQL table cases fail because each also compares `deletesOnOf`.
  No helper-based test that reads `tenant_deletion_due` failed, against T6's expectation, since a one-day later seed is still due by the unmoved SQL rule.
  The first run of T6 also failed three helper-based cases (two in `test/tenant-read-only.test.ts`, one in `queue-deletion-reminders.test.ts`) that took the end of the last read-only day from `deletionDay`; they then used `lastReadOnlyDay`, and the two in `test/tenant-read-only.test.ts` are hand-written again since the review.
- T6 dry run of T8's numbers (30, 31, 24, and `ends_on + 30` in the SQL function, temporary and on the test database only): 24 cases failed, 22 in the two hand-written tables and the two overdue-alert cases of `delete-due-tenants.test.ts`, which T8 removes with `deletionOverdueFrom`.
  That run predates the hand-written closing-day block; run again on `test/tenant-read-only.test.ts` alone with 30, 31, and 24 in TypeScript, the block's 3 cases fail too, and T8 rewrites them.
  With T8's literals in the block all 31 cases of the file passed, and `READ_ONLY_LAST_DAY` to 29 then failed 2 (the day 30 read case and the sign-in across midnight).
- Slice B1 review mutations (2026-12-24, each alone in `tenant-lifecycle.ts`, restored after):
  the read-only window, with `READ_ONLY_LAST_DAY` to 27, failed 2 of the 31 cases of `test/tenant-read-only.test.ts`, both in the closing-day block (`on the last read-only day reads and signs in; ...` and `signs in at 200 when the clock crosses midnight ...`);
  the closing boundary, with `DELETION_DAY` to 30, failed the block's 3 cases (those two and `refuses a session on the deletion day without touching it`);
  the overdue alert, with `deletionOverdueFrom` a day later or a day earlier, failed both overdue-alert cases of `delete-due-tenants.test.ts` (2 of 14 each time).
- T8 mutations (2026-12-24, each alone, restored after):
  the row lock, `FOR NO KEY UPDATE` removed from migration 0043 (caller `delete_tenant_audit_events`), failed the waiting-call case of `test/audit-deletion-path.test.ts` (1 of 28);
  the SQL rule and the end-date trigger's due check, `+ 30` to `+ 29` in 0043, failed 6 of 42 cases of `test/audit-deletion-path.test.ts` and `delete-due-tenants.test.ts`: the two 20:59:59 cases of the SQL table, the not-due refusal, the end date moved on its last read-only day (the trigger), and the two last-read-only-day sweep cases;
  the closing boundary, `DELETION_DAY` to 30, failed 14 of 61 cases of `tenant-lifecycle.test.ts` and `test/tenant-read-only.test.ts`, the TS table and the closing-day block among them;
  the read-only window, `READ_ONLY_LAST_DAY` to 29, failed 15 of 61 cases of the same files, among them the closing-day block's day 30 read case and the sign-in across midnight;
  the reminder window, `REMINDER_DAY` to 23, failed the day 23 case of `tenant-lifecycle.test.ts` (1 of 38, with `queue-deletion-reminders.test.ts`);
  the removed overdue alert, restored in `recordDeletionFailure`, failed `alerts no one when a tenant that failed before its deletion day fails again from it` of `delete-due-tenants.test.ts` (1 of 14).
- T9 (2026-12-24): the end dates are literal offsets from `liveDay(db)`, not day helpers, since they are old data that must not move with the rule; `docs/codebase.md` section 8 lists the file as an exception.
  In case 2, "the sweep does nothing" means nothing of the deletion run: the pass still builds the export and queues the notices of a read-only tenant.
  Also in case 2, `setTenantEndDate` to a later date is refused by its own read-only rule too, so only the cancel depends on the `deletion_attempts` mark.
- T9 mutations (2026-12-24, each alone, only the new file run, restored after; 4 cases):
  the constants of `tenant-lifecycle.ts` at 28, 29, and 22 (read by sign-in, the export link, and the sweep) failed cases 1 and 2;
  `tenant_deletion_due` in migration 0043 at `ends_on + 28` (read by the sweep's due list and `deleteTenantData`) failed cases 1 and 2;
  at `ends_on + 31` it failed cases 3 and 4;
  `facts.deletion_attempts > 0` removed from `requireDeletionNotStarted` (`tenant-access.ts`, reached from `cancelTenantEnd`) failed case 2, where the cancel resolved;
  `findNextTenantDeletionDue` (the sweep's caller) skipping tenants with earlier attempts failed case 4.
- Flake sighting (2026-12-24, T9 full check): both `pnpm operator:create-owner` cases of `src/operators/commands/create-owner.test.ts` passed the 5 s limit (2 failed, 5040 passed).
  Load average was 46 on 12 cores, from other projects' browser tests and type checks running on the same machine; each of these cases starts two `node` processes.
  Since then the two cases have the demos' 30 s limit (`DEMO_TEST_TIMEOUT`).
  `spawnSync` blocks the event loop, so that limit cannot stop a hung child; each child has its own 14 s limit and is killed with `SIGKILL`, and the case then fails with `spawnSync ... ETIMEDOUT`.
- Do not run `pnpm` or `pnpm exec` in the checkout while `check-commits.sh` runs.
  Its worktree links to the checkout's `node_modules`; a run of `pnpm` reinstalled them and broke that check.
- Slice B2 review (2026-12-24): the waiting-call case of `test/audit-deletion-path.test.ts` now uses `blockedOrSettled` of `test/support/lock-waiters.ts`.
  With `FOR NO KEY UPDATE` removed from migration 0043 it still failed (1 of 28, `'settled'` instead of `'blocked'`); restored after.
- T12 mutations (2026-12-24, each alone, restored after):
  the cap, `markTenantDeletionStopped` removed from `recordDeletionFailure` (caller: the sweep's deletion step), failed 3 of 18 cases of `delete-due-tenants.test.ts`: `stops when the fifth retry fails` (a seventh run began), `runs once more when the stop and the retry time are cleared`, and `stops a tenant that failed twice under the old hourly retry`;
  the stop filter, `deletion_stopped_at is null` removed from `findNextTenantDeletionDue` (caller: the sweep), failed `stops when the fifth retry fails` (1 of 18, 7 runs);
  the daily schedule, the next 00:00 Riyadh replaced by one hour in `recordDeletionFailure`, failed 2 of 18: `alerts every active Owner once in that pass` and `retries at the next 00:00 Riyadh and not before`;
  the fallback schedule, one hour in `delayTenantDeletionRetry` (caller: `delayDeletionRetry`), failed `stays contained when recording the failure fails too` (1 of 18);
  the midnight edge, `nextRiyadhMidnight` returning the same instant at exactly 00:00, failed `at exactly 00:00 Riyadh is the next 00:00 Riyadh` of `tenant-lifecycle.test.ts` (1 of 34).
  The database's copy of the midnight rule has no case at the edge itself, since the database's `now()` cannot be pinned.
- T13 (2026-12-24): a second run of a tenant whose record is open is now refused by the index, so the earlier case "two runs at once record one deletion" became two cases: the second run is refused while the first works, and a run that finishes after its record was closed and another run deleted the tenant records no second deletion.
  Tests that run the command again after a failed run now record the failure in between, as the sweep does.
  Migration 0045 revokes `DELETE` on the records from `watheeq_app`, and `test/database-roles.test.ts` lists that grant.
  A close that fails takes the same fallback wait as a failed run, so that tenant cannot take the pass's one deletion.
  The index also protects a died run: without the close step the due list would pick its tenant, the index would refuse the new run, and the sweep would record that as the failure.
  The close step is what reaches a died run that the due list does not pick in that pass, so the killed-run case seeds an older due tenant ahead of it.
- T13 mutations (2026-12-24, each alone, only the files named run, restored after):
  the open-record close, `closeUnfinishedDeletionRuns` removed from `deleteDueTenant` (caller: the sweep), failed 3 of 22 cases of `delete-due-tenants.test.ts`, the killed-run case among them;
  each close in its own try (caller: the close step), `recordDeletionFailure` called there without the catch and fallback wait, failed `that cannot be closed stops no other close and no other deletion` (1 of 22);
  the success record in step 3's transaction, the close moved before that transaction in `deleteTenantData`, failed 2 of 17 cases of `delete-tenant-data.test.ts`, the throwing-step case among them;
  the record opened with its attempt, the insert moved after the first transaction of `deleteTenantData`, failed the refused-second-run case (1 of 17);
  the failed close, removed from `recordDeletionFailure`, failed 16 of 39 cases of the two files;
  the failed close in the failure's own transaction, run outside it in `recordDeletionFailure`, failed 2 of 22 cases of `delete-due-tenants.test.ts`, the fallback case among them;
  the one-open-record index, `UNIQUE` removed from migration 0045, failed the refused-second-run case (1 of 17);
  the kept list, `tenant_deletion_runs` removed from `TENANT_KEPT_TABLES`, failed 1 of 2 cases of `test/tenant-deletion-schema.test.ts`;
  the grant, the `REVOKE DELETE` removed from migration 0045, failed 1 of 10 cases of `test/database-roles.test.ts`.
- T14 (2026-12-24): the stop runs only for a tenant not already stopped, so a failure recorded again for a stopped tenant adds no event and no email.
  A first failure that is also a stop (5 runs begun and none recorded) writes both events and queues both emails, as the Mini design says.
  The failure alert then says Watheeq retries for 5 days although the retries have just stopped; the urgent email beside it says so.
  A tenant whose attempts were counted under the old hourly retry can stop before the 35 days are over, and the urgent email then says the deadline has come; only development databases can hold one.
- T14 mutations (2026-12-24, each alone in `record-deletion-failure.ts` (caller: the sweep's deletion step), only `delete-due-tenants.test.ts` run, restored after):
  the stop email sent once, `facts.deletion_stopped_at === null` removed, failed `sends each active Owner one urgent email at the stop, and none after it` (1 of 25, 4 emails for 2);
  the stop in one transaction, its event and emails moved to a second transaction after the commit, failed 2 of 25, `stops, records the stop, and queues the urgent email together or not at all` among them.
- Slice B3 review (2026-12-24): a run that never began is now counted, the retry is computed from the run's start, both ends of a success record use the app clock, and a success clears the stop.
  A real `cancelTenantEnd` cannot commit between the due list and the lock in a test, since the database's clock cannot be moved before midnight, so the case clears the end date as the owner in a held transaction.
- Slice B3 review mutations (2026-12-24, each alone, restored after):
  the count, `markTenantDeletionAttempt` removed from `recordDeletionFailure` (caller: the sweep's deletion step), failed `is counted and recorded as failed, so it stops after 6 like any other` (1 of 27 of `delete-due-tenants.test.ts`);
  the due check, `!facts.due` removed there, failed `records nothing when the end is cancelled between the due list and the lock` (1 of 27);
  the stopped check of a run with no record, `facts.deletion_stopped_at !== null` removed there, failed `sends each active Owner one urgent email at the stop, and none after it` (1 of 27);
  the not-yet-stopped check of the stop, `facts.deletion_stopped_at === null` removed there, failed the same case, through a run begun outside the sweep on the stopped tenant (1 of 27);
  the retry from the run's start, `nextRiyadhMidnight(at)` instead of the start, failed the midnight-crossing case and the crash-closed-a-day-later case (2 of 29);
  the step 3 row lock, `findTenantRowForUpdate` removed from step 3 of `deleteTenantData`, failed only `makes a run wait while another is deleting, then records nothing more` (1 of 18 of `delete-tenant-data.test.ts`); the earlier late-run case passes without it.
- Slice B3 second review (2026-12-24): a failure of a run whose record another instance already closed is no longer counted again the same day.
  A run with no open record writes nothing while `deletion_next_at` is still ahead.
  The fallback `delayDeletionRetry` also sets that time, and does not interact: it leaves an open record open, which a later close counts as before, and a run that never began is tried again only once that time has passed.
- Slice B3 second review mutations (2026-12-24, each alone in `record-deletion-failure.ts`, only `delete-due-tenants.test.ts` run, restored after):
  the retry time check, `alreadyRecorded` removed from `recordDeletionFailure` (caller: the sweep's deletion step), failed `counts a live run once when another instance closed it as failed and it then fails the same day` (1 of 31);
  the deleted check, `facts.deleted_at !== null` removed there, failed `writes nothing` under `a failure recorded for a deleted tenant` (1 of 31);
  the stopped check and the due check of a run with no record, run again beside the new condition, each still failed its own case (1 of 31).
- Older bug outside slice B3, found in its second review and fixed on its own branch, `fix/db-connection-drop`: a dropped database connection ended the Node process.
  Root cause: `pg-pool` listens for errors only while a connection is idle in the pool, and `createPool` added no listener for a checked-out one, such as the sweep's lock connection.
  It was reproduced with the real server: ending the backend that held the sweep's lock exited the process with code 1.
  The owner decided on 2026-12-24 that a pass that lost its lock finishes the item in progress and leaves the rest to the next pass; a deletion already running is not cut.
  The final design: `createPool` keeps the open connections by backend pid, `withAdvisoryLock` reads the pid with the lock and answers `isHeld` from that record with no query, and a pass asks before each item and after each step.
  A query for it (the first fix ran `SELECT 1`) had no deadline on a half-open connection and cost a round trip for each item.
  The record is keyed by the pid and not by the `Db`, since a copy such as `db.withPlugin` shares the pool and no public API of Kysely links the two.
  A failed unlock is not thrown when the connection is gone, or the server's error is one that ends the session, so it never replaces the result or the error of the pass.
  Mutations (2026-12-24, each alone and restored after; `src/sweep/lost-lock.test.ts` run for the sweep ones, `src/platform/db` for the others):
  `whileHeld` removed at each caller (tenant emails, operator emails, contact emails, unfinished deletion runs, escalation candidates, purges, stale uploads), each failed only its own case (1 of 7 each);
  the after-step check removed from `pass`, failed all seven cases (7 of 7);
  the escalation log's `checked` set to the number listed, failed the escalation case (1 of 7);
  the listener of a checked-out connection removed from `createPool`, failed `survives a checked-out connection dying between two queries` and both `dropped after the process has heard` cases, with unhandled errors (3 of 15);
  the once-per-connection log removed there, failed `survives a checked-out connection dying between two queries` (1 of 15);
  the answer of `watchBackend` made always held, failed all seven lost-lock cases and the four drop cases of `advisory-lock.test.ts` (11 of 22, both runs together);
  the throw for an untracked backend removed, failed `refuses a database whose pool createPool did not build` (1 of 15);
  both conditions of the unlock removed from `withAdvisoryLock`, failed the four drop cases (4 of 15);
  the lost condition alone, failed the two `after the process has heard` cases (2 of 15);
  the session-ending condition alone, failed the two `before the process has heard` cases (2 of 15).
- T16 (2026-12-24): `listTenantDeletionRuns` is marked `x-status: planned`; T18 removes the mark, which bumps the contract to 0.11.1 (codebase.md section 9).
  Until then the `no operation is still planned` case of `test/operator-no-content.test.ts` fails.
  `deletion` is in `Tenant.properties` and not in `Tenant.required`, so replies still match before T17; T17 adds it to `required` in the change that sends it.
  The path parameter is `{id}`, as on every tenant path; the plan's text said `{tenantId}` and was corrected in the slice B4 review.
- T17 (2026-12-24): `deletion` comes from `summarizeDeletion` (`src/organization/core/deletion-summary.ts`), from the tenant row alone, so the page keeps its 7 queries; `Tenant.required` now holds it.
  It is also null for a row with a failure time and no counted run, which the old hourly retry could leave for a run that failed before it began, since `attempts` is at least 1 in the contract.
  A tenant deleted before the success cleared the retry time can still hold one, so `nextRunAt` checks the deletion as well as the stop.
  Guards, each removed alone in `summarizeDeletion`, counted over `tenant-view.test.ts` and `list-tenants.test.ts`, and restored:
  the stop check of `nextRunAt` failed `shows a stopped deletion with no next run` and `gives each row of a page its own deletion summary` (2 of 26);
  the deletion check of `nextRunAt` failed `shows a deleted tenant as succeeded` (1 of 26);
  the null until a run ended failed `is null before any run and while the first run is open` (1 of 26);
  the null with no counted run failed `is null when no run was counted` (1 of 26).
- T18 (2026-12-24): the contract is 0.11.1, since codebase.md section 9 bumps the patch for each operation that goes live, also within one slice.
  Owner, Support, and Billing are every operator role, so `listTenantDeletionRuns` checks no permission, as `getTenant`, and `operator-permissions.ts` gets no entry.
  The guard of "guard added: the operation's permission" is therefore the operator session the contract requires.
- T18 mutations (2026-12-24, each alone and restored after; 550 cases: `list-tenant-deletion-runs.test.ts`, `operator-routes.test.ts`, `src/platform/contract`, and the contract coverage, permissions, no content, deleted tenant, tenant isolation, host constraints, and import rules tests):
  the session, `security: []` added to the operation in `operator.yaml`, failed 2: the `as nobody` cell of `test/operator-permissions.test.ts` and the route test;
  the order, both `orderBy` removed from `findTenantDeletionRuns` (caller: `listTenantDeletionRuns`), failed 3: the stopped, the deleted, and the same-instant cases;
  the tie-break, `orderBy('id', 'desc')` removed there, failed the same-instant case (1);
  the tenant filter, `tenant_id` removed there, failed 5: every case of `list-tenant-deletion-runs.test.ts` but the unknown tenant;
  the 404 check, `findTenantRow` removed from `listTenantDeletionRuns`, failed 2: the unknown-tenant case and the route test.
- Slice B4 review mutations (2026-12-24, each alone and restored after; `list-tenant-deletion-runs.test.ts` and `test/operator-deleted-tenant.test.ts` run, 37 cases):
  the stop, `markTenantDeletionStopped` removed from `recordDeletionFailure` (caller: the test's six failed runs), failed `answers the 6 failed runs of a stopped tenant, newest first` (1 of 37);
  the success result, `summarizeDeletion` made to answer `failed` for a deleted tenant (callers: `getTenant` and `listTenants`), failed `getTenant and listTenants show it with its dates` of the deleted tenant (1 of 37).
- T19 (2026-12-24): the first version wrote the key on the row only at the ready mark, so a process that died mid-build left an object that no row and no discard named, and after a cancel nothing built would remove it.
  A follow-up the same day moved the key to the claim (see Defaults taken); no migration was needed, since the check of migration 0040 already allows a building row with a key.
  The orchestrator took that decision, for the owner to overrule.
  A discard the first version also recorded after any failed build went away with it.
  A discard can name a deleted tenant (its build finished after the deletion), so the discard step of T21 must not skip deleted or quiet tenants.
  A building row written before this task holds no key, so what its build stored is removed only by the tenant's deletion or the bucket's 35-day rule, a pre-deployment step (roadmap section 2); only development databases can hold one.
  A cancel or a later claim can remove a discard before the slower build has stored its object; that build records it again when its mark matches no row, so the object is left only if it dies or fails between the two.
  Older than this task: a cancel that committed between the sweep choosing a tenant and its claim left a row for the cancelled date, and the same date set again served its archive (fixed below).
- T19 mutations (2026-12-24, each alone, restored after; `build-tenant-export.test.ts` and `organization/routes.test.ts`, 55 cases, or `test/database-roles.test.ts`, 10 cases):
  the takeover discard, removed from `startExportAttempt` (caller: the sweep's export step), failed the died-build and failed-claim cases (2 of 55);
  the key match, removed from `markExportReady`, failed the case of the build from before a cancel (1 of 55);
  the reader's state condition, `status !== 'ready'` removed from `getTenantExport`, failed the building-row case of the route and the died-build case (2 of 55);
  the claim's transaction, removed from `buildTenantExport`, failed the failed-claim case (1 of 55);
  the discard of a mark that matched no row, removed from `buildTenantExport`, failed the cancelled-in-flight, before-a-cancel, and deleted-tenant cases (3 of 55);
  the key of each build, the build ID fixed in `newExportKey`, failed 3 of 55, the two-builds case among them;
  the unique key, `UNIQUE` removed from migration 0046, failed 7 of 55, `records a discarded key once` among them (the insert names the column in its conflict clause, so every record fails);
  the grant, `REVOKE UPDATE` removed from migration 0046, failed 1 of 10 cases of `test/database-roles.test.ts` (run before the follow-up, which did not touch it).
- Fix before T20 (2026-12-24): the claim now locks the tenant row `FOR SHARE` and builds only if the tenant still ends on the chosen date and is not deleted.
  `cancelTenantEnd`, `setTenantEndDate`, and `deleteTenantData` lock the same row `FOR NO KEY UPDATE`.
  Mutations, each alone and restored after, `build-tenant-export.test.ts`, 29 cases, all in `buildTenantExport` (caller: the test's direct call):
  the end date recheck removed failed 3 (the cancelled, moved, and in-flight cases);
  the `deleted_at` recheck removed failed 1 (the deleted case);
  the lock removed failed 1 (the in-flight case).
- T20 (2026-12-24): the object and discard removal is `removeDiscardedExport`, which T21's sweep step reuses; it throws, and each caller logs.
  `deleteObject` now ends after `S3_TIMEOUT_MS` as a whole, since the client's own timeout is per try and only for an idle connection.
  `cancelTenantEnd` takes the logger as its fourth argument; the route passes the request's logger.
  An upload that lands after the cancel's delete is left with a discard by the build's mark that matches no row.
  `setTenantEndDate` moves only an end that has not started, which has no export, so it needs no discard.
  One corner is left: a move whose transaction spans the Riyadh midnight that starts the old date can follow a claim for that date, and the row then stays.
  Ticked on the affected tests, typecheck, and lint; the full check runs on the slice's last commit.
- T20 mutations (2026-12-24, each alone and restored after; `cancel-tenant-end.test.ts`, `build-tenant-export.test.ts`, and `organization/operator-routes.test.ts`, 73 cases):
  the discard insert, removed from `cancelTenantEnd` (callers: the tests' cancels and the cancel route), failed the refusing, hanging, and route cases (3 of 73);
  the object delete, removed from `removeDiscardedExport` so the row goes without the object, failed 4: the exact-key case and those three;
  the order, the row deleted before the object in `removeDiscardedExport`, failed the same three (3 of 73);
  the time limit, the abort signal removed from `deleteObject`, failed the hanging case (1 of 73).
- T21 (2026-12-24): no path leaves a discard whose key a live export row holds, so no guard was added for it.
  Each build's key is new, a cancel records the key of the row it deletes, and a takeover records the earlier key in the transaction that replaces it.
  A build records its own key only when its mark matched no row.
  Ticked on the affected tests, typecheck, and lint; the full check runs on the slice's last commit.
- T21 mutations (2026-12-24, each alone and restored after; `discard-exports.test.ts` and `lost-lock.test.ts`, 14 cases, callers: the sweep's `tick`):
  the order, the row deleted before the object in `removeDiscardedExport`, failed 3: the store-down, the refused-file, and the same-date-rebuilt cases;
  the exact key, the delete made to take the whole end date folder there, failed 3: the same-date-rebuilt, the refused-file, and the 20-a-pass cases;
  the limit, `.limit` removed from `findOldestExportDiscards`, failed the 20-a-pass case (1);
  the lock check, `whileHeld` removed from `removeDiscardedExports`, failed the `discarded exports` case of `lost-lock.test.ts` (1);
  the stop at no answer, the `break` removed there, failed the store-down case (1);
  the step's own try, removed from the listing there, failed the cannot-be-listed case (1).
- T22 (2026-12-24): `test/demo/phase-12.test.ts` (8 cases) runs the exit demo against a spawned server at full password cost, with no guard added or changed; the demo showed no behaviour that differs from the plan or the contract.
  The tenants, their people, and the three active operators are made in the database, and the invited Owner is invited over HTTP; the sweep's pass is called from the test, with a store that refuses to delete tenant A's files only.
  A run that would start within a minute before Riyadh midnight waits for it to pass, since the database's date must stay the one the demo read; that wait has not run in any check.
  The tasks' "a second pass on day 32 after its retry" is built as written; days are moved only to the ones the task names.
  Time: about 10 to 13 s as a file (7 s of cases), against 9 s (6 s of cases) for phase 11's demo, each run alone.
- T22 mutations (2026-12-24, each alone and restored after; `test/demo/phase-12.test.ts`, 8 cases):
  the stop, the cap condition of `recordDeletionFailure` made never true (caller: the demo's sweep pass), failed the day 36 case (1 of 8);
  the cancel's delete, the `removeDiscardedExport` call removed from `cancelTenantEnd` (caller: the server's cancel route), failed tenant C's case (1 of 8).
- Slice B5 review fix (2026-12-25): a cancel that had deleted the object but not yet its row could lose a file.
  A build that finished in between recorded the same key, the unique key wrote nothing, and the cancel then removed the only row; a takeover after a lost sweep lock had the same race.
  Each record is now its own row (migration 0047), removed by its id, so one key can be listed more than once and each removal of it is harmless.
  The cancel and the sweep each delete only the row they acted on; the takeover only records.
  The unique key named as a guard in T19 is gone.
- Slice B5 review mutation (2026-12-25; `discard-exports.test.ts`, `lost-lock.test.ts`, `build-tenant-export.test.ts`, and `cancel-tenant-end.test.ts`, 68 cases, restored after):
  the delete by id, `deleteExportDiscard` made to delete every row of the key again (callers: `cancelTenantEnd` in the test's cancel, and the sweep's `tick`), failed the cancel-against-build and sweep-against-record cases of `discard-exports.test.ts` (2 of 68).
- Slice B5 review fix (2026-12-25): an upload that fails after its row let go of the key now records a discard, since the store may have completed it.
  Mutations, each alone and restored after, `build-tenant-export.test.ts`, 32 cases, in `buildTenantExport` (caller: the test's direct call):
  the discard of a failed upload removed failed the cancelled and taken-over cases (2 of 32);
  its condition made always true, so a row that still holds the key is discarded too, failed the before-a-cancel and died-build cases (2 of 32).
- Exit criteria wording (2026-12-25), for the owner to see, since two were narrowed or read before being ticked:
  the docs criterion asked every listed document for "retries on days 32 to 36, and deletion within 35 days of the end", but the contracts give 30 days, day 31, and at most 5 daily retries, and only the operator PRD names days 32 to 36; it now asks each document for what it covers, and `design.md`, which states no day of the timeline, is no longer listed;
  the day-number criterion now says "a tenant's end window", as `docs/codebase.md` section 8 does, names the existing-data test among the exceptions, and counts neither a promised length ("within 35 days") nor an end date that opens no window.

## Retro (2026-12-25)

All slices are merged into `dev`: amoorihesham/watheeq-backend #95 (A), #96 (B1), #97 (B2), #98 (B3), #102 (B4), and #103 (B5), with the crash fix #99 between B3 and B4.
Each was green on GitGuardian, `check`, and `e2e-profile` before its merge.

### Exit criteria

All are met; the test or the document that proves each one is named under it in "Exit criteria for this side".
Two were reworded on 2026-12-25 before they were ticked, and the owner can untick them: the docs criterion and the day-number criterion (see the last note above).
Two gaps inside met criteria stay as they are: a success on a retry is tested on days 32 and 33 only, and no test pins that `TenantState` gained no value.

### Changes versus plan

- After gate 1 the owner replaced Q1's resolution: no new tenant state, one record per attempt, a summary on the tenant page, and a read-only attempt list.
  B3 was split into B3 and B4 for it, and the cancelled export became B5.
- The review of B3 found that a run that failed before it began was never counted, and that a run that crossed midnight skipped a day; both are fixed (180786b, 6d23313).
- A dropped database connection ended the Node process, a bug older than this phase; it is fixed in #99, and a pass that lost its lock now stops early by the owner's decision.
- T19 changed: the export row names its file from the start of the build, not only once it is ready, so a process that dies mid-build leaves a file that a cancel or the next build can find (e3d5a2f).
- A cancel that landed just as a build started left an export for a tenant that stays; the claim now checks the end date under the tenant row lock (2e6ddd2).
- The review of B5 found that a cancel overlapping a finishing build could lose a file; each discard is now its own row (1616b4a, migration 0047).
- The contract of B4 is `operator.yaml` 0.11.1, not 0.11.0, because each operation that goes live bumps the patch.
- The full check runs once per push and not on every commit, by the owner's decision of 2026-12-24.
- Slice sizes held: 17 to 31 files for each PR against the limit of 40; B5 was estimated at 20 and reached 31 with its review fixes.

### Decisions for the owner to overrule

- The export row holds its file's key from the claim (T19).
- The two reworded exit criteria.
- `listTenantDeletionRuns` checks no separate permission, since all three operator roles may read it.

### Issues

- Contract versions this phase: `openapi.yaml` 0.22.0 and 0.22.1; `operator.yaml` 0.9.0, 0.10.0, 0.11.0, and 0.11.1.
- Handoffs opened on watheeq-front: #76 (tenant 0.22.0, closed by the frontend), #77 (operator 0.9.0), #81 (operator 0.10.0), and #83 (operator 0.11.1, which covers 0.11.0).
  `openapi.yaml` 0.22.1 changes one example value and has none.
  No gap.
- Still open for the frontend to close: #69 to #75, #77, #81, and #83; the frontend has no operator screens yet.
- Two issues came in during the phase, both `contract-request`, neither blocking, and neither about a tenant's end: #100 (a queue of requests waiting for my approval) and #101 (downloads in the test profile, and a sentence about `assigned_to_me`).
  Recommended: one small feature before phase 13; no reply has been sent.
- No operation in either contract still has `x-status: planned`.

### Notes decided

- Next phase: none.
- Later: every item under "Deferred hardening" stays there with its trigger.
- Roadmap, already in its pre-deployment list: the 35-day rule on `exports/`, with the cases that still depend on it.
- Moved to Lessons: the `pnpm` run that broke `check-commits.sh`.
- Drop: the mutation records and the notes that restate what the code or its docs now say; the tests stay and fail without their guards.
- Drop: the `create-owner` flake sighting; its cause (machine load, two `node` processes per case) is recorded, and each child has its own limit.

### Lessons

- A connection taken from a pool has no error listener of its own.
  Holds in every repo that uses `pg`.
  The assumption was reasonable, since `createPool` did listen for errors; ending a checked-out connection in a test would have shown it earlier.
- A list of clean-up work must have one row per record, removed by its id.
  Holds in every repo.
  With one row per file, finishing an old record also removed a newer one for the same file.
- Write the name of an outside object in the database before creating the object.
  Holds in every repo.
  Otherwise a process that dies between the two leaves a file that nothing names.
- A mutation of a shared helper proves nothing about each of its callers.
  The testing standards already say so, and the first lost-lock test still covered one caller of seven; the review caught it.
- `pnpm` run in the checkout can reinstall `node_modules` and break a check that runs beside it.
  Holds only here, where `check-commits.sh` links to them.
- #103 was opened before its review had finished, and nothing in the PR or this plan said so.
  The review had been cut off by a usage limit, and another session could not see that it was pending.

### Proposed for the owner

Nothing global is changed here.

1. In `~/.claude/rules/database.md`, under Concurrency: "Give every pooled connection its own error listener, not only the pool: `pg-pool` listens only while a connection is idle, so one that drops while checked out ends the process."
2. In `~/.claude/rules/database.md`, under Concurrency: "A list of clean-up work has one row per record and deletes by the record's id, never by the thing it cleans; otherwise finishing an old record also removes a newer one."
3. In `~/.claude/rules/database.md`, under "Rules live in the database": "Record the name of an outside object (a stored file) before creating it, so a crash between the two leaves something that can be cleaned up."
4. In the `/delivery` skill, step 3: "Write the review's state for each slice in the plan (`review pending`, then `reviewed at <sha>`), and open no PR for a slice that does not say reviewed."

### Roadmap

Phase 13 (billing, O3) needs no change of scope.
The one-origin work (amoorihesham/watheeq-backend#104) is outside the phases, is stacked on B5, and merges next.

### Mistake most likely to repeat

A race between a store call and a database write that no test holds open.
The check that catches it: for each store call, list what another command can commit just before and just after it, and hold the real command at that point in a test.
