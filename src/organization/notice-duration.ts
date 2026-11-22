import type { Db } from '../platform/db/db.ts';
import type { Priority, ServiceType } from '../platform/db/schema.ts';
import { findNoticeWorkingHours } from './queries.ts';

/**
 * The tenant's current notice duration for a service type and priority, in working minutes
 * (FR-1.4). A request copies it at submit (FR-1.5), so a later policy change never moves its deadline.
 * Every tenant is provisioned with the full table, so a missing row is a defect, not a refusal.
 */
export async function noticeMinutesFor(
  db: Db,
  tenantId: string,
  serviceType: ServiceType,
  priority: Priority,
): Promise<number> {
  const hours = await findNoticeWorkingHours(db, tenantId, serviceType, priority);
  if (hours === null) throw new Error(`No SLA policy for ${serviceType} ${priority}`);
  return hours * 60;
}
