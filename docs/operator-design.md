# Watheeq API - Operator Side Design

Side: backend.
Companion to [design.md](design.md), which covers everything inside a tenant.
Inputs: [operator-prd.md](operator-prd.md), decisions in [decisions/](decisions/).
Status: in progress, started 2026-12-15.

## 1. Overview

```
 Tenant web app                      Operator web app
 (app.watheeq.sa)                    (ops.watheeq.sa)
        │ cookie: tenant session            │ cookie: operator session
        ▼                                   ▼
   api.watheeq.sa                     ops-api.watheeq.sa
        └──────────────┬────────────────────┘
                       ▼   routed by Host header (ADR 0014)
 ┌──────────────────── one process (ADR 0002) ─────────────────────┐
 │  tenant routes        operator routes                           │
 │  sweep loop (also runs the operator's scheduled work)           │
 └─────────────────────────────────────────────────────────────────┘
```

## 2. Components and what each owns

- **Host routing** (ADR 0014): tenant routes answer only on the tenant API host, operator routes only on the operator API host; any other pairing is `404`.
  Each host has its own host-only session cookie and its own allowed web origin.

## 3. Decisions

- **Q1. Shape** (2026-12-15): (b), same process and image, operator routes on their own host name with their own cookie and origin (ADR 0014).
  Why: the browser never sends the operator cookie to the tenant host, and the operator host can be restricted at the proxy later with no code change.
- **PRD Q1, second half** (when the operator side ships relative to the first deployment): parked for the roadmap.
- **Phase 10 sign-in** (2026-12-20): TOTP written with `node:crypto`, the secret sealed with AES-256-GCM under `OPERATOR_SECRET_KEY`, a reset relinks through an emailed link that needs the password, sessions of 15 minutes idle and 8 hours, and a contract of its own (ADR 0015).
- **Phase 10 screens** (2026-12-20): watheeq-front builds a second app for the operator host against `contracts/operator.yaml`.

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

### Data

```
tenant_suspensions       tenant_id, id, started_at, ended_at?   (one open per tenant, partial unique index)
tenants                  + ends_on date?, deleted_at?, backups_expire_on date?,
                           deletion_attempts, deletion_next_at?, deletion_failed_at?
customer_contacts        tenant_id, id, name, email, locale, created_at   (1 to 5 per tenant, kept after deletion)
contact_outbox_emails    id, tenant_id, recipient_email, locale, template, ends_on, status, attempts, next_attempt_at, ...
                         (unique per tenant, template, ends_on, address; no contact_id; deleted 30 days after sent or last attempt)
tenant_exports           tenant_id, ends_on, status (building | ready), storage_key?, size_bytes?, built_at?, attempts, next_attempt_at
```

- Suspension is stored as intervals, so phase 12 can count no seats on suspended days.
- The end is a Riyadh calendar date, `ends_on`.
  The window is derived: read-only from 00:00 of day 1 (the end date) through day 28, deletion due from 00:00 of day 29, day 30 kept for a retry.
- State is derived in one pure function, in the order deleted, deleting, read_only, suspended, setting_up, ready.
  Suspension and end are independent facts: an ended tenant cannot be suspended or resumed, a suspended one can be ended, and cancelling an end returns the tenant to what its other facts say.
- Survives deletion: the `tenants` row as a tombstone, `customer_contacts`, `contact_outbox_emails` (the deletion run leaves them; the sweep removes sent and failed rows after 30 days), `tenant_suspensions`, and `operator_events`, including the tenant's name and domain in the data of its `tenant.created` event.
  The customer contacts' names and emails are not in either record of changes (ADR 0005).
- Events: `tenant.suspended`, `tenant.resumed`, `tenant.end_set`, `tenant.end_cancelled` in both records, shown to the tenant as Watheeq; `tenant.contacts_set`, `tenant.deleted`, and `tenant.deletion_failed` in the operator record only.

### Flows

