# Watheeq API - Design

Side: backend.
Inputs: [prd.md](prd.md), decisions in [decisions/](decisions/).
Status: design complete for the first version, 2026-11-04.

## 1. Overview

```
 Browser (frontend, separate repo)
        │  JSON over HTTPS
        ▼
 ┌─────────────────────────────── one process (ADR 0002) ───┐
 │  API (HTTP handlers)                                      │
 │    └─ visibility builder: tenant filter + need-to-know    │
 │  Domain: requests, stages, clocks, roles, calendar        │
 │  Sweep loop (every minute): escalations, outbox emails    │
 └───────────┬──────────────────────┬───────────────┬────────┘
             ▼                      ▼               ▼
        Postgres            S3-compatible       SMTP provider
   (all state, 25-day       storage             (addresses only,
    backups, ADR 0001)      (attachments)        no content, NFR-2)
```

All of it runs in Saudi Arabia, on portable building blocks only (ADR 0001).
Local development runs the same four pieces on one machine.

## 2. Components and what each owns

- **API**: authentication, input validation, and the HTTP contract in `contracts/openapi.yaml`.
  One web address serves both sides: tenant routes are under `/api`, operator routes under `/op`, and a path without a prefix is 404 ([ADR 0018](decisions/0018-one-origin-split-by-path.md)).
- **Visibility builder**: the only way to read tenant data; applies the tenant filter, then the need-to-know rules of FR-R9 to FR-R11 and FR-7.2 (ADR 0003).
  The oversight figures read through it too, the period ones included, so a narrower scope (a section, phase 8) narrows every figure.
  The sweep is the one exception: it lists live requests of every tenant with no actor, then scopes each read and write to the row's tenant.
- **Request domain**: triage, assignment, stage moves, approvals, closing, using service type definitions from code (ADR 0004).
- **Clock engine**: computes notice and SLA deadlines, elapsed fractions, and pauses from stored facts and the live working calendar; it stores no deadlines.
- **Sweep loop**: every minute recomputes the clock of every open and waiting-triage request, records the thresholds crossed and not yet fired, creates notifications, and sends pending outbox emails with retries.
- **Audit**: appends an event for every role change, setting change, stage move, and triage action (ADR 0005).

## 3. Data model

```
Tenant ─┬─< EmailDomain              (domain unique system-wide)
        ├── WorkingCalendar ─< CalendarDay   (holiday | seasonal hours: names, first date, length, once or yearly) ─< CalendarDayChange (one year of a yearly entry: repeat year, start date, length)
        ├─< SlaPolicy                (service_type × priority: sla_days, notice_hours)
        ├─< Section ─< SectionMember → User   (one row per person, so at most one section, FR-1.9; one manager per section at most, none after the manager loses the role)
        ├─< User ──< RoleGrant      (role, granted_by, ends_at for outgoing GC; at most one outgoing_gc grant per tenant)
        │
        ├─< Request ──── requester → User
        │     │    ──── handler   → User?        (null until accepted)
        │     │    ──── section?  → Section      (copied at accept and reassign; never for an investigation; cleared by the handover to the GC and by deleting the section)
        │     │    ──── logged_by → User?, channel, requester_was_active? (set with logged_by)
        │     │    stage: (service_type, definition_version, stage_key)
        │     │    snapshots: notice_minutes (at submit), sla_minutes (at accept)
        │     │    requested_* and confirmed_* (priority, type, subject, description)
        │     ├─< ClockPause         (requester → question | court → next_hearing_date, started_at, ended_at)
        │     ├─< Message            (thread | internal_note | question | answer)
        │     │     └─< Attachment   (object key in S3 storage; discarded_at set when its request is deleted)
        │     └─< Escalation         (level, fired_at; unique: request × level)
        │
        ├─< Invitation               (one live invite per prepared or invited User: token hash, expires_at)
        ├─< Notification             (in-app, per user)
        ├─< OutboxEmail              (template, recipient id, status, attempts)
        ├─< ErasureDecision          (subject user, carry_out | refuse, reason for a refusal, decided_by, decided_at)
        └─< AuditEvent               (actor id or none, actor kind, action, target id, at; append-only)
```

