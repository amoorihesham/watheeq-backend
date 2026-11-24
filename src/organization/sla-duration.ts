import { workingDaysToMinutes } from '../core/clock-engine/deadline.ts';
import type { Db } from '../platform/db/db.ts';
import type { Priority, ServiceType } from '../platform/db/schema.ts';
import { findSlaWorkingDays } from './queries.ts';
import { getWorkingCalendar } from './working-calendar.ts';

/**
 * The tenant's current SLA duration for a confirmed service type and priority, in working
 * minutes (FR-1.4, FR-4.6). A request copies it at accept (FR-1.5), so a later change to the
 * policy or to the working hours never moves its deadline.
 * A day counts at the normal day length of the tenant's hours (FR-1.7, decided in phase 2 T5).
 * Every tenant is provisioned with the full table, so a missing row is a defect, not a refusal.
 */
export async function slaMinutesFor(
  db: Db,
  tenantId: string,
  serviceType: ServiceType,
  priority: Priority,
): Promise<number> {
  const [days, calendar] = await Promise.all([
    findSlaWorkingDays(db, tenantId, serviceType, priority),
    getWorkingCalendar(db, tenantId),
  ]);
  if (days === null) throw new Error(`No SLA policy for ${serviceType} ${priority}`);
  return workingDaysToMinutes(days, calendar);
}
