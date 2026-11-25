import type { Deps } from '../../deps.ts';
import { deleteObject } from '../../platform/storage/upload.ts';
import {
  deleteUnlinkedUpload,
  lockStaleUpload,
  type StaleUpload,
  selectStaleUploads,
} from '../queries.ts';

/** An upload nobody linked within this long is abandoned (the submit form is long closed). */
export const UPLOAD_GRACE_MS = 24 * 60 * 60_000;
/** The most uploads one pass removes; a longer backlog drains over the next passes. */
const BATCH_SIZE = 100;

/** The abandoned uploads, oldest first. A list only: each is checked again under a lock before it goes. */
export function findStaleUploads({ db, now }: Pick<Deps, 'db' | 'now'>): Promise<StaleUpload[]> {
  return selectStaleUploads(db, new Date(now().getTime() - UPLOAD_GRACE_MS), BATCH_SIZE);
}

/**
 * Removes one abandoned upload and its stored file; returns false if it left it alone.
 * The list was read earlier, so the row is locked and checked again here: a submit may have linked
 * it since, and deleting the file of a linked upload could not be undone. SKIP LOCKED passes over
 * a row a submit holds right now, and another sweep's row, instead of waiting for them.
 * The file goes first: if storage fails, the transaction rolls back and the row stays for the next
 * pass. The other order could lose the row and leave a file nobody tracks.
 */
export function removeStaleUpload(
  { db, now, storage }: Pick<Deps, 'db' | 'now' | 'storage'>,
  upload: StaleUpload,
): Promise<boolean> {
  const cutoff = new Date(now().getTime() - UPLOAD_GRACE_MS);
  return db.transaction().execute(async (tx) => {
    const storageKey = await lockStaleUpload(tx, upload, cutoff);
    if (storageKey === undefined) return false;
    await deleteObject(storage, storageKey);
    await deleteUnlinkedUpload(tx, upload);
    return true;
  });
}
