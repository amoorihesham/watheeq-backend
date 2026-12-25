import type { Deps } from '../../deps.ts';
import { deleteObject } from '../../platform/storage/upload.ts';
import { deleteExportDiscard, findOldestExportDiscards } from '../queries.ts';

/** How many discarded exports one sweep pass removes at most. */
export const EXPORT_DISCARDS_PER_PASS = 20;

/** The discards the sweep removes in this pass. */
export function findExportDiscardsDue({ db }: Pick<Deps, 'db'>) {
  return findOldestExportDiscards(db, EXPORT_DISCARDS_PER_PASS);
}

/**
 * Removes one discarded export: the object under its exact stored key, then its discard row, so a
 * failure leaves the row to try again. It calls the store, so never inside a transaction.
 */
export async function removeDiscardedExport(
  { db, storage }: Pick<Deps, 'db' | 'storage'>,
  { tenantId, id, storageKey }: { tenantId: string; id: string; storageKey: string },
): Promise<void> {
  await deleteObject(storage, storageKey);
  await deleteExportDiscard(db, tenantId, id);
}
