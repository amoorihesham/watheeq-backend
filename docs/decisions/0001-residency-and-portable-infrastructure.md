# 0001 - Saudi residency through portable infrastructure and short backups

Status: accepted, 2026-11-04; amended 2026-12-15 and 2026-12-24

## Context
All data, including backups and attachments, must stay in Saudi Arabia (NFR-1).
A tenant's data, including backups, must be gone within 30 days of its subscription ending (FR-8.12c).
The hosting provider is not chosen yet, and development starts on a local machine.
A database backup is one snapshot of all tenants, so one tenant cannot be removed from it.

## Options
- Backups: retention of at most 25 days; or a per-tenant encryption key deleted at exit (crypto-shredding); or a database per tenant.
- Infrastructure: portable building blocks reached through standard protocols; or a provider's own services (proprietary queues, auth, databases).

## Decision
- Backups are kept for at most 25 days.
  A leaving tenant's live data is deleted within days of exit, and every backup holding it expires by day 30 without any per-tenant action.
- The system is built only on building blocks every Saudi-region provider and a laptop offer: Postgres, S3-compatible object storage, SMTP, and containers.
  The code reaches them through their standard protocols, with connection details in environment variables.
- No external logging or error-tracking service at MVP; logs go to standard output on the host.
  Logs carry IDs, never names, emails, or request content, so person deletion (FR-8.13) and tenant deletion never have to reach into logs.
- The email provider is the one unavoidable third party that sees personal data (addresses); it is chosen with its own decision at the stack step.

## Consequences
- No restore is possible from more than 25 days ago; NFR-11 only needs recent recovery, so nothing in the PRD is lost.
- Choosing the provider later is a deployment task, not a code change.
- Local development mirrors production: local Postgres, a local S3-compatible store, a local mail catcher.
- Revisit backup retention if a customer contract demands longer recovery, using crypto-shredding at that point.
- Revisit external observability when the team cannot diagnose failures from host logs; the service must then run in Saudi Arabia.

## Amendment, 2026-12-15
A tenant now stays read-only for 28 days after its end and is deleted on day 29 (operator-prd.md D4b), so backups made during those days outlive day 30.
The promise in FR-8.12c changed instead of the retention: live data is gone within 30 days, and backups holding it expire within 25 days after that (operator-prd.md D11).
Backup retention stays at most 25 days; crypto-shredding is still the path if a customer refuses any backup retention past day 30.

Amended again on 2026-12-24, at the owner's decision ([phase-12.md](../phases/phase-12.md)):
A tenant stays read-only for 30 days, where its end date is day 1, and deletion is due from day 31.
The promise is now that live data is deleted within 35 days of the end date, and that backups holding it are gone within 60 days of the end date (35 days plus at most 25 days of backup retention).
These numbers replace the day 29, the 30 days, and the day 30 above.
Backup retention stays at most 25 days, and crypto-shredding is still the path if a customer refuses the backup retention this promise needs.