- **Gate:** the tenant session hook adds the derived state, and a `preValidation` hook, which runs after the session hook and before the body is validated, refuses an operation that is not a read (`GET` or `HEAD`), not public, and without `x-when-read-only: allowed` with 409 `tenant_suspended` or `tenant_ended`.
  Sign-up answers its usual 202 in such a tenant, creating and sending nothing; verifying the email of a pending account is 409, and its resend sends nothing.
  From day 29 the hook refuses the tenant's sessions and sign-in answers 401 `invalid_credentials`.
  `allowedActions` is empty for every request of a read-only tenant, and `Me.tenant` gains `state` and `deletesOn`.
- **Suspend, resume, end, cancel:** lock the operator caller, then the tenant row `FOR NO KEY UPDATE`, judge on it, write the rows and both records.
  Suspend, resume, and the contacts are for Owner and Billing; end and cancel are for Owner only (FR-O1.6).
  A suspend of a suspended tenant, or a resume of one not suspended, is 200 and writes nothing.
  Setting an end date needs a customer contact (409 `no_customer_contact`) and a date today or later and at most 2 years ahead (Riyadh time); a cancel works until day 29 starts.
- **Quiet tenants:** the sweep skips escalations of suspended, read-only, and deleting tenants without recording them, and the tenant outbox holds every template except the sign-in ones (`reset_password`, `verify_email`, and `account_exists`) for such a tenant until resume.
  SLA clocks keep running during a suspension.
- **Export:** the sweep builds one ZIP per read-only tenant and end date, one tenant per pass, stores it at `exports/<tenantId>/<end date>/export.zip` (each stored file read within `S3_EXPORT_TIMEOUT_MS`), marks it ready, and a later step of the same pass queues the export notice to the contacts (also for a contact added later).
  A failed build is retried after 1, 5, 15, then every 60 minutes.
  The General Counsel calls `getTenantExport` on the tenant host and gets a short-lived link (409 `export_not_ready` while it builds, 404 outside the window); operators never see the link.
- **Reminder:** queued on any pass from day 22 to day 28 of an end, once per end date and address (a unique key refuses the repeats).
- **Deletion run:** the sweep lists tenants due with the database's own Riyadh date, deletes stored objects by prefix, then in one transaction deletes the tenant's tables in children-before-parents order and the rate-limit rows holding its people's emails, calls `delete_tenant_audit_events`, and marks the tombstone.
  It then writes `tenant.deleted` with no operator and, in the same transaction, queues the certificate with the deletion date and the backup expiry date (`BACKUP_RETENTION_DAYS`, 1 to 25, default 25).
  The step runs right after the escalations and before the outboxes, one tenant per pass, oldest end date first, so the certificate and any alert go out in the same pass.
  A failure is recorded (`deletion_failed_at`, `deletion_next_at` an hour on; if recording itself fails, the sweep sets `deletion_next_at` an hour on by the database's clock so the tenant cannot block the others), retried hourly with no cap, and, only on the two failures that alert, writes `tenant.deletion_failed` to the operator record (the other hourly failures write nothing there, since the record cannot be trimmed) and alerts every active Owner by the operator email `tenant_deletion_failed` (a link to the tenant's page, no customer data) on the first failure and again on the first failure after day 30 has ended; invited and deactivated operators get none.
  The alert's link holds no token, unlike the invitation and relink links (the comment in migration 0033 about a single-use token is true of those two only): the page needs sign-in, and sign-in returns to it (`operator.yaml` 0.8.0).
  The outbox still clears the link once the email is sent or given up on.
- **Locks:** deletion deletes requests before users, against the users-before-requests rule; it first locks the tenant row and adds one to `deletion_attempts`, and set and cancel refuse once that mark is set or the database says day 29 has come.
  The exception holds while no tenant session, operator command, or other sweep step can touch the tenant's rows from day 29; it is written in the command's comment and in codebase.md section 7, not in `EXCEPTIONS` of `test/lock-order.test.ts`, which reads explicit row locks and would find the entry stale.
- **Database roles:** the app runs as a member of `watheeq_app`, which cannot update, delete, or truncate `audit_events` or `operator_events`; only `delete_tenant_audit_events`, which checks the tenant's day 29 against the database clock, removes a tenant's audit rows (ADR 0016).
