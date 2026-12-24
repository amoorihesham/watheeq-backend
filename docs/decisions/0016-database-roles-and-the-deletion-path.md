# 0016 - Database roles: an owner that migrates, an app role that cannot rewrite the record, and a guarded deletion function

Status: accepted, 2026-12-22; amended 2026-12-24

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
- The guard includes a trigger on `tenants.ends_on`, because `watheeq_app` holds `UPDATE` on `tenants` and could otherwise backdate a live tenant's end date and call the function.
  The trigger refuses, for every role except the owner, an end date before today's date in Riyadh on the database's clock, and any change to an end date whose day 29 has come, so a due date cannot be moved or cleared.
  It raises SQLSTATE `23514` with the constraint name `tenants_ends_on_not_past` or `tenants_ends_on_due`.
  The end-date commands check on the app clock first and turn the trigger's refusal into 422 or 409 if the two clocks disagree at midnight.
- The sweep reads the list of tenants due for deletion with the database's own Riyadh date, the same clock the function checks, so a few seconds of clock skew at midnight is never recorded as a failed run and never alerts Owners.

## Consequences
- Someone holding only the app's password cannot update, delete, or truncate either record, and cannot remove a live tenant's record through the function.
- Roles are cluster-wide, so the managed database must let the owner create a role.
  If the Saudi provider refuses `CREATE ROLE`, switch to roles made by an infrastructure script and migrations that only grant to a role named in config; trigger: the first deployment.
- A grant missed by a later migration shows in tests, not in production.
- The deletion guard reads the database clock, not the app's injected one, so tests and the demo set end dates relative to the database's real date instead of a pinned instant.
  If the database clock cannot be trusted to match the app's, such as a database in another time zone setting, revisit the guard.
- A test that needs a past or due end date seeds it as the owner, who is exempt from the end-date trigger.
- Helpers that need the owner (lifting the operator trigger in tests, creating databases, schema tests that expect the trigger) use an owner connection.
- The roadmap's pre-deployment item about a database user that can only `SELECT` and `INSERT` on `audit_events` is answered by this decision.

## Amendment, 2026-12-24
The owner changed the end timeline ([phase-12.md](../phases/phase-12.md)).
The two roles, the guarded function, and the trigger stay as decided; the day they guard and the handling of a failed run change.

- A tenant stays read-only for 30 days, where its end date is day 1, and deletion is due from 00:00 Riyadh of day 31.
- `delete_tenant_audit_events` refuses unless the tenant's end date plus 30 days is on or before the database's own date in Riyadh.
  The trigger on `tenants.ends_on` refuses any change to an end date whose day 31 has come.
- The rule is `tenant_deletion_due`, which migration 0043 of phase 12 replaces with the same signature, `search_path`, and grants; migration 0041 is not edited.
- The same migration replaces `delete_tenant_audit_events`, so that it reads the tenant row `FOR NO KEY UPDATE` and calls `pg_catalog.now()` and `pg_catalog.set_config()`, with the same signature, `search_path`, and grants.
  Without the lock, a direct call as `watheeq_app` can race an uncommitted cancel begun before midnight and delete the record of a tenant that stays live.
- A failed run is retried once a day, at most 5 times.
  When the fifth retry fails, `tenants.deletion_stopped_at` is set and the sweep no longer reads the tenant as due.
  An engineer clears the stop once the cause is fixed.
- Each attempt has a record in `tenant_deletion_runs`.
  It is Watheeq's operator-side history with no tenant content, so the deletion keeps it.
- The new days and the replaced function are built (migration 0043).
  The daily retries, the stop, and the attempt records are not built yet; until they are, a failed run is retried hourly with no limit.
