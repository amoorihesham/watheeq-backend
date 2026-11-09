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
