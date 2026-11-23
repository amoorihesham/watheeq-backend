import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { deleteObject, putStream, randomKey } from '../../platform/storage/upload.ts';
import { allowedContentType, MAX_FILE_BYTES, SIGNATURE_BYTES } from '../core/file-types.ts';
import { insertAttachment } from '../queries.ts';

export type UploadInput = { filename: string; content: AsyncIterable<Uint8Array> };

const notAllowed = () =>
  new Refusal('invalid', 'validation_failed', {
    errors: [{ field: 'file', code: 'file_type_not_allowed' }],
  });

/**
 * Stores one uploaded file and records who uploaded it.
 * Reads only the first few bytes to decide the type, so a refused type never reaches storage.
 * The rest streams through to storage while it is counted; one byte past the cap refuses with
 * `file_too_large` and `putStream` aborts the partial object.
 */
export async function uploadAttachment(
  { db, now, storage }: Pick<Deps, 'db' | 'now' | 'storage'>,
  actor: Actor,
  { filename, content }: UploadInput,
) {
  const reader = content[Symbol.asyncIterator]();
  const head: Uint8Array[] = [];
  let headBytes = 0;
  while (headBytes < SIGNATURE_BYTES) {
    const next = await reader.next();
    if (next.done) break;
    head.push(next.value);
    headBytes += next.value.length;
  }
  const contentType = allowedContentType(filename, Buffer.concat(head));
  if (!contentType) throw notAllowed();

  let sizeBytes = 0;
  async function* counted() {
    for (const chunk of head) {
      sizeBytes += chunk.length;
      yield chunk;
    }
    for (let next = await reader.next(); !next.done; next = await reader.next()) {
      sizeBytes += next.value.length;
      if (sizeBytes > MAX_FILE_BYTES) throw new Refusal('too_large', 'file_too_large');
      yield next.value;
    }
  }

  const storageKey = randomKey(`attachments/${actor.tenantId}`);
  await putStream(storage, storageKey, contentType, counted());
  try {
    const row = await insertAttachment(db, {
      tenantId: actor.tenantId,
      uploadedBy: actor.userId,
      filename,
      contentType,
      sizeBytes,
      storageKey,
      uploadedAt: now(),
    });
    return {
      id: row.id,
      filename: row.filename,
      contentType: row.content_type,
      sizeBytes: row.size_bytes,
      uploadedAt: row.uploaded_at.toISOString(),
    };
  } catch (error) {
    await deleteObject(storage, storageKey).catch(() => {}); // no row means nobody could ever find it
    throw error;
  }
}
