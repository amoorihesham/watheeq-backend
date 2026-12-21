import type { Db } from '../platform/db/db.ts';
import type { JsonObject } from '../platform/db/schema.ts';

export type NewAuditEvent = {
  tenantId: string;
  actorId: string | null;
  actorKind: 'user' | 'system' | 'watheeq';
  action: string;
  targetType: string;
  targetId: string;
  data: JsonObject;
  at: Date;
};

export async function insertAuditEvent(db: Db, event: NewAuditEvent) {
  await db
    .insertInto('audit_events')
    .values({
      tenant_id: event.tenantId,
      actor_id: event.actorId,
      actor_kind: event.actorKind,
      action: event.action,
      target_type: event.targetType,
      target_id: event.targetId,
      data: event.data,
      at: event.at,
    })
    .execute();
}

/**
 * One page of the tenant-level record, newest first: every event whose target is not a request
 * (those are read through a request's history). The ID breaks a tie between events at the same
 * instant, so the `(at, id)` keyset neither drops nor repeats one at a page boundary.
 */
export async function findTenantAuditEvents(
  db: Db,
  query: { tenantId: string; after: { at: Date; id: string } | null; limit: number },
) {
  let rows = db
    .selectFrom('audit_events')
    .select(['id', 'actor_id', 'actor_kind', 'action', 'target_type', 'target_id', 'data', 'at'])
    .where('tenant_id', '=', query.tenantId)
    .where('target_type', '<>', 'request');
  const { after } = query;
  if (after) {
    rows = rows.where((eb) => eb(eb.refTuple('at', 'id'), '<', eb.tuple(after.at, after.id)));
  }
  return rows.orderBy('at', 'desc').orderBy('id', 'desc').limit(query.limit).execute();
}

/** The people an event page names, of this tenant only. */
export async function findPeople(db: Db, tenantId: string, userIds: string[]) {
  if (userIds.length === 0) return [];
  return db
    .selectFrom('users')
    .select(['id', 'name', 'erased_at'])
    .where('tenant_id', '=', tenantId)
    .where('id', 'in', userIds)
    .execute();
}
