# Watheeq API - Operator Side Design

Side: backend.
Companion to [design.md](design.md), which covers everything inside a tenant.
Inputs: [operator-prd.md](operator-prd.md), decisions in [decisions/](decisions/).
Status: in progress, started 2026-12-15.

## 1. Overview

```
 Tenant pages                        Operator pages (/operator)
        │ cookie: tenant session            │ cookie: operator session
        │ calls /api/*                      │ calls /op/*
        └──────────────┬────────────────────┘
                       ▼   one web address (ADR 0018)
 ┌──────────────────── one process (ADR 0002) ─────────────────────┐
 │  /api: tenant routes    /op: operator routes                    │
 │  sweep loop (also runs the operator's scheduled work)           │
 └─────────────────────────────────────────────────────────────────┘
                       ▼   routed by Host header (ADR 0014)
 ┌──────────────────── one process (ADR 0002) ─────────────────────┐
 │  tenant routes        operator routes                           │
 │  sweep loop (also runs the operator's scheduled work)           │
 └─────────────────────────────────────────────────────────────────┘
```

## 2. Components and what each owns

- **Path routing** (ADR 0018): the path picks the side, tenant routes under `/api` and operator routes under `/op`, and a path without a prefix is `404`.
  Operator pages are under `/operator`, and operator email links point there.
  Accounts, sessions, and cookies are separate: each side's cookie has the path of its side, and neither side accepts the other's session.
  One `Origin` check against `APP_BASE_URL` covers both sides.
  The app does not check the `Host` header, and it sends no cross-origin headers.

## 3. Decisions

- **Q1. Shape** (2026-12-15, replaced by [ADR 0018](decisions/0018-one-origin-split-by-path.md) on 2026-12-25): one process and image, with the operator routes on their own host name, cookie, and origin (ADR 0014).
  Now: one process and image, one origin split by path, with a separate cookie for each side.
- **PRD Q1, second half** (when the operator side ships relative to the first deployment): parked for the roadmap.
- **Phase 10 sign-in** (2026-12-20): TOTP written with `node:crypto`, the secret sealed with AES-256-GCM under `OPERATOR_SECRET_KEY`, a reset relinks through an emailed link that needs the password, sessions of 15 minutes idle and 8 hours, and a contract of its own (ADR 0015).
- **Phase 10 screens** (2026-12-20, replaced by [ADR 0018](decisions/0018-one-origin-split-by-path.md) on 2026-12-25): watheeq-front was to build a second app for the operator side against `contracts/operator.yaml`.
  Now: the operator pages are part of the one frontend repo and web address, under `/operator`, built against the same contract.

## 4. Data model

```
operators                id, email (unique, lowercase), name, role (owner | support | billing),
                         status (invited | active | deactivated), password_hash?, totp_secret? (sealed),
                         totp_last_step?, created_at, deactivated_at?
operator_links           operator_id, purpose (enrol | relink), token_hash, expires_at, pending_secret?
                         (one live link per operator)
operator_sessions        id_hash, operator_id, created_at, last_seen_at
operator_login_failures  id, email, ip, failed_at
operator_outbox_emails   id, operator_id, template, link_path, status, attempts, next_attempt_at, ...
contact_outbox_emails    id, tenant_id, recipient_email, locale, template, ends_on, status, attempts, next_attempt_at, ...
                         (customer contacts' notices; keeps the address itself, survives the tenant)
operator_events          id, operator_id?, action, tenant_id? (no foreign key), target_type, target_id, data, at
                         (append-only, same triggers as audit_events)
audit_events             + actor_kind (user | system | watheeq); 'user' exactly when actor_id is set
```