- Every table carries `tenant_id`, and every link is a composite `(tenant_id, id)` foreign key (ADR 0003).
  The exceptions are the rate-limit counters `login_failures` and `verification_resends`: they count by the typed email, which belongs to no tenant until an account holds it, so a tenant column would let the limit reveal who has an account (migrations 0006 and 0014).
- Each user belongs to one tenant; email is unique system-wide.
- The tenant owns every request; requester and handler are links, which is why the requester on record can change (FR-8.8) and requests survive a person's erasure (FR-8.13).
- Settings that apply "from now on" are copied onto the request (SLA and notice durations, FR-1.5, and the handler's section, set when the request is accepted or reassigned and cleared by the handover to the GC); settings that apply "everywhere" are read live (the calendar, FR-1.6).
  The stored section alone decides every section rule: who sees a request, who approves it, who is told it waits for approval, who is alerted at breach, and which section's figures count it; a handler moving to another section moves none of their requests.
  The GC is never in a section: appointing a member as GC removes their membership and clears the stored section of their open requests, and the handover of a leaver's work to the GC clears it too.
  Deleting a section clears the stored section of every request that carried it, open and closed.
  Those three are the only places a stored section is removed, and each locks its requests before any membership row.
- A GC handover (appointing a new GC while one exists) makes the old GC the one outgoing GC of the tenant: they lose `gc`, `handler`, and `section_manager`, keep `tenant_admin`, `it_admin`, and `requester`, and hold `outgoing_gc` until `ends_at`, one calendar month later.
  While her `outgoing_gc` grant is live (before `ends_at`), the outgoing GC cannot appoint anyone as GC (403), herself or a third person; another Tenant-Admin can, including naming her back.
  She cannot end her own month with `endOutgoingGc` either (403); another holder of `roles.manage_admin` can.
  A second handover deletes the earlier outgoing GC grant, so `endOutgoingGc` (which has no body) always means one person.
- Erasure (FR-8.13) keeps the user row and clears what is personal: name, email, password, every role grant, sessions, invitations, reset and verification links, pending emails, notifications, lookup counts, the rate-limit rows holding the email, the text of the person's own messages (body set to null), and the file names on their messages (replaced by a fixed `deleted`).
  Requests, their subject and description, and the attached files stay as company records (ADR 0013).
  A person can be erased only when they are not `active` (ADR 0013), so a leaver is deactivated first and their work has already moved.
  A decision, to carry out or to refuse, is stored in `ErasureDecision`; a refusal keeps the GC's reason, and the record of changes holds only the code.
- Deactivating a user who never finished sign-up (`prepared`, `invited`, `pending_verification`) clears their personal data the same way: the row stays, name, email, and password are cleared, `erased_at` is set, status is `deactivated`, and roles, invitations, verification and reset links, pending emails, notifications, lookup counts, and the rate-limit rows holding the email are deleted.
  It writes no `ErasureDecision` row; an IT-Admin or Tenant-Admin does it.
  Every link to the row still holds and shows `erased: true`, and the address is free.
  The address may come back by a new invitation, by logging a request for it, or by the person signing up again on a registered domain, each as a new account, so reactivating them is 409 `invalid_transition`.
  A user who finished sign-up is deactivated without clearing and can be reactivated.
- Derived, never stored: deadlines, at-risk and overdue flags, oversight counts, and permissions (a fixed role-to-permission map in code, FR-R2).
- One open pause per request is a partial unique index on `ClockPause` where `ended_at` is null; a requester pause must point at a question message of its own request, used by one pause only (phase 4).
- A prepared account (made when a handler logs a request for a new address) holds at most one live invite: `Invitation` is keyed by user, like the email verification, a newer logging replaces it, and accepting deletes it (phase 5).
  An `invited` account (made by `inviteUser`, with its roles) holds one the same way; accepting the invite deletes it, and so does sign-up on that address, which turns the account into a pending one like a prepared account (phase 7).
  `resendInvitation` replaces that invite with a new one, valid 7 days, and drops an invitation email not sent yet.
  `requester_was_active` is kept at logging because users keep no activation date, and it is null exactly when `logged_by` is null.
- Fire-once escalation is a unique rule on `Escalation (request, level)`, so a repeated sweep cannot double-alert (FR-6.5).
  The row is the receipt: only the transaction that inserted it writes the notification and email, and the recipient is the handler for `sla_at_risk`, the manager of the request's stored section for `sla_breached` (the GC when the request has no stored section, its section has no manager, or the manager is the handler), and the GC for the other three (FR-6.7 skips a self-alert).
- Emails are written to `OutboxEmail` in the same transaction as the change that causes them.

## 4. Contract

The contract is [contracts/openapi.yaml](../contracts/openapi.yaml), owned and edited by this repo (ADR 0006).
- Endpoints follow the journeys: auth, requests, triage and work commands, messages, attachments, notifications, oversight, organization, legal team, users, privacy.
- Every state change is its own `POST` command with its own schema, permission, and audit code.
- A resource the caller may not see is `404`, so an investigation's existence never leaks; `403` means visible but not allowed; `409` means a state rule was broken.
- Each request response carries `allowedActions`, computed by the server, so stage and permission rules live only here.
- `clock` is derived on every read and is `null` for requesters.
- Tenant lifecycle (phase 11, built): suspension, the read-only window, the export (FR-8.12b), and deletion (FR-8.12c) are designed in [operator-design.md](operator-design.md) section 6 and ADR 0016 and 0017.
  Operators start and end them through `/op`.
  The tenant contract gains only the refusals (409 `tenant_suspended`, `tenant_ended`, `export_not_ready`) and `getTenantExport`, which the GC calls and operators never see.

## 5. Cross-cutting

The operator side (operator accounts, their second-factor sign-in, and tenant creation) has its own accounts, sessions, cookie, path prefix (`/op`), and contract; it is described in [operator-design.md](operator-design.md).
Its pages are under `/operator` on the same web address as the tenant pages.
The items below are the tenant side's.

- **Sessions** (ADR 0007): a Postgres session row, its random ID in an `HttpOnly`, `SameSite=Lax` cookie; 30 minutes idle, 12 hours total; deleted on deactivation and password reset.
  The cookie has `Path=/api`.
  Cross-site forgery is blocked by `SameSite` plus one `Origin` check against `APP_BASE_URL` on every state-changing call of both sides.
  The app does not check the `Host` header, and it sends no cross-origin headers.
- **Login protection** (ADR 0007): passwords 12 to 128 characters, no composition rules, common-password list; 5 failures per account in 15 minutes lock login for 15 minutes, plus a per-IP limit.
- **Errors** (ADR 0006): RFC 9457 problem details with a stable `code`; `404` for anything the caller may not see.
- **Logging** (ADR 0001): standard output, IDs only, never names, emails, or request content.
- **Authorization** (ADR 0008): a fixed role-to-permission map plus one policy function per action that checks the permission, then the caller's relationship to the record; the same functions produce `allowedActions`.
- **Validation** (ADR 0009): input is validated against `openapi.yaml` at runtime and responses against it in tests; business rules return their own `409` or `422` codes.
- **Background loop**: every 60 seconds, holding a Postgres advisory lock so only one loop runs at a time.
  A pass that loses the lock (its database connection dropped) finishes the item in progress and leaves the rest to the next pass.
  Queuing the export notices and deletion reminders has no items to stop between, so it finishes whole; the outbox's unique key queues each email once.
  Each pass fires escalations (unique per request and level, one transaction per request, each tenant's calendar and GC read once), deletes the one tenant whose deletion is due (operator-design.md section 6), sends outbox emails (growing retry delays, failed after 8 attempts; an email to an erased or a deactivated recipient fails at once and for good as `recipient_erased` or `recipient_deactivated`, and reactivating the user does not resend it), builds one tenant export, queues the export notices and deletion reminders and sends the customer contacts' emails, removes discarded export files, and cleans expired sessions, login counters, old contact emails, and unlinked uploads.
  A suspended, read-only, or deleting tenant gets no escalations, and its outbox emails other than sign-in ones wait for a resume, or are deleted with the tenant.
- **Expiry is derived, not scheduled**: time-bound access (outgoing GC, sessions) is checked against `ends_at` and the current time on every use.
- **Backups keep erased data**: an erasure clears the live database at once, but backups made before it hold the data until they expire after 25 days (ADR 0001); the contract says so and the operator runbook names it.
- **Time**: all clock code reads time from one injectable `now()`, so the NFR-7 test set can pin any moment.
- **Attachments**: at most 25 MiB (26,214,400 bytes); PDF, Word, Excel, JPEG, PNG; stored under random keys; downloads through short-lived signed links.
  A link is signed for the storage address the browser can reach (`S3_PUBLIC_ENDPOINT`, when storage's own address is private) and at the real time, which storage judges it by.
  No virus scanning yet; add a self-hosted scanner when a customer security review asks for it.

## 6. Stack

Details and rejected options in ADR 0010.

| Piece | Choice | Why |
|---|---|---|
| Runtime | Node 26 LTS, TypeScript, pnpm | What the owner knows; nothing requires otherwise. |
| HTTP | Fastify | Native JSON Schema validation fits the contract-as-validator rule (ADR 0009); logging built in. |
| Database | Postgres 18 | Portable (ADR 0001); built-in `uuidv7()` (ADR 0006). |
| Data access | Kysely, `pg`, plain SQL migrations | Composite keys, partial unique index, audit trigger, advisory lock, and medians are SQL-shaped. |
| Passwords | `node:crypto` scrypt | Memory-hard and built in; no dependency. |
| Dates | `Intl` | Riyadh has no daylight saving time; Hijri display is the frontend's job. |
| Email | `nodemailer` over SMTP | Portable; one module. |
| Files | `@aws-sdk/client-s3` and presigner | Speaks to any S3-compatible store; one module. |
| Tests, lint | `vitest` on a real Postgres, Biome | Database rules only exist in a real database. |
| Local | Docker Compose: Postgres 18, Mailpit, S3-compatible server | Mirrors production one to one. |

## 7. Known risks and growth paths

- **Clock engine correctness** will hurt first: every deadline, alert, and oversight figure depends on it, and Ramadan hours, holidays added mid-request, and pauses interact (NFR-7).
  Fix: build it as a pure function over facts with a fixed table of expected deadlines to the minute, before any endpoint uses it.
- **Sweep cost** grows with open requests, since each sweep recomputes every clock.
  Trigger: each pass logs its escalation duration, at `warn` over 1 second (phase 6).
  Fix: store a `next_check_at` per request from the same escalation rule (it already returns the next due instant), recompute it on every change, and sweep only due rows, with an ADR; move the loop to its own process if that is not enough (ADR 0002).
- **Derived list cost** grows with the live requests: `triage` is ordered by the derived notice deadline, and `at_risk`, `overdue`, and the oversight figures filter by the derived clock status, so each reads the whole visible set and pages or counts in the app (phase 1 T22, phase 6).
  `awaiting_my_approval` also pages in the app: it reads the visible open requests in Approval and keeps those `canApprove` allows.
  Fix: store the deadline or status and rewrite it on every calendar change, which needs an ADR; trigger is a triage queue or open set in the thousands.
  For `awaiting_my_approval` the fix is an index on open requests in Approval, when the list misses NFR-10 or a tenant's open requests reach the thousands.
- **Postgres 18 on the Saudi provider**: managed databases lag new major versions.
  Fix: generate UUIDv7 in the app; nothing else needs version 18.
- **No virus scanning on uploads** will be the first question in a customer IT security review.
  Fix: a self-hosted scanner in the upload path when a review asks.
- **A query bypassing the visibility builder** would leak across tenants or past need-to-know.
  Fix: NFR-3 tests on every endpoint now; row-level security when a second developer joins (ADR 0003).

## 8. Pending sync

- Contract v0.1 handed off to `amoorihesham/watheeq-front` in issue #1; it is closed by the frontend once acted on.
