import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { OperatorActor } from '../../core/operator-actor.ts';
import { requireOperatorPermission } from '../../core/operator-permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { cancelExportNotices } from '../../notifications/commands/cancel-export-notices.ts';
import { lockOperatorCaller } from '../../operators/commands/lock-operator-caller.ts';
import { recordOperatorEvent } from '../../operators/commands/record-operator-event.ts';
import { tenantEndCancelled } from '../core/tenant-events.ts';
import {
  deleteTenantExport,
  findTenantRow,
  findTenantRowForUpdate,
  setTenantEndsOn,
} from '../queries.ts';
import { findTenantAccess, requireDeletionNotStarted } from '../tenant-access.ts';

/**
 * Cancels a tenant's end (FR-O6.1): it works until day 29 starts, nothing is lost, and the tenant
 * returns to what its other facts say (ready, setting up, or suspended). From day 29 (deleting or
 * deleted) it is 409 `invalid_transition`. A tenant with no end date changes and writes nothing.
 * Writes `tenant.end_cancelled` to the tenant's record as Watheeq and to the operator record.
 * Contact emails still queued for the old date are dropped by the sender (`end_changed`).
 * The old date's export row and export notices are deleted, so the same date set again builds a
 * new export and notifies the contacts again. The stored object is not touched here: no store call
 * belongs in this transaction (a rollback could not restore it), the rebuild writes the same key,
 * and deletion removes the whole `exports/<tenantId>/` prefix.
 * Refuses in the order 403, 404, 409. Locks the caller's operator row, then the tenant row
 * `FOR NO KEY UPDATE`, and judges the state on the locked row at one instant. It also refuses
 * with 409 when the deletion run has begun or the database's own date says day 29 has come
 * (`requireDeletionNotStarted`), since the app clock can lag it at midnight.
 */
export async function cancelTenantEnd(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: OperatorActor,
  tenantId: string,
): Promise<void> {
  requireOperatorPermission(actor, 'manage_tenant_end');
  const at = now();

  await db.transaction().execute(async (tx) => {
    await lockOperatorCaller(tx, actor, 'manage_tenant_end');
    if (!(await findTenantRowForUpdate(tx, tenantId))) throw new Refusal('not_found', 'not_found');
    if ((await findTenantAccess(tx, tenantId, at)) === 'closed') {
      throw new Refusal('conflict', 'invalid_transition');
    }
    await requireDeletionNotStarted(tx, tenantId);
    const row = await findTenantRow(tx, tenantId);
    if (!row || row.ends_on === null) return;

    if ((await setTenantEndsOn(tx, tenantId, null)) !== 'set') {
      throw new Refusal('conflict', 'invalid_transition');
    }
    await deleteTenantExport(tx, tenantId, row.ends_on);
    await cancelExportNotices(tx, { tenantId, endsOn: row.ends_on });
    const event = tenantEndCancelled({ id: tenantId });
    const clock = { db: tx, now: () => at };
    await recordAuditEvent(clock, { tenantId, actorId: null, actorKind: 'watheeq', ...event });
    await recordOperatorEvent(clock, { operatorId: actor.operatorId, tenantId, ...event });
  });
}
