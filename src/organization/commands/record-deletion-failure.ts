import type { Deps } from '../../deps.ts';
import { queueOperatorEmail } from '../../notifications/commands/queue-operator-email.ts';
import { findActiveOwnerIds } from '../../operators/active-owners.ts';
import { recordOperatorEvent } from '../../operators/commands/record-operator-event.ts';
import {
  delayTenantDeletionRetry,
  findTenantDeletionFailureFacts,
  findTenantRowForUpdate,
  markTenantDeletionFailed,
} from '../queries.ts';

/** A failed run is tried again this long after it failed. */
export const DELETION_RETRY_MS = 3_600_000;

/**
 * Records a deletion run that failed and alerts the Owners, in one transaction under the tenant
 * row lock: `deletion_failed_at` and `deletion_next_at` (one hour on) and, only on the tenant's
 * first failure (no earlier `deletion_failed_at`), `tenant.deletion_failed` with the attempt count
 * in the operator record (no operator) and one `tenant_deletion_failed` operator email to every
 * active Owner. The record cannot be deleted, so the hourly retries are not written to it: the
 * attempt count is in `tenants.deletion_attempts` and the last failure time in
 * `deletion_failed_at`.
 *
 * Every retry updates the tenant row and sends nothing. Invited and deactivated Owners get none.
 * It never adds an attempt: `deleteTenantData` did, when the run began. A tenant deleted meanwhile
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
    await markTenantDeletionFailed(tx, tenantId, at, new Date(at.getTime() + DELETION_RETRY_MS));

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
 * The fallback when `recordDeletionFailure` itself fails: the tenant waits an hour on the
 * database's clock, so it is not the oldest due tenant again on the next pass and cannot hold the
 * others. One statement, nothing else touched.
 */
export async function delayDeletionRetry({ db }: Pick<Deps, 'db'>, tenantId: string) {
  await delayTenantDeletionRetry(db, tenantId);
}
