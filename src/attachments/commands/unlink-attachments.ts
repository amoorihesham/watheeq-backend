import type { Transaction } from 'kysely';
import type { DB } from '../../platform/db/schema.ts';
import { unlinkUploadsOfRequest } from '../queries.ts';

/**
 * Lets go of every file of a request that is being deleted: the rows belong to nothing afterwards,
 * are marked discarded (never linkable again), and the clean-up of unlinked uploads removes the
 * stored files on its next pass, whatever their age, with its own
 * timeout and retry. Nothing leaves the process here. Like `linkAttachments`, it runs in the
 * caller's transaction, so the files are unlinked only if the request is deleted.
 */
export async function unlinkAttachments(
  { db }: { db: Transaction<DB> },
  request: { tenantId: string; requestId: string; at: Date },
): Promise<void> {
  await unlinkUploadsOfRequest(db, request.tenantId, request.requestId, request.at);
}
