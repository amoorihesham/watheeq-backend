import type { Transaction } from 'kysely';
import { renameMessageFilesOf } from '../../attachments/commands/rename-message-files-of.ts';
import type { DB } from '../../platform/db/schema.ts';
import { clearMessageBodiesOf } from '../queries.ts';

/**
 * Clears what a person wrote in threads when they are erased (Q1 (a), ADR 0013): the body of
 * every message they wrote becomes null, and the file name of every attachment on those messages,
 * and every upload of theirs not attached to anything yet, becomes `deleted`. The files stay as company records, and so do requests, their subjects and
 * descriptions. Like `queueEmail`, it opens no transaction: `db` is the caller's, which holds the
 * user row `FOR NO KEY UPDATE`. The attachments go first, while the messages still name the author.
 */
export async function clearMessagesOf(
  { db }: { db: Transaction<DB> },
  { tenantId, userId }: { tenantId: string; userId: string },
): Promise<void> {
  await renameMessageFilesOf({ db }, { tenantId, userId });
  await clearMessageBodiesOf(db, tenantId, userId);
}
