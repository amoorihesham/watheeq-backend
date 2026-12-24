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
  insertFailedTenantDeletionRun,
  markTenantDeletionAttempt,
  markTenantDeletionFailed,
  markTenantDeletionStopped,
} from '../queries.ts';

/** The runs a tenant's deletion gets before it stops: the first and 5 daily retries. */
export const DELETION_MAX_ATTEMPTS = 6;

/**
 * Records a deletion run that failed and alerts the Owners, in one transaction under the tenant
 * row lock: `deletion_failed_at`, `deletion_next_at` (the first 00:00 Riyadh after the run
 * started, so one run a day; already past when the failure is recorded a day late, and the retry is
 * then due at once), the open run record closed as failed at `deletion_failed_at`, and, only on the tenant's
 * first failure (no earlier `deletion_failed_at`), `tenant.deletion_failed` with the attempt count
 * in the operator record (no operator) and one `tenant_deletion_failed` operator email to every
 * active Owner. The record cannot be deleted, so the retries are not written to it: the
 * attempt count is in `tenants.deletion_attempts` and the last failure time in
 * `deletion_failed_at`.
 *
 * A failure of run `DELETION_MAX_ATTEMPTS` or later also stops the deletion, once: it sets
 * `deletion_stopped_at` (no more retries), writes `tenant.deletion_stopped`, and queues the urgent
 * `tenant_deletion_stopped` email to every active Owner. A first failure that is also a stop does
 * both. Once an engineer clears `deletion_stopped_at`, the next failure stops it again.
 *
 * Invited and deactivated Owners get none of the emails.
 * A run that began has an open record, and `deleteTenantData` already counted it. With no open
 * record the run failed before it began: it is counted and recorded here, so it reaches the stop
 * like any other. Nothing is written then for a tenant already stopped or no longer due by the
 * database's rule, such as one whose end was cancelled after the sweep listed it, nor for one
 * whose retry time is still ahead: this run's failure was already recorded, by an instance that
 * closed its record while it was still working. A tenant deleted meanwhile has nothing to record.
 */
export async function recordDeletionFailure(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  tenantId: string,
): Promise<void> {
  await db.transaction().execute(async (tx) => {
    if (!(await findTenantRowForUpdate(tx, tenantId))) return;
    const facts = await findTenantDeletionFailureFacts(tx, tenantId);
    if (!facts || facts.deleted_at !== null) return;

    const at = now();
    let attempts = facts.deletion_attempts;
    let startedAt = await closeTenantDeletionRun(tx, tenantId, 'failed', at);
    if (startedAt === null) {
      const alreadyRecorded = facts.deletion_next_at !== null && facts.deletion_next_at > at;
      if (facts.deletion_stopped_at !== null || !facts.due || alreadyRecorded) return;
      await markTenantDeletionAttempt(tx, tenantId);
      await insertFailedTenantDeletionRun(tx, tenantId, at);
      attempts += 1;
      startedAt = at;
    }
    await markTenantDeletionFailed(tx, tenantId, at, nextRiyadhMidnight(startedAt));

    const alertOwners = async (
      action: 'tenant.deletion_failed' | 'tenant.deletion_stopped',
      template: 'tenant_deletion_failed' | 'tenant_deletion_stopped',
    ) => {
      await recordOperatorEvent(
        { db: tx, now },
        {
          operatorId: null,
          action,
          tenantId,
          targetType: 'tenant',
          targetId: tenantId,
          data: { attempts },
        },
      );
      for (const operatorId of await findActiveOwnerIds(tx)) {
        await queueOperatorEmail(
          { db: tx, now },
          { operatorId, template, linkPath: `/tenants/${tenantId}` },
        );
      }
    };

    if (facts.deletion_failed_at === null) {
      await alertOwners('tenant.deletion_failed', 'tenant_deletion_failed');
    }

    // The stop: whatever must happen with it goes in this block, in this transaction. A tenant
    // already stopped is not stopped again, so the urgent email goes out once for each stop.
    if (attempts >= DELETION_MAX_ATTEMPTS && facts.deletion_stopped_at === null) {
      await markTenantDeletionStopped(tx, tenantId, at);
      await alertOwners('tenant.deletion_stopped', 'tenant_deletion_stopped');
    }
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
