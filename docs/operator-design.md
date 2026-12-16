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
