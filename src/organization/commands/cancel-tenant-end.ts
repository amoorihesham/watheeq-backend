import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { OperatorActor } from '../../core/operator-actor.ts';
import { requireOperatorPermission } from '../../core/operator-permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { cancelExportNotices } from '../../notifications/commands/cancel-export-notices.ts';
import { lockOperatorCaller } from '../../operators/commands/lock-operator-caller.ts';
import { recordOperatorEvent } from '../../operators/commands/record-operator-event.ts';
import { serializeError } from '../../platform/http/logging.ts';
import { tenantEndCancelled } from '../core/tenant-events.ts';
import {
  deleteTenantExport,
  findTenantRow,
  findTenantRowForUpdate,
  insertExportDiscard,
  setTenantEndsOn,
} from '../queries.ts';
import { requireTenantNotClosed } from '../tenant-access.ts';
import { removeDiscardedExport } from './remove-discarded-export.ts';

/**
 * Cancels a tenant's end (FR-O6.1): it works until the deletion day (`tenant-lifecycle.ts`) starts,
 * nothing is lost, and the tenant returns to what its other facts say (ready, setting up, or
 * suspended). From that day (deleting or deleted) it is 409 `invalid_transition`. A tenant with no
 * end date changes and writes nothing. Writes `tenant.end_cancelled` to the tenant's record as
 * Watheeq and to the operator record. Contact emails still queued for the old date are dropped by
 * the sender (`end_changed`). The old date's export row and export notices are deleted, so the same
 * date set again builds a new export and notifies the contacts again.
 * The key the export row held, in any state, is recorded as a discard in the same transaction.
 * After the commit, since a rollback could not restore a file, the object and then the discard are
 * removed (`removeDiscardedExport`). A failure there is logged and leaves the discard; the cancel
 * still succeeds.
 * Refuses in the order 403, 404, 409. Locks the caller's operator row, then the tenant row
 * `FOR NO KEY UPDATE`, and judges the state on the locked row at one instant. It also refuses
 * with 409 when the deletion run has begun or the database's own date says the deletion day has
 * come (`requireDeletionNotStarted`), since the app clock can lag it at midnight.
 */
export async function cancelTenantEnd(
  { db, now, storage }: Pick<Deps, 'db' | 'now' | 'storage'>,
  actor: OperatorActor,
  tenantId: string,
  log: { error(fields: object, message: string): void },
): Promise<void> {
  requireOperatorPermission(actor, 'manage_tenant_end');
  const at = now();

  const discarded = await db.transaction().execute(async (tx) => {
    await lockOperatorCaller(tx, actor, 'manage_tenant_end');
    if (!(await findTenantRowForUpdate(tx, tenantId))) throw new Refusal('not_found', 'not_found');
    await requireTenantNotClosed(tx, tenantId, at);
    const row = await findTenantRow(tx, tenantId);
    if (!row || row.ends_on === null) return null;

    if ((await setTenantEndsOn(tx, tenantId, null)) !== 'set') {
      throw new Refusal('conflict', 'invalid_transition');
    }
    const storageKey = await deleteTenantExport(tx, tenantId, row.ends_on);
    const discard =
      storageKey === null
        ? null
        : { id: await insertExportDiscard(tx, tenantId, storageKey, at), storageKey };
    await cancelExportNotices(tx, { tenantId, endsOn: row.ends_on });
    const event = tenantEndCancelled({ id: tenantId });
    const clock = { db: tx, now: () => at };
    await recordAuditEvent(clock, { tenantId, actorId: null, actorKind: 'watheeq', ...event });
    await recordOperatorEvent(clock, { operatorId: actor.operatorId, tenantId, ...event });
    return discard;
  });
  if (discarded === null) return;

  try {
    await removeDiscardedExport({ db, storage }, { tenantId, ...discarded });
  } catch (error) {
    log.error({ tenantId, err: serializeError(error) }, 'removing a cancelled export failed');
  }
}
