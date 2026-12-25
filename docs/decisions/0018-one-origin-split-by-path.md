# 0018 - One origin for the tenant and operator sides, split by path

Status: accepted, 2026-12-25

## Context
[ADR 0014](0014-operator-api-on-its-own-host.md) put the operator API on its own host name, so the browser never attaches the operator cookie to a tenant call.
The owner has now decided that the frontend is one repo, and that tenant pages and operator pages share one origin (scheme, host, and port).
Tenant pages call only `/api`, operator pages call only `/op`, and operator pages live under `/operator`.
Operators still reach every tenant, and operator accounts still stay apart from tenant accounts (FR-O0.1).
ADR 0002 keeps the backend to one deployable and one process.

## Options
- A. Separate hosts, as ADR 0014 has it: the operator pages and API have their own host name, cookie, and allowed `Origin`.
  A script injected into a tenant page cannot use the operator session.
- B. One repo with two origins: the frontend keeps both sides in one repo and serves each side on its own origin, and the backend stays as in A.
  It keeps the protection of A, but the two sides do not share one web address.
- C. One origin, split by path: one web address serves both sides, and the backend picks the side by the path (`/api` or `/op`) instead of the `Host` header.
  One web address to deploy, but a script on any page of the site can use the operator session.

## Decision
C (owner's decision of 2026-12-25).
Every tenant route starts with `/api/` and every operator route starts with `/op/`, and a path without a prefix is `404`.
The backend owns the prefix and no proxy strips it.
Sign-in, sessions, and cookies stay separate for the two sides, and each cookie has the path of its side, `/api` or `/op`.
One `Origin` check against `APP_BASE_URL` covers both sides.

## Accepted risk
A script injected into any page of the site can use the session of an operator signed in on that browser, for reads and writes, and an operator reaches every tenant.
The `Origin` check cannot stop it, because tenant pages and operator pages send the same origin.
The two protections against it are in "Deferred hardening" below, each with the moment it is due.

## Deferred hardening
- Content-Security-Policy, a header that lets the browser run only our own scripts: before the first deployment, in the server that serves the pages.
- A fresh authenticator code for suspending or ending a tenant, inviting an operator, and changing an operator's role: before the first real customer.
  It changes the operator contract, so it gets its own plan.

## Consequences
- ADR 0002 stands: one process, one image, one sweep loop.
- Production needs one DNS name and one TLS certificate.
- Config has one origin setting, `APP_BASE_URL`, and `API_HOST`, `OPERATOR_API_HOST`, and `OPERATOR_APP_BASE_URL` are removed.
- The app no longer checks the `Host` header, and it sends no CORS headers, since no other origin needs to read a reply.
- The cookie paths keep each cookie off the other side's calls, but they do not stop an injected script.
- The read-only gate of ADR 0017 stays on the tenant routes only, now those under `/api`.
- The contracts keep their paths as written, and only their `servers.url` changes.
- Operator email links point to pages under `/operator`.
- The frontend's proxy must stop stripping `/api` and must pass `/op/` through, so its change goes in together with the backend's.

## What would reverse it
A customer security review that asks for a separate operator address.
