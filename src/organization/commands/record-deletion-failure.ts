import type { Deps } from '../../deps.ts';
import { queueOperatorEmail } from '../../notifications/commands/queue-operator-email.ts';
import { findActiveOwnerIds } from '../../operators/active-owners.ts';
import { recordOperatorEvent } from '../../operators/commands/record-operator-event.ts';
import { nextRiyadhMidnight } from '../core/tenant-lifecycle.ts';
import {
  closeTenantDeletionRun,
  delayTenantDeletionRetry,
  findTenantDeletionFailureFacts,
  findTenantRowForUpdate,
  findTenantsWithOpenDeletionRun,
  markTenantDeletionFailed,
  markTenantDeletionStopped,
} from '../queries.ts';

/** The runs a tenant's deletion gets before it stops: the first and 5 daily retries. */
export const DELETION_MAX_ATTEMPTS = 6;

/**
 * Records a deletion run that failed and alerts the Owners, in one transaction under the tenant
 * row lock: `deletion_failed_at` and `deletion_next_at` (the next 00:00 Riyadh, so one retry a
 * day), the open run record closed as failed at that same instant, and, only on the tenant's
 * first failure (no earlier `deletion_failed_at`), `tenant.deletion_failed` with the attempt count
 * in the operator record (no operator) and one `tenant_deletion_failed` operator email to every
 * active Owner. The record cannot be deleted, so the retries are not written to it: the
 * attempt count is in `tenants.deletion_attempts` and the last failure time in
 * `deletion_failed_at`.
 *
 * A failure of run `DELETION_MAX_ATTEMPTS` or later also sets `deletion_stopped_at`: no more
 * retries. Every retry before it updates the tenant row only and sends nothing. Invited and deactivated Owners get none.
 * It never adds an attempt: `deleteTenantData` did, when the run began. A run begun before the
 * records existed has none to close. A tenant deleted meanwhile
 * has nothing to record.
 * Returns how many Owners it alerted.
 */
export async function recordDeletionFailure(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  tenantId: string,
): Promise<number> {
  return db.transaction().execute(async (tx) => {
    if (!(await findTenantRowForUpdate(tx, tenantId))) return 0;
    const facts = await findTenantDeletionFailureFacts(tx, tenantId);
    if (!facts || facts.deleted_at !== null) return 0;

    const at = now();
    await markTenantDeletionFailed(tx, tenantId, at, nextRiyadhMidnight(at));
    await closeTenantDeletionRun(tx, tenantId, 'failed', at);

    // The stop: whatever must happen with it goes in this block, in this transaction.
    if (facts.deletion_attempts >= DELETION_MAX_ATTEMPTS) {
      await markTenantDeletionStopped(tx, tenantId, at);
    }

    if (facts.deletion_failed_at !== null) return 0;

    await recordOperatorEvent(
      { db: tx, now },
      {
        operatorId: null,
        action: 'tenant.deletion_failed',
        tenantId,
        targetType: 'tenant',
        targetId: tenantId,
        data: { attempts: facts.deletion_attempts },
      },
    );

    const owners = await findActiveOwnerIds(tx);
    for (const operatorId of owners) {
      await queueOperatorEmail(
        { db: tx, now },
        { operatorId, template: 'tenant_deletion_failed', linkPath: `/tenants/${tenantId}` },
      );
    }
    return owners.length;
  });
}

/**
 * The tenants whose deletion run never closed its record. The sweep asks under its lock, where no
 * run can still be working, so each is a run that died or whose failure could not be recorded.
 */
export function findUnfinishedDeletionRuns({ db }: Pick<Deps, 'db'>) {
  return findTenantsWithOpenDeletionRun(db);
}

/**
 * The fallback when `recordDeletionFailure` itself fails: the tenant waits until the next 00:00
 * Riyadh on the database's clock, so it is not the oldest due tenant again on the next pass and cannot hold the
 * others. One statement, nothing else touched: the run record stays open for a later pass to close.
 */
export async function delayDeletionRetry({ db }: Pick<Deps, 'db'>, tenantId: string) {
  await delayTenantDeletionRetry(db, tenantId);
}
