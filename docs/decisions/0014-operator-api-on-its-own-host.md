# 0014 - Operator API in the same process, on its own host name

Status: replaced by [ADR 0018](0018-one-origin-split-by-path.md), 2026-12-25

## Context
Operators reach every tenant (operator-prd.md), so a stolen or misused operator session harms every customer, not one.
Operator accounts must stay apart from tenant accounts (FR-O0.1), and operator sign-in must be harder to abuse than tenant sign-in (NFR-O1).
A browser attaches a cookie to every call to the host that set it, whichever page makes the call.
Scenario: a Support operator is signed in, and a script-injection bug in the tenant web app runs code in the same browser; that code calls the operator API.
ADR 0002 keeps the backend to one deployable and one process.

## Options
- A. Same process, same host: operator routes under `/operator/*`, a separate cookie name, and an `Origin` check.
  The browser sends the operator cookie with the injected call, so the `Origin` check is the only lock.
- B. Same process and image, but operator routes answer only on a second host name, such as `ops-api.watheeq.sa`, with a host-only cookie and their own allowed `Origin`.
  The browser never attaches the operator cookie to a tenant-host call, and the `Origin` check is a second lock.
- C. A separate process, deployed on its own, possibly on a private network.
  As safe as B in the scenario, but two deploys, a split of background work, and the same database password in both, so little real isolation for the cost.

## Decision
B (decided 2026-12-15).
The app routes by the `Host` header: tenant routes answer only on the tenant API host, operator routes only on the operator API host; any other pairing is `404`.
Each host sets its own host-only cookie (no `Domain` attribute) and accepts state-changing calls only from its own web origin.
Locally the operator host is `ops.localhost`, which browsers resolve to the machine itself.

## Consequences
- ADR 0002 stands: one process, one image, one sweep loop, which also runs the operator's scheduled work.
- One more DNS name and TLS certificate in production; config gains the operator API host and the operator web origin.
- The contract gains a second server and a separate operator session scheme; the frontend's API client holds two base URLs.
- Restricting the operator host to office IPs or a VPN is a proxy rule with no code change; add it when a customer security review asks.
- Move to C when a review requires the operator side to be unreachable from the internet and a VPN in front of B is not accepted; real isolation then also needs separate database users.