- No operator table carries `tenant_id` as a key: operators belong to no tenant (FR-O0.1).
- `operators.email` is not checked against `users.email`: the two sign-ins never look in each other's table, so the same address in both is two separate accounts.
- `operator_events.data` follows ADR 0005: no person's name, no email, and no request text. A tenant's name and domain are allowed (they are not personal data). Migration 0034's header says "never names or text"; it is an applied file and stays, and this line is the rule.
- `operator_events.tenant_id` has no foreign key, so the record outlives a deleted tenant and can hold events with no tenant.
- A tenant's state is derived from its own rows, never stored: `deleted`, `deleting`, `read_only`, `suspended`, then `setting_up` until it has a domain and a GC, then `ready`.
  The tenant view (`operator.yaml` 0.8.0) shows it with `suspendedSince`, `endsOn`, `readOnlyUntil`, `deletesOn`, `deletedOn`, `backupsExpireOn`, and the customer `contacts`, built for a page in a fixed number of queries.
- An operator action that changes a tenant writes a tenant `audit_events` row in the same transaction with `actor_kind` `watheeq` and `actor_id` null, so the tenant sees "Watheeq" and never which operator.

## 5. Flows

- **First Owner:** `pnpm operator:create-owner <email> <name>` works only while no Owner exists; it creates an `invited` Owner with an enrol link and queues the email, so the token is never printed.
- **Enrolment** (first invite and relink): `startOperatorEnrolment { token }` checks the link and returns an `otpauth://` URI with a new secret held on the link; `finishOperatorEnrolment { token, password, code }` sets the password (first invite only; a relink checks the existing one), stores the sealed secret, deletes the link, makes the operator `active`, and starts a session.
  A wrong code leaves the link usable; an unknown, used, or expired link, and any link of a deactivated operator (deactivation deletes them), is 400 `token_invalid`; finish never activates a deactivated operator.
- **Sign-in:** `operatorLogin { email, password, code }` is one call.
  It checks the failure counters, the password hash, the code for the current step and one either side, and that the step is later than `totp_last_step`, then writes the step and the session in one transaction that also requires `status = 'active'`, so a deactivation committed during the password check leaves no session.
  No code, or a code that is not six digits, is 422 `validation_failed`; every other failure, including a well-formed wrong or reused code, is the same 401 `invalid_credentials`.
- **Session:** the operator hook turns `watheeq_ops_session` into an operator actor or 401; idle 15 minutes or 8 hours total ends it.
- **Reset:** an Owner clears the secret, deletes the operator's sessions, and queues a `operator_relink` email with a 24-hour link.
- **Locks:** an Owner command locks the target operator row, then counts active Owners with every Owner row locked `FOR NO KEY UPDATE` in ID order.
  The tenant lifecycle commands (section 6) lock the caller's operator row first, then the tenant row, before any user row (codebase.md section 7); `createTenant` only creates rows and waits on none.
- **Create a tenant:** one transaction builds the tenant with the defaults of `provisionTenant`, the optional first domain under the rules `addEmailDomain` applies, and an `invited` Tenant-Admin through `auth`'s `createInvitedAccount`; it writes `tenant.created` and `user.invited` as Watheeq in the tenant's record and `tenant.created` in the operator record.
- **Roles:** every operation checks the operator's role against the table in FR-O1.6 (renaming a tenant is allowed to the roles that may create one).

## 6. Tenant lifecycle (phase 11)

Decided on 2026-12-22 and built in phase 11 ([phases/phase-11.md](phases/phase-11.md)), with ADR 0016 (database roles, the deletion path) and ADR 0017 (read-only gate, export, deletion run).
Everything below is built: the read-only gate, suspend and resume, customer contacts, end and cancel, the deletion reminder, the export build and its download (`getTenantExport`, for the GC), and the deletion run with its alerts and certificate.
Phase 12 ([phases/phase-12.md](phases/phase-12.md)) added the daily retry, the stop, and the record of each deletion run.

### Data

