import type { Transaction } from 'kysely';
import type { DB } from '../../platform/db/schema.ts';
import { renameAttachmentsOnMessagesOf } from '../queries.ts';

/**
 * Replaces the file name of every attachment on a message the person wrote, and of every upload
 * of theirs not yet attached to anything, with `deleted`, when they are erased (Q1 (a)); the files
 * stay as company records. Like `queueEmail`, it opens no
 * transaction: `db` is the caller's, which holds the user row.
 */
export async function renameMessageFilesOf(
  { db }: { db: Transaction<DB> },
  { tenantId, userId }: { tenantId: string; userId: string },
): Promise<void> {
  await renameAttachmentsOnMessagesOf(db, tenantId, userId);
}
