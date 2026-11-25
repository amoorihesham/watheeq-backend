import type { Transaction } from 'kysely';
import { type FieldError, Refusal } from '../../core/refusal.ts';
import type { DB } from '../../platform/db/schema.ts';
import { linkUnlinkedUploads } from '../queries.ts';

/**
 * Attaches a person's uploads to the request they are submitting, or to the message they are posting on it
 * (`messageId`, a message already inserted in the same transaction).
 * Only the person's own uploads that belong to nothing yet can be linked; any other ID (someone
 * else's file, another tenant's, one already on a request, or one that does not exist) is
 * refused as `attachment_not_usable` at its position, and the caller's whole transaction rolls back.
 * Like `queueEmail`, it runs in the caller's transaction, so the link exists only if the request does.
 */
export async function linkAttachments(
  { db }: { db: Transaction<DB> },
  link: {
    tenantId: string;
    uploadedBy: string;
    requestId: string;
    messageId?: string | undefined;
    attachmentIds: readonly string[];
  },
): Promise<void> {
  const linked = new Set(
    await linkUnlinkedUploads(db, { ...link, attachmentIds: [...new Set(link.attachmentIds)] }),
  );
  const errors: FieldError[] = link.attachmentIds.flatMap((id, index) =>
    linked.has(id) ? [] : [{ field: `attachmentIds.${index}`, code: 'attachment_not_usable' }],
  );
  if (errors.length > 0) throw new Refusal('invalid', 'validation_failed', { errors });
}