```
tenant_suspensions       tenant_id, id, started_at, ended_at?   (one open per tenant, partial unique index)
tenants                  + ends_on date?, deleted_at?, backups_expire_on date?,
                           deletion_attempts, deletion_next_at?, deletion_failed_at?, deletion_stopped_at?
tenant_deletion_runs     tenant_id, id, started_at, finished_at?, result? (succeeded | failed)
                         (one open per tenant, partial unique index; kept after deletion; no tenant content)
customer_contacts        tenant_id, id, name, email, locale, created_at   (1 to 5 per tenant, kept after deletion)
contact_outbox_emails    id, tenant_id, recipient_email, locale, template, ends_on, status, attempts, next_attempt_at, ...
                         (unique per tenant, template, ends_on, address; no contact_id; deleted 30 days after sent or last attempt)
tenant_exports           tenant_id, ends_on, status (building | ready), storage_key?, size_bytes?, built_at?, attempts, next_attempt_at
```

- Suspension is stored as intervals, so phase 13 can count no seats on suspended days.
- The end is a Riyadh calendar date, `ends_on`.
  The window is derived: read-only from 00:00 of day 1 (the end date) through day 30, deletion due from 00:00 of day 31.
- State is derived in one pure function, in the order deleted, deleting, read_only, suspended, setting_up, ready.
  Suspension and end are independent facts: an ended tenant cannot be suspended or resumed, a suspended one can be ended, and cancelling an end returns the tenant to what its other facts say.
- Survives deletion: the `tenants` row as a tombstone, `customer_contacts`, `contact_outbox_emails` (the deletion run leaves them; the sweep removes sent and failed rows after 30 days), `tenant_suspensions`, `tenant_deletion_runs`, and `operator_events`, including the tenant's name and domain in the data of its `tenant.created` event.
  The customer contacts' names and emails are not in either record of changes (ADR 0005).
- Events: `tenant.suspended`, `tenant.resumed`, `tenant.end_set`, `tenant.end_cancelled` in both records, shown to the tenant as Watheeq; `tenant.contacts_set`, `tenant.deleted`, `tenant.deletion_failed`, and `tenant.deletion_stopped` in the operator record only.

### Flows

- **Gate:** the tenant session hook adds the derived state, and a `preValidation` hook, which runs after the session hook and before the body is validated, refuses an operation that is not a read (`GET` or `HEAD`), not public, and without `x-when-read-only: allowed` with 409 `tenant_suspended` or `tenant_ended`.
  Sign-up answers its usual 202 in such a tenant, creating and sending nothing; verifying the email of a pending account is 409, and its resend sends nothing.
  From day 31 the hook refuses the tenant's sessions and sign-in answers 401 `invalid_credentials`.
  `allowedActions` is empty for every request of a read-only tenant, and `Me.tenant` gains `state` and `deletesOn`.
- **Suspend, resume, end, cancel:** lock the operator caller, then the tenant row `FOR NO KEY UPDATE`, judge on it, write the rows and both records.
  Suspend, resume, and the contacts are for Owner and Billing; end and cancel are for Owner only (FR-O1.6).
  A suspend of a suspended tenant, or a resume of one not suspended, is 200 and writes nothing.
  Setting an end date needs a customer contact (409 `no_customer_contact`) and a date today or later and at most 2 years ahead (Riyadh time); a cancel works until day 31 starts.
- **Quiet tenants:** the sweep skips escalations of suspended, read-only, and deleting tenants without recording them, and the tenant outbox holds every template except the sign-in ones (`reset_password`, `verify_email`, and `account_exists`) for such a tenant until resume.
  SLA clocks keep running during a suspension.
- **Export:** the sweep builds one ZIP per read-only tenant and end date, one tenant per pass, stores it at `exports/<tenantId>/<end date>/<build id>/export.zip` (each stored file read within `S3_EXPORT_TIMEOUT_MS`), marks it ready, and a later step of the same pass queues the export notice to the contacts (also for a contact added later).
  A failed build is retried after 1, 5, 15, then every 60 minutes.
  A cancel deletes its export at once; a file it cannot delete then, or one that a later or late build leaves, is recorded in `tenant_export_discards`.
  Each pass of the sweep, after the emails, deletes up to 20 of those files, oldest first, each before its record, for every tenant whatever its state.
  The General Counsel calls `getTenantExport` under `/api` and gets a short-lived link (409 `export_not_ready` while it builds, 404 outside the window); operators never see the link.
