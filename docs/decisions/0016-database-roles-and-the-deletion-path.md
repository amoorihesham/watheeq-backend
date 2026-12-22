# 0016 - Database roles: an owner that migrates, an app role that cannot rewrite the record, and a guarded deletion function

Status: accepted, 2026-12-22

## Context
Today the app connects as the superuser that also owns the tables.
The append-only trigger on `audit_events` and `operator_events` stops the app's code, but not anyone who holds the app's database password (NFR-O3).
Phase 11 deletes a whole tenant on day 29 with no operator step (FR-O6.5), and that includes its record of changes, which no app code may otherwise touch.
Phase 11 questions Q5 and Q6 shape this, and both are hard to change once data and deployments exist.

## Options
- Roles: a migration creates a group role `watheeq_app`, or an infrastructure script creates roles per environment, or keep one user.
- Deletion of `audit_events`: a function that checks the tenant's end date against the database's own clock, or a function that trusts a mark the app sets, or a separate script run with the owner's password.

## Decision
- Two roles.
  The owner runs migrations only (`pnpm db:migrate`, from `MIGRATION_DATABASE_URL`), and its password is never in the running app.
  The app, deletion included, connects as a login user that is a member of `watheeq_app`.
- A migration creates `watheeq_app` (no login) if it is missing.
  It grants `SELECT`, `INSERT`, `UPDATE`, and `DELETE` on every table, except `SELECT` and `INSERT` only on `audit_events` and `operator_events`.
  It sets default privileges so a table added later gets the same grants.
  The deployment adds a login user that is a member of the role.
  The test suite, the demo server, and the e2e profile run as a member too, so every grant the app needs is proven on every run.
- A function `delete_tenant_audit_events(tenant_id)` is owned by the owner and runs with its rights (`SECURITY DEFINER`); `EXECUTE` is granted to `watheeq_app`.
  It refuses unless the tenant's end date plus 28 days is on or before the database's own date in Riyadh.
  The append-only trigger lets a delete through only inside this function.
- The sweep reads the list of tenants due for deletion with the database's own Riyadh date, the same clock the function checks, so a few seconds of clock skew at midnight is never recorded as a failed run and never alerts Owners.

## Consequences
- Someone holding only the app's password cannot update, delete, or truncate either record, and cannot remove a live tenant's record through the function.
- Roles are cluster-wide, so the managed database must let the owner create a role.
  If the Saudi provider refuses `CREATE ROLE`, switch to roles made by an infrastructure script and migrations that only grant to a role named in config; trigger: the first deployment.
- A grant missed by a later migration shows in tests, not in production.
- The deletion guard reads the database clock, not the app's injected one, so tests and the demo set end dates relative to the database's real date instead of a pinned instant.
  If the database clock cannot be trusted to match the app's, such as a database in another time zone setting, revisit the guard.
- Helpers that need the owner (lifting the operator trigger in tests, creating databases, schema tests that expect the trigger) use an owner connection.
- The roadmap's pre-deployment item about a database user that can only `SELECT` and `INSERT` on `audit_events` is answered by this decision.
