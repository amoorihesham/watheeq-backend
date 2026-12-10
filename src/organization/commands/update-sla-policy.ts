import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import type { SlaPolicy } from '../core/default-sla-policies.ts';
import { canManageSla } from '../core/policies.ts';
import { slaPolicyUpdated } from '../core/settings-events.ts';
import { findSlaPolicyForUpdate, updateSlaPolicyRow } from '../queries.ts';

/**
 * Changes the deadline and the notice time of one service type and priority (FR-1.4). A request
 * copies them when it is accepted (SLA) or submitted (notice), so only later requests see the
 * change (FR-1.5); nothing running moves and nothing is notified.
 * Refuses 403 first (codebase.md section 5); the contract schema already judged the numbers.
 * The policy row is locked `FOR UPDATE` before its "before" values are read, so two updates of
 * one row at once write two events that chain: the second one's before equals the first one's after.
 */
export async function updateSlaPolicy(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  input: Pick<SlaPolicy, 'serviceType' | 'priority' | 'slaWorkingDays' | 'noticeWorkingHours'>,
): Promise<void> {
  if (!canManageSla(actor.permissions)) throw new Refusal('forbidden', 'forbidden');

  await db.transaction().execute(async (tx) => {
    const row = await findSlaPolicyForUpdate(tx, actor.tenantId, input.serviceType, input.priority);
    // Every tenant is provisioned with all ten rows, so a missing one is a defect, not a refusal.
    if (!row) throw new Error(`Tenant ${actor.tenantId} has no SLA policy ${input.serviceType}`);
    const key = { serviceType: input.serviceType, priority: input.priority };
    const before = {
      ...key,
      slaWorkingDays: row.sla_working_days,
      noticeWorkingHours: row.notice_working_hours,
    };
    await updateSlaPolicyRow(tx, actor.tenantId, input.serviceType, input.priority, input, now());
    await recordAuditEvent(
      { db: tx, now },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        ...slaPolicyUpdated(actor.tenantId, before, { ...key, ...input }),
      },
    );
  });
}
