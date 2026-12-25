# 0015 - Operator sign-in: password and authenticator code, sealed secret, emailed relink, its own contract

Status: accepted, 2026-12-20; amended 2026-12-25

## Context
One operator account reaches every tenant (ADR 0014), so one stolen password must never be enough (NFR-O1), and a leaked database backup must not hand over both factors.
ADR 0007 fixed server-side sessions for tenant users; operator sign-in reuses that shape with stricter limits.
Phase 10 questions Q2 to Q4 and three defaults shape this and are hard to change once operators exist.

## Options
- Check the authenticator code (TOTP, RFC 6238) with `node:crypto` (about 60 lines, proven by the RFC's vectors), or add the `otpauth` package.
- Store the authenticator secret sealed with AES-256-GCM under a key from config (`OPERATOR_SECRET_KEY`), or as it is.
- After an Owner resets a second factor, let the operator link a new one at the next sign-in with the password alone, or only through an emailed link that also needs the password.
- Describe operator operations in the tenant contract, or in a contract of their own.

## Decision
- The code check is written with `node:crypto` and proven by the RFC 6238 vectors; no new dependency.
  A code is accepted for the current 30-second step and one either side, and a step at or before the operator's last used step is refused.
- The secret is sealed with AES-256-GCM under `OPERATOR_SECRET_KEY`, a 32-byte key in config that is never in the database or its backups.
  It is the app's only encryption key, since passwords are hashed and need none.
- A reset clears the secret, ends the sessions, and emails a relink link valid 24 hours; relinking needs the link and the existing password, so the password alone never opens a session.
  A first invite works the same way with a 7-day link and a new password.
  This replaces the PRD's "at the next sign-in" wording (FR-O1.3).
- Sign-in is one call with email, password, and code; a well-formed wrong code, a reused code, an unenrolled or deactivated account, and a wrong password all answer the same 401 `invalid_credentials`.
  Failures count like the tenant's (5 per email and 30 per IP in 15 minutes) in a separate table, so neither sign-in can lock the other.
- Sessions are server-side rows as in ADR 0007, with cookie `watheeq_ops_session`, host-only, `HttpOnly`, `Secure`, `SameSite=Strict`, 15 minutes idle and 8 hours in total.
  Deactivation and a factor reset delete the operator's sessions.
- Operator operations have their own contract, `contracts/operator.yaml`, with its own server, cookie scheme, and version; the tenant contract keeps its one server.

## Consequences
- The deployment gains one secret to keep and rotate; losing it means every operator links a new authenticator, and rotating it without that waits for the first planned rotation.
- A lost authenticator needs another Owner to reset it; recovery codes wait until there are more than three Owners or a reset is needed with no Owner reachable.
- A reset needs the operator's mailbox, which Watheeq controls; if operators ever share no such mailbox, revisit the relink step.
- The frontend's API client holds two contracts and two base URLs, and the operator app is built against `operator.yaml` (phase 10 Q1).
- The tenant contract's coverage and isolation tests stay as they are; the operator contract gets its own coverage in the same phase.

## Amendment, 2026-12-25
[ADR 0018](0018-one-origin-split-by-path.md) replaces the separate operator host of ADR 0014, so the two base URLs in the consequences above are now the two paths `/api` and `/op` of one origin.
The operator app is the pages under `/operator`.
The operator session cookie has `Path=/op`.