- **Reminder:** queued on any pass from day 24 to day 30 of an end, once per end date and address (a unique key refuses the repeats).
- **Deletion run:** the sweep lists tenants due with the database's own Riyadh date, deletes stored objects by prefix, then in one transaction deletes the tenant's tables in children-before-parents order and the rate-limit rows holding its people's emails, calls `delete_tenant_audit_events`, and marks the tombstone.
  It then writes `tenant.deleted` with no operator and, in the same transaction, queues the certificate with the deletion date and the backup expiry date (`BACKUP_RETENTION_DAYS`, 1 to 25, default 25).
  The step runs right after the escalations and before the outboxes, one tenant per pass, oldest end date first, so the certificate and any alert go out in the same pass.
  A run that fails is handled as under "A deletion run that fails" below.
- **Locks:** deletion deletes requests before users, against the users-before-requests rule; it first locks the tenant row and adds one to `deletion_attempts`, and set and cancel refuse once that mark is set or the database says day 31 has come.
  The exception holds while no tenant session, operator command, or other sweep step can touch the tenant's rows from day 31; it is written in the command's comment and in codebase.md section 7, not in `EXCEPTIONS` of `test/lock-order.test.ts`, which reads explicit row locks and would find the entry stale.
- **Database roles:** the app runs as a member of `watheeq_app`, which cannot update, delete, or truncate `audit_events` or `operator_events`; only `delete_tenant_audit_events`, which checks the tenant's day 31 against the database clock, removes a tenant's audit rows (ADR 0016).

### A deletion run that fails

- **Count:** `deletion_attempts` counts every run, also one that failed before it could begin.
  A run adds one and opens its record in `tenant_deletion_runs` in one transaction, before it touches any file.
  A partial unique index refuses a second open record for a tenant, so two runs of one tenant never overlap.
  A successful run closes its record in the transaction that marks the tenant deleted.
  No record holds a failure reason, since an error text can carry object keys or row values; the reason is in the server log.
- **Failure:** one transaction sets `deletion_failed_at`, sets `deletion_next_at` to the first 00:00 Riyadh after the run started, and closes the open record as `failed`.
  The retry runs on the first pass from that time, so a deletion gets at most one run per Riyadh day, except the run after a cleared stop.
  When the failure is recorded after that time (a run that crossed midnight, or a crash closed the next day), the retry is due at once.
- **A failure before the run began** (there is no open record): the same transaction adds one to `deletion_attempts` and inserts a record already closed as `failed`, then goes on as any failure.
  It writes nothing for a tenant that is stopped, deleted, or no longer due by the database's rule, such as one whose end was cancelled after the sweep listed it.
  It also writes nothing while `deletion_next_at` is still ahead, since the failure of that run is then already recorded.
- **First failure:** the same transaction writes `tenant.deletion_failed` to the operator record and queues the operator email `tenant_deletion_failed` to every active Owner.
  The retries between the first failure and the stop write nothing to the operator record, which cannot be trimmed, and alert no one.
- **Stop:** when a run fails and `deletion_attempts` is 6 or more (the first run and 5 retries), the same transaction sets `deletion_stopped_at`, writes `tenant.deletion_stopped`, and queues the urgent operator email `tenant_deletion_stopped` to every active Owner.
  The sweep never lists a stopped tenant as due.
  The tenant stays `deleting`, and no operator command starts another run.
- **The emails:** both hold a link to the tenant's page and no customer data, in English and Arabic; invited and deactivated operators get none.
  The link holds no token, unlike the invitation and relink links (the comment in migration 0033 about a single-use token is true of those two only): the page needs sign-in, and sign-in returns to it (`operator.yaml`).
  The outbox clears the link once the email is sent or given up on.
