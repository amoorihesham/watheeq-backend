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
operator_events          id, operator_id?, action, tenant_id? (no foreign key), target_type, target_id, data, at
                         (append-only, same triggers as audit_events)
audit_events             + actor_kind (user | system | watheeq); 'user' exactly when actor_id is set
```

- No operator table carries `tenant_id` as a key: operators belong to no tenant (FR-O0.1).
- `operators.email` is not checked against `users.email`: the two sign-ins never look in each other's table, so the same address in both is two separate accounts.
- `operator_events.data` follows ADR 0005: no person's name, no email, and no request text. A tenant's name and domain are allowed (they are not personal data). Migration 0034's header says "never names or text"; it is an applied file and stays, and this line is the rule.
- `operator_events.tenant_id` has no foreign key, so the record outlives a deleted tenant and can hold events with no tenant.
- A tenant's state is derived from its own rows (`setting_up` until it has a domain and a GC, then `ready`), never stored.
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
  Operators touch no tenant table, so they meet the tenant lock order (users before requests) only in `createTenant`, which creates rows and waits on none.
- **Create a tenant:** one transaction builds the tenant with the defaults of `provisionTenant`, the optional first domain under the rules `addEmailDomain` applies, and an `invited` Tenant-Admin through `auth`'s `createInvitedAccount`; it writes `tenant.created` and `user.invited` as Watheeq in the tenant's record and `tenant.created` in the operator record.
- **Roles:** every operation checks the operator's role against the table in FR-O1.6 (renaming a tenant is allowed to the roles that may create one).
