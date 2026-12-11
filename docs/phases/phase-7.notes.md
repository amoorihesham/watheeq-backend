# Phase 7 notes for the retro

- 2026-12-11 T15: deferred hardening, per Q9 (a).
  The app and the migrations share one database user, `watheeq`, the superuser that owns `audit_events`, so it could run `ALTER TABLE audit_events DISABLE TRIGGER`.
  `test/tenancy-schema.test.ts` proves update, delete, and truncate are refused from the app's connection; a runtime user with `SELECT, INSERT` only is on the roadmap's pre-deployment list.
  Trigger: the deployment phase, before any real tenant data exists (or earlier if a deployment moves before phase 9).
- 2026-12-11 T15: `GET /audit-events` orders by `(at, id)` per tenant with no index for it (the only audit index starts with `target_id`).
  Trigger: add `(tenant_id, at, id)` when this list's query is slow, which is when a tenant holds tens of thousands of events.
