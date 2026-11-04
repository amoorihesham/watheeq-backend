# 0003 - Shared tables with tenant_id, one tenant per user

Status: accepted, 2026-11-04

## Context
One system holds many companies' legal work, and a leak between tenants ends the business (NFR-3).
Inside a tenant, need-to-know rules (assigned handler, section, investigations hidden even from counts) depend on assignments that change constantly, so they can only be enforced in application code (FR-R9 to FR-R11, FR-7.2).
Requesters are identified by their company email domain (FR-2.1).

## Options
- A. Shared tables with `tenant_id` on every row, filtered by one central visibility query builder, with composite foreign keys.
- B. A plus Postgres row-level security.
- C. A schema per tenant.
- For users: one tenant per user with globally unique email; or one person with memberships in several tenants.

## Decision
- A.
  Every read of tenant data goes through one visibility builder, whose first clause is the tenant filter and whose next clauses are the need-to-know rules.
  Every link between tenant rows is a composite foreign key that includes `tenant_id`, so the database refuses a link across tenants.
- Each user belongs to exactly one tenant, and email is unique across the whole system, so login finds the tenant from the email alone.
- Each email domain belongs to exactly one tenant.

## Consequences
- One set of tables and one migration path; the sweep loop reads across tenants with plain queries.
- The remaining risk is a query that bypasses the builder; NFR-3 tests call every endpoint with another tenant's identifiers to catch it.
- Deferred hardening: row-level security, triggered by a second developer joining or by any query found bypassing the builder.
- A contractor invited by two tenants with the same address is refused by the second; they use another address.
  Revisit with multi-tenant memberships if this becomes a real support case.
