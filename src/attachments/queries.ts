import type { Actor } from '../core/actor.ts';
import type { Db } from '../platform/db/db.ts';
import { visibleRequests } from '../requests/visibility.ts';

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
    .where('discarded_at', 'is', null)
    .where('id', 'in', link.attachmentIds)
    .returning('id')
    .execute();
  return rows.map((row) => row.id);
}

/**
 * One file the actor may see through its request, with what the policy check needs. The join starts
 * at `visibleRequests`, so a file of a request the actor cannot see, of another tenant, or of no
 * request at all (an upload not yet linked) finds nothing. `messageKind` is null for a file that
 * sits on the request itself.
 */
export function findVisibleAttachment(db: Db, actor: Actor, attachmentId: string) {
  return visibleRequests(db, actor)
    .innerJoin('attachments', (join) =>
      join
        .onRef('attachments.request_id', '=', 'requests.id')
        .onRef('attachments.tenant_id', '=', 'requests.tenant_id'),
    )
    .leftJoin('messages', (join) =>
      join
        .onRef('messages.id', '=', 'attachments.message_id')
        .onRef('messages.tenant_id', '=', 'attachments.tenant_id'),
    )
    .where('attachments.id', '=', attachmentId)
    .select([
      'attachments.filename',
      'attachments.storage_key',
      'messages.kind as message_kind',
      'requests.requester_id',
      'requests.section_id',
      'requests.handler_id',
      'requests.state',
      'requests.stage_key',
    ])
    .executeTakeFirst();
}

export type StaleUpload = { tenantId: string; id: string };

/**
 * Uploads that belong to nothing and are `cutoff` or older, or were discarded with their deleted
 * request (whatever their age), oldest first; takes no locks.
 */
export async function selectStaleUploads(
  db: Db,
  cutoff: Date,
  limit: number,
): Promise<StaleUpload[]> {
  const rows = await db
    .selectFrom('attachments')
    .select(['tenant_id', 'id'])
    .where('request_id', 'is', null)
    .where((eb) => eb.or([eb('uploaded_at', '<=', cutoff), eb('discarded_at', 'is not', null)]))
    .orderBy('uploaded_at')
    .limit(limit)
    .execute();
  return rows.map((row) => ({ tenantId: row.tenant_id, id: row.id }));
}

/**
 * Locks one upload for deletion, only if it is still unlinked and old enough, and returns its
 * storage key. Another transaction holding the row (a submit linking it) makes this return
 * nothing at once instead of waiting.
 */
export async function lockStaleUpload(db: Db, upload: StaleUpload, cutoff: Date) {
  const row = await db
    .selectFrom('attachments')
    .select('storage_key')
    .where('tenant_id', '=', upload.tenantId)
    .where('id', '=', upload.id)
    .where('request_id', 'is', null)
    .where((eb) => eb.or([eb('uploaded_at', '<=', cutoff), eb('discarded_at', 'is not', null)]))
    .forUpdate()
    .skipLocked()
    .executeTakeFirst();
  return row?.storage_key;
}

/** Deletes an upload row only while it is still unlinked. */
export async function deleteUnlinkedUpload(db: Db, upload: StaleUpload) {
  await db
    .deleteFrom('attachments')
    .where('tenant_id', '=', upload.tenantId)
    .where('id', '=', upload.id)
    .where('request_id', 'is', null)
    .execute();
}

/**
 * Unlinks every file of a request that is being deleted: the request and message links are
 * cleared and the row is marked discarded at `at`, so it can never be linked again and the clean-up
 * removes the stored file on its next pass, whatever the file's age. The caller holds the request
 * lock and deletes the messages after.
 */
export async function unlinkUploadsOfRequest(
  db: Db,
  tenantId: string,
  requestId: string,
  at: Date,
) {
  await db
    .updateTable('attachments')
    .set({ request_id: null, message_id: null, discarded_at: at })
    .where('tenant_id', '=', tenantId)
    .where('request_id', '=', requestId)
    .execute();
}

/**
 * Replaces the file name of every file of the person that is theirs to lose with the fixed
 * `deleted` (Q1 (a)): the files on messages they wrote, and the uploads they never attached to a
 * request or message, which would keep the name until the clean-up removes them (up to a day).
 * The files stay as company records; a file on the request itself is the company's and is kept.
 * The caller holds the person's user row.
 */
export async function renameAttachmentsOnMessagesOf(db: Db, tenantId: string, userId: string) {
  await db
    .updateTable('attachments')
    .set({ filename: 'deleted' })
    .where('tenant_id', '=', tenantId)
    .where((eb) =>
      eb.or([
        eb(
          'message_id',
          'in',
          eb
            .selectFrom('messages')
            .select('id')
            .where('tenant_id', '=', tenantId)
            .where('author_id', '=', userId),
        ),
        eb.and([
          eb('uploaded_by', '=', userId),
          eb('request_id', 'is', null),
          eb('message_id', 'is', null),
        ]),
      ]),
    )
    .execute();
}