- **A run that never finished** (the process died, or its failure could not be recorded): every pass starts by recording each open record as a failure, before it lists what is due.
  It counts, is retried, alerts, and stops like any other failure, and its `finished_at` is when the pass closed it.
  This is safe only because every run happens inside the sweep, under its advisory lock, so a pass that holds the lock knows no run is still working.
  One case breaks that: the lock is held on one database connection and the work uses others, so if that connection drops, another instance can mark a live run failed.
  A pass that lost its lock starts nothing new, but it does not cut a run already in progress.
  If the live run then succeeds, the tenant is deleted, though that run's record says `failed`.
  If it then fails, it can be counted a second time only when it crossed midnight (Riyadh time), or when a stop was cleared before it failed.
- **When recording the failure fails too:** the sweep sets `deletion_next_at` to the next 00:00 Riyadh by the database's clock and leaves the record open, so the tenant cannot hold back other deletions.
  The later passes try again to close the record, and until one does the tenant is never retried, stopped, or alerted; the only sign is the log line of each failed try.
  A run that never began has no open record, so it is tried again daily, with nothing counted while recording keeps failing.
- **Clocks:** the database's clock decides whether a tenant is due.
  `started_at`, `finished_at`, `deletion_failed_at`, `deletion_stopped_at`, and `deletion_next_at` come from the app's clock, which is also what `deletion_next_at` is compared with.
  The one exception for `deletion_next_at` is the fallback above, which uses the database's clock.
  `deleted_at` comes from the database's clock.
  A successful run also clears `deletion_stopped_at` and `deletion_next_at`, so a deleted tenant never shows as stopped.
- **What operators see:** `getTenant` and `listTenants` answer `deletion` (`result`, `attempts`, `lastRunAt`, `nextRunAt`, `stopped`), derived from these columns of the tenant row alone, so it needs no run record.
  It is null until a counted run has ended and been recorded, and it has no `nextRunAt` for a stopped or deleted tenant.
  `listTenantDeletionRuns` lists the records of one tenant, newest first, also after the tenant is deleted; Owner, Support, and Billing may call it, and it is not paged.

### After a stop (engineer's steps)

The urgent email links to the tenant's page, and the ID at the end of that link is `<tenantId>` below.
Connect to the database as the app's login, the user in `DATABASE_URL`, which is a member of `watheeq_app`.
Do not use the owner's login, which is for migrations only (ADR 0016).

1. Find the cause.
   Search the server log for the tenant ID: `sweep: deleting a tenant failed` carries the error's name, code, and stack.
   `sweep: a deletion run never finished, recording it as failed` means a run ended with nothing recorded, so look for why the process stopped or which `sweep: recording a failed deletion failed` came before it.
   A run deletes the stored files first and the rows after, so check both the file store and the database.
2. Read what is recorded.
   `listTenantDeletionRuns` shows the run records without database access; the queries below show the tenant row's marks too:

```sql
SELECT ends_on, deletion_attempts, deletion_failed_at, deletion_next_at, deletion_stopped_at, deleted_at
  FROM tenants
 WHERE id = '<tenantId>';

SELECT started_at, finished_at, result
  FROM tenant_deletion_runs
 WHERE tenant_id = '<tenantId>'
 ORDER BY started_at DESC;
```

3. Fix the cause.
4. Clear the stop for that one tenant.
   The statement must report `UPDATE 1`; `UPDATE 0` means the ID is wrong, or the tenant is not stopped or is already deleted.

```sql
UPDATE tenants
   SET deletion_stopped_at = NULL, deletion_next_at = NULL
 WHERE id = '<tenantId>'
   AND deleted_at IS NULL
   AND deletion_stopped_at IS NOT NULL;
```

5. Check the result after the next passes, with the two queries of step 2.
   The sweep runs one more deletion, with its own record; it deletes one tenant per pass, so other due tenants with an older end date go first.
   On success the tenant is deleted and the certificate is queued.
   On failure the deletion stops again at once: `tenant.deletion_stopped` is written again and every active Owner gets the urgent email again.

Do not change `deletion_attempts`, `deletion_failed_at`, or any row of `tenant_deletion_runs`.
A lower count would let the sweep retry daily again instead of stopping at the next failure, an empty `deletion_failed_at` would send the first-failure alert again, and the records are the history of what ran.
