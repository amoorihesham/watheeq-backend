import type { Db } from '../../src/platform/db/db.ts';

/** The stored facts of a tenant's lifecycle, set directly so a test can start from any of them. */
export async function openSuspensionRow(db: Db, tenantId: string, at: Date) {
  await db
    .insertInto('tenant_suspensions')
    .values({ tenant_id: tenantId, started_at: at })
    .execute();
}

export async function setEndsOn(db: Db, tenantId: string, endsOn: string | null) {
  await db.updateTable('tenants').set({ ends_on: endsOn }).where('id', '=', tenantId).execute();
}

export async function markDeleted(db: Db, tenantId: string, at: Date) {
  await db.updateTable('tenants').set({ deleted_at: at }).where('id', '=', tenantId).execute();
}

export async function suspensionRows(db: Db, tenantId: string) {
  return db
    .selectFrom('tenant_suspensions')
    .select(['started_at', 'ended_at'])
    .where('tenant_id', '=', tenantId)
    .orderBy('id')
    .execute();
}
