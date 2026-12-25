# 0007 - Server-side sessions in an HttpOnly cookie

Status: accepted, 2026-11-04; amended 2026-12-25

## Context
A deactivated user's session must be refused on its next action (FR-8.4), a password reset must end all other sessions (FR-8.3), and idle sessions must expire (NFR-12).
Every purchase passes an IT security review that checks password, lockout, and session rules (NFR-12).
The system holds legal secrets, so a stolen session is the main account risk.

## Options
- A. A session row in Postgres, its random ID in an `HttpOnly`, `Secure`, `SameSite=Lax` cookie.
- B. A signed stateless token (JWT), optionally short-lived with refresh tokens.
- C. A session row in Postgres, its token sent in the `Authorization` header and stored by the frontend.

## Decision
A.
- The cookie holds only a random session ID; the server stores a hash of it with user, created time, and last-seen time.
- Sessions end after 30 minutes idle and 12 hours in total.
- Deactivation and password reset delete the user's session rows.
- Cross-site request forgery is blocked by `SameSite=Lax` and by refusing state-changing calls whose `Origin` header is not the configured frontend origin; no CSRF tokens.
- Passwords: at least 12 and at most 128 characters, no composition rules, refused when on a bundled common-password list.
- Failed logins: 5 per account within 15 minutes lock that account's login for 15 minutes; a per-IP limit applies as well; counters live in Postgres.

## Consequences
- Revocation is immediate, at the cost of one indexed lookup per request.
- The frontend must be on the same site as the API (for example `app.` and `api.` under one domain) and send credentials with every call; it never handles a token.
- No Redis: sessions and login counters are Postgres rows, cleaned by the sweep loop.
- B was rejected because it cannot meet FR-8.4 without a per-request database check; C was rejected because a script-readable token is exposed to cross-site scripting.

## Amendment, 2026-12-25
[ADR 0018](0018-one-origin-split-by-path.md) replaces the consequence that the frontend may be on another host of the same site.
The pages and the API share one origin, and the backend sends no CORS headers.
The tenant session cookie has `Path=/api`.
