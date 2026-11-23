import type { Db } from '../platform/db/db.ts';
import type { JsonObject } from '../platform/db/schema.ts';

export type NewAuditEvent = {
  tenantId: string;
  actorId: string | null;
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
      action: event.action,
      target_type: event.targetType,
      target_id: event.targetId,
      data: event.data,
      at: event.at,
    })
    .execute();
}
