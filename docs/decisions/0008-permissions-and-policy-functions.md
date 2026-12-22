# 0008 - Fixed permission map plus one policy function per action

Status: accepted, 2026-11-04; amended 2026-11-24 (`request.approve_any`)

## Context
Roles are fixed, and access is checked by permission, never by role name (FR-R1, FR-R2).
Most access rules depend on the caller's relationship to a record, not only on their role: the assigned handler (FR-R10), the section manager of the handler's section (FR-R10a, FR-5.9), no self-approval (FR-5.11), and investigations limited to the requester, assigned handler, and GC (FR-R11, FR-5.10, FR-6.8).
The server sends `allowedActions` with each request (ADR 0006), which must match what the server then accepts.

## Options
- A. A static role-to-permission map, plus one policy function per action that checks the permission and then the relationship, in our own code.
- B. An authorization library such as CASL.
- C. An external policy engine such as OPA or Cedar.

## Decision
A.
- `roles` maps each fixed role to permission codes; a user's permissions are the union over their active role grants.
- `policies` holds one function per action (`canAccept`, `canApprove`, ...) taking the user and the record; each checks a permission first, then the relationship.
- The same policy functions compute `allowedActions`, and every command endpoint calls its policy before acting.
- The visibility builder (ADR 0003) answers "which records may this user see"; policies answer "may this user do this to this record".
- Permission catalog:

| Permission | Roles |
|---|---|
| `request.submit`, `request.withdraw_own` | requester, handler, section_manager, gc |
| `request.log_on_behalf` | handler, section_manager, gc |
| `request.work` (move, pause, ask, internal notes, close) | handler, section_manager, gc |
| `request.approve` | section_manager, gc |
| `request.approve_any` (approve or send back any request in Approval, an investigation, or one's own) | gc |
| `request.triage` (accept, reject, edit, reassign, change requester, log investigations) | gc |
| `request.delete` | gc |
| `request.read_all` | gc, outgoing_gc |
| `oversight.section` | section_manager |
| `oversight.tenant` | gc |
| `team.manage` (sections, SLA policies, handler and section manager roles) | gc, tenant_admin |
| `org.manage` (email domains, calendar, invitations outside domains) | it_admin, tenant_admin |
| `users.status` (deactivate, reactivate) | it_admin, tenant_admin |
| `roles.manage_admin` (IT-Admin and Tenant-Admin roles, GC appointment, ending outgoing GC) | tenant_admin |
| `privacy.erasure` | gc |
| `audit.read` | gc, tenant_admin |
| `tenant.export` | gc |

## Consequences
- One file answers "who may do X", and a table-driven test covers every action against every role and relationship.
- The button the frontend shows and the check the server runs come from the same function, so they cannot drift.
- Tenant-defined roles (PRD Later list) become rows mapping to the same permission codes; relationships stay in code.
- B and C were rejected as a new syntax or service for rules that fit in plain functions.

## Amendment, 2026-11-24: `request.approve_any`
FR-5.9 to FR-5.11 give the GC powers a section manager lacks: always approve, approve investigations, and approve a request they handle themselves.
FR-R2 forbids checking the role name, and `request.approve` is held by both roles, so it cannot tell them apart.
Decision: a new permission `request.approve_any`, held only by the GC; a permission names a power, so a new power gets a new name.
- `canApprove` and `canSendBack` check `request.approve_any` for the GC path of phase 3; the section manager's path of phase 8 keeps `request.approve` plus the section relationship.
- Rejected: reading "has `request.approve` and `request.triage`" as "is the GC". The day triage is delegated, approval would silently move with it.
- The contract's `Permission` enum lists `request.approve_any` from v0.5.
