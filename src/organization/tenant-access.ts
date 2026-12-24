import { type RawBuilder, sql } from 'kysely';
import { Refusal } from '../core/refusal.ts';
import type { Db } from '../platform/db/db.ts';
import { type TenantAccess, tenantAccessAt } from './core/tenant-lifecycle.ts';
import { findTenantDeletionFacts, lockTenantRowShared } from './queries.ts';

/**
 * The tenant's access (ADR 0017), read from its stored facts at `now`. The session lookup, the
 * `Me` read, and this file all select the same three facts, so the gate, sign-in, and the views
 * cannot disagree: `tenants.ends_on`, `tenants.deleted_at`, and an open `tenant_suspensions` row.
 */

/** `EXISTS` an open suspension of the tenant whose ID column `tenantIdRef` names, e.g. `t.id`. */
export function hasOpenSuspension(tenantIdRef: string): RawBuilder<boolean> {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM tenant_suspensions ts
    WHERE ts.tenant_id = ${sql.ref(tenantIdRef)} AND ts.ended_at IS NULL
  )`;
}

export type TenantFactRow = { ends_on: string | null; deleted_at: Date | null; suspended: boolean };

export function accessOfRow(row: TenantFactRow, now: Date): TenantAccess {
  return tenantAccessAt(
    { suspended: row.suspended, endsOn: row.ends_on, deletedAt: row.deleted_at },
    now,
  );
}

/** One primary-key read plus one probe of the one-open-suspension index; null for no such tenant. */
export async function findTenantAccess(
  db: Db,
  tenantId: string,
  now: Date,
): Promise<TenantAccess | null> {
  const row = await db
    .selectFrom('tenants as t')
    .select(['t.ends_on', 't.deleted_at', hasOpenSuspension('t.id').as('suspended')])
    .where('t.id', '=', tenantId)
    .executeTakeFirst();
  return row ? accessOfRow(row, now) : null;
}

/**
 * The tenants among `tenantIds` that are quiet right now: suspended, read-only, or deleting. The
 * sweep sends them no alerts and holds their non-account emails (ADR 0017).
 */
export async function findQuietTenantIds(
  db: Db,
  tenantIds: readonly string[],
  now: Date,
): Promise<Set<string>> {
  if (tenantIds.length === 0) return new Set();
  const rows = await db
    .selectFrom('tenants as t')
    .select(['t.id', 't.ends_on', 't.deleted_at', hasOpenSuspension('t.id').as('suspended')])
    .where('t.id', 'in', [...tenantIds])
    .execute();
  return new Set(rows.filter((row) => accessOfRow(row, now) !== 'open').map((row) => row.id));
}

/**
 * For a command that a link's holder runs without a session (accepting an invite, verifying an
 * email): a new person joining is a change, so a suspended or read-only tenant refuses it with
 * 409, and a closed or missing one answers as an unknown link (ADR 0017).
 */
export function requireOpenTenant(access: TenantAccess | null): void {
  if (access === 'open') return;
  if (access === 'suspended') throw new Refusal('conflict', 'tenant_suspended');
  if (access === 'read_only') throw new Refusal('conflict', 'tenant_ended');
  throw new Refusal('bad_request', 'token_invalid');
}

/**
 * For an operator command that fixes the first Tenant-Admin's invite (resend, change): the link
 * could not be accepted while the tenant is suspended or read-only, so the command refuses with
 * 409 `tenant_suspended` or `tenant_ended`, and a deleting or deleted tenant with 409
 * `invalid_transition`. The tenant row is locked `FOR SHARE` first, so a suspension in flight
 * finishes before this judges and a later one waits for the command's transaction; 404 when there
 * is no such tenant. Call it after the caller's operator row is locked and before the account's.
 */
export async function requireTenantCanAcceptInvite(
  tx: Db,
  tenantId: string,
  now: Date,
): Promise<void> {
  if (!(await lockTenantRowShared(tx, tenantId))) throw new Refusal('not_found', 'not_found');
  const access = await requireTenantNotClosed(tx, tenantId, now);
  if (access === 'suspended') throw new Refusal('conflict', 'tenant_suspended');
  if (access === 'read_only') throw new Refusal('conflict', 'tenant_ended');
}

/**
 * For an operator command that changes a tenant's end (set, cancel): 409 `invalid_transition`
 * when the deletion run has begun on the tenant (`deletion_attempts` above 0), or the deletion day
 * (`tenant-lifecycle.ts`) has come on the database's own Riyadh date, which is the clock the run
 * and `delete_tenant_audit_events` judge on. The command's own check reads the app clock, which can
 * be a second behind at midnight; this one cannot disagree with the run. Call it with the tenant
 * row locked, so the run (which marks and re-checks under the same lock) and the command never both
 * pass.
 */
export async function requireDeletionNotStarted(tx: Db, tenantId: string): Promise<void> {
  const facts = await findTenantDeletionFacts(tx, tenantId);
  if (facts && (facts.deletion_attempts > 0 || facts.due)) {
    throw new Refusal('conflict', 'invalid_transition');
  }
}

/**
 * For every operator command that changes a tenant: 409 `invalid_transition` once the tenant is
 * deleting or deleted. Deleting is judged like the deletion run does: the deletion day on the app
 * clock or on the database's own Riyadh date, or the run's mark (`requireDeletionNotStarted`),
 * until `deleted_at` is set. Returns the access for the caller's own state rules. Call it with the
 * tenant row locked (`FOR NO KEY UPDATE`, or `FOR SHARE` when the command only reads it), so the
 * run's mark and this check never both pass.
 */
export async function requireTenantNotClosed(
  tx: Db,
  tenantId: string,
  at: Date,
): Promise<TenantAccess> {
  const access = await findTenantAccess(tx, tenantId, at);
  if (access === null) throw new Refusal('not_found', 'not_found');
  if (access === 'closed') throw new Refusal('conflict', 'invalid_transition');
  await requireDeletionNotStarted(tx, tenantId);
  return access;
}
