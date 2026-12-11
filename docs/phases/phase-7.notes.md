# Phase 7 notes for the retro

- 2026-12-11 T15: deferred hardening, per Q9 (a).
  The app and the migrations share one database user, `watheeq`, the superuser that owns `audit_events`, so it could run `ALTER TABLE audit_events DISABLE TRIGGER`.
  `test/tenancy-schema.test.ts` proves update, delete, and truncate are refused from the app's connection; a runtime user with `SELECT, INSERT` only is on the roadmap's pre-deployment list.
  Trigger: the deployment phase, before any real tenant data exists (or earlier if a deployment moves before phase 9).
- 2026-12-11 T15: `GET /audit-events` orders by `(at, id)` per tenant with no index for it (the only audit index starts with `target_id`).
  Trigger: add `(tenant_id, at, id)` when this list's query is slow, which is when a tenant holds tens of thousands of events.

## Handoff draft: test profile

Title: Test profile changes for phase 7: IT-Admin account, new email links, live settings endpoints

Label: `handoff`.
Page: `docs/test-profile.md` in the backend repo, "Changes" line of 2026-12-11.
Not breaking: nothing you rely on moves.

What changed:
- New seeded account `it@acme.sa` (IT Admin, name `Acme IT`, locale `ar`, password `16734950TestUser!`).
  It holds `org.manage`: it changes the working calendar and the email domains.
- Three emails now exist, each with one link on `E2E_APP_BASE_URL`:
  - `user_invited`, sent by `POST /users/invitations`: `/accept-invite?token=<token>`.
  - `role_granted_by_other`, to the GC when someone else grants `handler` or `section_manager`: `/team`.
  - `work_reassigned_to_gc`, to the GC when a handler loses the role and open work moves to the GC: `/requests`.
- `GET /calendar` and `GET /sla-policies` are live (they answered 404 before).
  They return the seeded values the page already documents; the profile check compares both responses with the page.
- Rule for shared settings: the Acme tenant is shared by a whole run and its settings are now editable (calendar, holidays and Ramadan, SLA policies, email domains).
  A test that changes one must restore it before it ends, even on failure, or every later deadline moves.
  Prefer not to change them; restart the profile if a test cannot restore its change.

What to do: add `it@acme.sa` to your login fixtures when a screen needs it, and follow the restore rule in any test that edits settings.
Example: `GET /calendar` as `it@acme.sa` returns `{ "timezone": "Asia/Riyadh", "workDays": ["sunday","monday","tuesday","wednesday","thursday"], "workingHours": { "start": "08:00", "end": "17:00" } }`.
