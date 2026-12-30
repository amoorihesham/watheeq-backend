import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { queueContactEmail } from '../../notifications/commands/queue-contact-email.ts';
import { recordOperatorEvent } from '../../operators/commands/record-operator-event.ts';
import { deleteObjectsWithPrefix } from '../../platform/storage/delete-prefix.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { addDays, riyadhDate } from '../core/tenant-lifecycle.ts';
import {
  clearWatheeqAdmin,
  closeTenantDeletionRun,
  deleteRateLimitRowsOf,
  deleteTenantAuditEvents,
  deleteTenantRowsOf,
  findCustomerContactsOf,
  findEmailDomainNamesOf,
  findNextTenantDeletionDue,
  findTenantDeletionFacts,
  findTenantRowForUpdate,
  insertTenantDeletionRun,
  markTenantDeleted,
  markTenantDeletionAttempt,
  setBackupsExpireOn,
  type TenantRowsTable,
} from '../queries.ts';

/**
 * Every table that holds rows of a tenant and is emptied of them by the deletion run, children
 * before parents: no foreign key here cascades, so a table goes before any table it points at.
 * `audit_events` goes through `delete_tenant_audit_events` (migration 0041, replaced in 0043) and never a direct
 * delete. `test/tenant-deletion-schema.test.ts` reads the database's own `tenant_id` columns and
 * foreign keys to `tenants` and fails when a table is in neither this list nor the kept list of `test/support/tenant-kept-tables.ts`
 * (the tombstone, the customer's contacts and their outbox, the suspensions, the operator record,
 * and the deletion run records).
 */
export const TENANT_DATA_TABLES = [
  'clock_pauses',
  'escalations',
  'notifications',
  'outbox_emails',
  'attachments',
  'messages',
  'requests',
  'section_members',
  'sections',
  'erasure_decisions',
  'requester_lookups',
  'invitations',
  'email_verifications',
  'password_resets',
  'sessions',
  'role_grants',
  'audit_events',
  'users',
  'calendar_day_changes',
  'calendar_days',
  'working_calendars',
  'sla_policies',
  'request_counters',
  'email_domains',
  'tenant_exports',
  'tenant_export_discards',
] as const satisfies readonly TenantRowsTable[];

/** The two folders of the store a tenant's files live in: uploads and the export archive. */
export const tenantStoragePrefixes = (tenantId: string) =>
  [`attachments/${tenantId}/`, `exports/${tenantId}/`] as const;

export type TenantDeletion = {
  /** False when the tenant was already deleted: the run found nothing to do and changed nothing. */
  deleted: boolean;
  /** `YYYY-MM-DD` in Riyadh: the day the deletion was marked. */
  deletedOn: string;
  /** `YYYY-MM-DD`: `deletedOn` plus the backup retention, for the certificate (FR-O6.6). */
  backupsExpireOn: string;
};

/**
 * Deletes every row and stored file of a tenant whose deletion day (`tenant-lifecycle.ts`) has come
 * (FR-O6.5, FR-8.12c), and keeps the tombstone and the kept tables above.
 *
 * Steps, in order:
 * 1. A short transaction locks the tenant row `FOR NO KEY UPDATE` and reads its facts. No such
 *    tenant is 404; one already deleted returns its stored dates and does nothing else (a second
 *    run changes nothing); one whose deletion day has not come on the database's Riyadh date is 409
 *    `invalid_transition`, before anything is touched. Otherwise it adds one to
 *    `deletion_attempts`, the mark that the run has begun, opens the run's record in
 *    `tenant_deletion_runs`, and commits. A tenant with a record still open is refused by the
 *    database, so two runs of one tenant never overlap. `cancelTenantEnd` and
 *    `setTenantEndDate` take the same lock and refuse on the mark or on the same due rule, so a
 *    cancel that read the app clock just before midnight can no longer commit after this check:
 *    it either ran first (the tenant has no end date, and this refuses) or waits and is refused.
 *    The same rule is in `delete_tenant_audit_events`, which refuses a not-due tenant too.
 *    The sweep builds its retry on the mark: this adds the attempt, `recordDeletionFailure`
 *    records the failure, closes the record, and sets the next try. A run whose process died
 *    leaves its record open for the sweep's next pass to close that way.
 * 2. Delete the stored objects under `attachments/<tenantId>/` and `exports/<tenantId>/`, each
 *    store call under a 5 second limit. This is outside any transaction: a store call cannot be
 *    rolled back, so a failure here (thrown to the caller) leaves every row in place to retry
 *    from, never files with no record of whose they were. The retry finds the files that are
 *    left and removes them.
 * 3. One transaction: lock the tenant row again and read the deletion (a run that waited behind
 *    another finds it done; the deletion day cannot be undone, since set and cancel refuse once it
 *    has come or the mark is set, so the due check is not repeated), clear the
 *    tombstone's Tenant-Admin pointer, delete the rate-limit rows of its people's addresses and
 *    domains, delete `TENANT_DATA_TABLES` in order (audit events through the database function),
 *    then set `deleted_at` (the database's `now()`, as the due check; `deletedOn` is its Riyadh date and
 *    `backups_expire_on` that date plus the retention) and write `tenant.deleted` to the operator
 *    record with no operator, and closes the run's record as succeeded on the app's clock, the
 *    one that dated its start. Any failure rolls all of it back.
 *    The same transaction queues the deletion certificate (`tenant_deletion_certificate`) for each
 *    of the tenant's contacts, which are kept, so a deleted tenant has its certificate queued and
 *    a failed run has none (a rolled-back run writes no row). The sender reads the dates from the
 *    tombstone when it sends, after this commits.
 *
 * Lock order exception: this deletes requests before users, since the foreign keys require it,
 * against the rule that user rows come before requests (codebase.md section 7). It cannot circle
 * only while all of these hold:
 * - no tenant session can run, because the session hook refuses every session and sign-in from
 *   the deletion day;
 * - no operator command touches the tenant's rows: operator commands on a deleting or deleted
 *   tenant are 409 (`requireTenantNotClosed`, under the tenant row lock, T21, in place);
 * - no other sweep step runs beside this one, because the sweep runs its steps one after another
 *   under one advisory lock; they skip quiet tenants, except the removal of discarded exports,
 *   which touches only `tenant_export_discards`.
 * A caller outside the sweep, or a path that lets a tenant's person write from the deletion day,
 * breaks it. `test/lock-order.test.ts` cannot list it: it sees explicit row locks, and this takes
 * none on requests or users beyond the deletes themselves.
 */
