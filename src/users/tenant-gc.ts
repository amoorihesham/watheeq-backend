import type { Db } from '../platform/db/db.ts';

/**
 * The user holding the tenant's live `gc` grant at `now`, or null. There is one per tenant
 * (`role_grants_one_gc_per_tenant`). Only the `gc` role counts: an outgoing GC (`outgoing_gc`)
 * and an expired grant are never returned, so the outgoing-GC rule lives in this one query.
 */
export async function findTenantGcId(db: Db, tenantId: string, now: Date): Promise<string | null> {
  const row = await db
    .selectFrom('role_grants')
    .select('user_id')
    .where('tenant_id', '=', tenantId)
    .where('role', '=', 'gc')
    .where((eb) => eb.or([eb('ends_at', 'is', null), eb('ends_at', '>', now)]))
    .executeTakeFirst();
  return row?.user_id ?? null;
}

/**
 * Locks the tenant's live `gc` grant `FOR KEY SHARE` and returns its user, or null. A command
 * that must not store work for a tenant with no GC reads it with this inside its transaction:
 * a handover that deletes the grant waits for the reader, and the reader waits for a handover
 * already holding the delete.
 *
 * `FOR KEY SHARE` is the weakest lock that conflicts with a `DELETE`, and it does not conflict
 * with another `FOR KEY SHARE` or with an update of a non-key column, so many requests can be
 * created at once; nothing here changes the grant, so a stronger lock would only add waits.
 */
export async function lockLiveGcGrant(db: Db, tenantId: string, now: Date): Promise<string | null> {
  if (!db.isTransaction) throw new Error('lockLiveGcGrant needs a transaction');
  // Under READ COMMITTED a locked select that waited for a handover finds its row deleted and
  // skips it, and the new GC's grant, inserted by that handover, is outside the statement's
  // snapshot: the first answer is null though the tenant always had a GC. A new statement sees
  // the committed grant and locks it, so one more read; a second null is real.
  return (
    (await selectLockedGcGrant(db, tenantId, now)) ?? (await selectLockedGcGrant(db, tenantId, now))
  );
}

async function selectLockedGcGrant(db: Db, tenantId: string, now: Date): Promise<string | null> {
  const row = await db
    .selectFrom('role_grants')
    .select('user_id')
    .where('tenant_id', '=', tenantId)
    .where('role', '=', 'gc')
    .where((eb) => eb.or([eb('ends_at', 'is', null), eb('ends_at', '>', now)]))
    .forKeyShare()
    .executeTakeFirst();
  return row?.user_id ?? null;
}
