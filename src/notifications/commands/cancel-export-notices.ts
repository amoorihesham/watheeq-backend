import type { Transaction } from 'kysely';
import type { DB } from '../../platform/db/schema.ts';
import { deleteExportNoticesOf } from '../queries.ts';

/**
 * Deletes the export notices of one end date, sent or not. The outbox key is the tenant, template,
 * end date, and address, so after a cancel the same date set again would be refused a second
 * notice for its new export. Writes in the caller's open transaction; the type refuses the pool.
 */
export async function cancelExportNotices(
  db: Transaction<DB>,
  input: { tenantId: string; endsOn: string },
): Promise<void> {
  await deleteExportNoticesOf(db, input.tenantId, input.endsOn);
}