export async function deleteTenantData(
  { db, now, storage }: Pick<Deps, 'db' | 'now' | 'storage'>,
  tenantId: string,
  { backupRetentionDays }: { backupRetentionDays: number },
): Promise<TenantDeletion> {
  const finished = await db.transaction().execute(async (tx) => {
    if (!(await findTenantRowForUpdate(tx, tenantId))) throw new Refusal('not_found', 'not_found');
    const facts = await findTenantDeletionFacts(tx, tenantId);
    if (!facts) throw new Refusal('not_found', 'not_found');
    if (facts.deleted_at !== null) return alreadyDeleted(facts);
    if (!facts.due) throw new Refusal('conflict', 'invalid_transition');
    await markTenantDeletionAttempt(tx, tenantId);
    await insertTenantDeletionRun(tx, tenantId, now());
    return null;
  });
  if (finished) return finished;

  for (const prefix of tenantStoragePrefixes(tenantId)) {
    await deleteObjectsWithPrefix(storage, prefix);
  }

  return db.transaction().execute(async (tx) => {
    await findTenantRowForUpdate(tx, tenantId);
    const locked = await findTenantDeletionFacts(tx, tenantId);
    if (!locked) throw new Refusal('not_found', 'not_found');
    if (locked.deleted_at !== null) return alreadyDeleted(locked);

    await clearWatheeqAdmin(tx, tenantId);
    await deleteRateLimitRowsOf(tx, tenantId, await findEmailDomainNamesOf(tx, tenantId));
    for (const table of TENANT_DATA_TABLES) {
      if (table === 'audit_events') await deleteTenantAuditEvents(tx, tenantId);
      else await deleteTenantRowsOf(tx, table, tenantId);
    }
    // The database's now(), as in the due check: an app clock off by weeks must not date the
    // certificate. The two dates follow from it.
    const at = await markTenantDeleted(tx, tenantId);
    const deletedOn = riyadhDate(at);
    const backupsExpireOn = addDays(deletedOn, backupRetentionDays);
    await setBackupsExpireOn(tx, tenantId, backupsExpireOn);
    // The record is on the app's clock at both ends, unlike the tombstone.
    await closeTenantDeletionRun(tx, tenantId, 'succeeded', now());
    await recordOperatorEvent(
      { db: tx, now: fixedNow(at) },
      {
        operatorId: null,
        action: 'tenant.deleted',
        tenantId,
        targetType: 'tenant',
        targetId: tenantId,
        data: { deletedOn, backupsExpireOn },
      },
    );
    // Due means an end date is set, so this holds; it narrows the type for the key of the row.
    if (locked.ends_on === null) throw new Error('A tenant due for deletion has no end date');
    const contacts = await findCustomerContactsOf(tx, [tenantId]);
    for (const contact of contacts) {
      await queueContactEmail(
        { db: tx, now },
        {
          tenantId,
          recipientEmail: contact.email,
          locale: contact.locale,
          template: 'tenant_deletion_certificate',
          endsOn: locked.ends_on,
        },
      );
    }
    return { deleted: true, deletedOn, backupsExpireOn };
  });
}

/**
 * The tenant whose deletion is due now, if any: one per call, so one deletion per sweep pass. Due
 * is the database's own rule and clock, never `now` (ADR 0016); `now` only gates the retry time.
 */
export function findTenantDeletionDue({ db, now }: Pick<Deps, 'db' | 'now'>) {
  return findNextTenantDeletionDue(db, now());
}

function alreadyDeleted(row: { deleted_at: Date | null; backups_expire_on: string | null }) {
  if (row.deleted_at === null || row.backups_expire_on === null) {
    throw new Error('A deleted tenant has no deletion date or backup expiry');
  }
  return {
    deleted: false,
    deletedOn: riyadhDate(row.deleted_at),
    backupsExpireOn: row.backups_expire_on,
  };
}
