import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { recordOperatorEvent } from '../../operators/commands/record-operator-event.ts';
import { deleteObjectsWithPrefix } from '../../platform/storage/delete-prefix.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { addDays, riyadhDate } from '../core/tenant-lifecycle.ts';
import {
  clearWatheeqAdmin,
  deleteRateLimitRowsOf,
  deleteTenantAuditEvents,
  deleteTenantRowsOf,
  findEmailDomainNamesOf,
  findTenantDeletionFacts,
  findTenantRowForUpdate,
  markTenantDeleted,
  markTenantDeletionAttempt,
  type TenantRowsTable,
} from '../queries.ts';

/**
 * Every table that holds rows of a tenant and is emptied of them by the deletion run, children
 * before parents: no foreign key here cascades, so a table goes before any table it points at.
 * `audit_events` goes through `delete_tenant_audit_events` (migration 0041) and never a direct
 * delete. `test/tenant-deletion-schema.test.ts` reads the database's own `tenant_id` columns and
 * foreign keys to `tenants` and fails when a table is in neither this list nor the kept list of `test/support/tenant-kept-tables.ts`
 * (the tombstone, the customer's contacts and their outbox, the suspensions, and the operator record).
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
  'calendar_days',
  'working_calendars',
  'sla_policies',
  'request_counters',
  'email_domains',
  'tenant_exports',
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
 * Deletes every row and stored file of a tenant whose day 29 has come (FR-O6.5, FR-8.12c), and
 * keeps the tombstone and the kept tables above.
 *
 * Steps, in order:
 * 1. A short transaction locks the tenant row `FOR NO KEY UPDATE` and reads its facts. No such
 *    tenant is 404; one already deleted returns its stored dates and does nothing else (a second
 *    run changes nothing); one whose day 29 has not come on the database's Riyadh date is 409
 *    `invalid_transition`, before anything is touched. Otherwise it adds one to
 *    `deletion_attempts`, the mark that the run has begun, and commits. `cancelTenantEnd` and
 *    `setTenantEndDate` take the same lock and refuse on the mark or on the same due rule, so a
 *    cancel that read the app clock just before midnight can no longer commit after this check:
 *    it either ran first (the tenant has no end date, and this refuses) or waits and is refused.
 *    The same rule is in `delete_tenant_audit_events`, which refuses a not-due tenant too.
 *    The sweep (T20) builds its retry on the mark: this adds the attempt, the sweep records the
 *    failure and the next try.
 * 2. Delete the stored objects under `attachments/<tenantId>/` and `exports/<tenantId>/`, each
 *    store call under a 5 second limit. This is outside any transaction: a store call cannot be
 *    rolled back, so a failure here (thrown to the caller) leaves every row in place to retry
 *    from, never files with no record of whose they were. The retry finds the files that are
 *    left and removes them.
 * 3. One transaction: lock the tenant row again and read the deletion (a run that waited behind
 *    another finds it done; day 29 cannot be undone, since set and cancel refuse once it has come
 *    or the mark is set, so the due check is not repeated), clear the
 *    tombstone's Tenant-Admin pointer, delete the rate-limit rows of its people's addresses and
 *    domains, delete `TENANT_DATA_TABLES` in order (audit events through the database function),
 *    then set `deleted_at` and `backups_expire_on` and write `tenant.deleted` to the operator
 *    record with no operator. Any failure rolls all of it back.
 * The caller (the sweep, T20) queues the certificate from the result.
 *
 * Lock order exception: this deletes requests before users, since the foreign keys require it,
 * against the rule that user rows come before requests (codebase.md section 7). It cannot circle
 * only while all of these hold:
 * - no tenant session can run, because the session hook refuses every session and sign-in from
 *   day 29;
 * - no operator command touches the tenant's rows: T21 (operator commands on a deleting or
 *   deleted tenant are 409) must be in before the sweep (T20) runs this command, and T20 must not
 *   run it before then;
 * - no other sweep step touches the tenant's rows, because the sweep runs its steps one after
 *   another under one advisory lock and skips quiet tenants.
 * A caller outside the sweep, or a path that lets a tenant's person write after day 29, breaks it.
 * `test/lock-order.test.ts` cannot list it: it sees explicit row locks, and this takes none on
 * requests or users beyond the deletes themselves.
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

    const at = now();
    const deletedOn = riyadhDate(at);
    const backupsExpireOn = addDays(deletedOn, backupRetentionDays);

    await clearWatheeqAdmin(tx, tenantId);
    await deleteRateLimitRowsOf(tx, tenantId, await findEmailDomainNamesOf(tx, tenantId));
    for (const table of TENANT_DATA_TABLES) {
      if (table === 'audit_events') await deleteTenantAuditEvents(tx, tenantId);
      else await deleteTenantRowsOf(tx, table, tenantId);
    }
    await markTenantDeleted(tx, tenantId, at, backupsExpireOn);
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
    return { deleted: true, deletedOn, backupsExpireOn };
  });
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
