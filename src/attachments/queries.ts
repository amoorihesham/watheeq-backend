import type { Db } from '../platform/db/db.ts';

export type NewAttachment = {
  tenantId: string;
  uploadedBy: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  storageKey: string;
  uploadedAt: Date;
};

/** Records an uploaded file. The composite foreign key proves the uploader is in the tenant. */
export async function insertAttachment(db: Db, row: NewAttachment) {
  return db
    .insertInto('attachments')
    .values({
      tenant_id: row.tenantId,
      uploaded_by: row.uploadedBy,
      filename: row.filename,
      content_type: row.contentType,
      size_bytes: row.sizeBytes,
      storage_key: row.storageKey,
      uploaded_at: row.uploadedAt,
    })
    .returning(['id', 'filename', 'content_type', 'size_bytes', 'uploaded_at'])
    .executeTakeFirstOrThrow();
}

/**
 * Links the given uploads to a request, and to one of its messages when `messageId` is given, but
 * only those the uploader owns and that belong to nothing yet; returns the IDs it linked. One UPDATE does the check and the change together:
 * a second submission racing for the same upload waits for the first one's row lock, then sees
 * `request_id` already set and links nothing.
 */
export async function linkUnlinkedUploads(
  db: Db,
  link: {
    tenantId: string;
    uploadedBy: string;
    requestId: string;
    messageId?: string | undefined;
    attachmentIds: string[];
  },
) {
  if (link.attachmentIds.length === 0) return [];
  const rows = await db
    .updateTable('attachments')
    .set({
      request_id: link.requestId,
      ...(link.messageId === undefined ? {} : { message_id: link.messageId }),
    })
    .where('tenant_id', '=', link.tenantId)
    .where('uploaded_by', '=', link.uploadedBy)
    .where('request_id', 'is', null)
    .where('id', 'in', link.attachmentIds)
    .returning('id')
    .execute();
  return rows.map((row) => row.id);
}
