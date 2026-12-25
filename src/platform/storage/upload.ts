import { randomUUID } from 'node:crypto';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  PutObjectCommand,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { S3_TIMEOUT_MS, type S3Settings } from './s3.ts';

/** S3's smallest allowed size for every part but the last. */
const PART_BYTES = 5 * 1024 * 1024;

/**
 * Stores a stream of chunks as one object without ever holding the whole object in memory.
 * Chunks are gathered into parts of at least 5 MiB; each part is sent and awaited before the next
 * chunk is read, so a slow store makes this function stop pulling, the stream stops reading the
 * socket, and the client's upload slows down (backpressure). Memory stays near one part.
 * A stream that ends before the first part is full is stored with one plain put.
 * If the stream throws (a refusal, a dropped client) or the store fails, the multipart upload is
 * aborted, so no object and no stored part is left behind. Returns the bytes stored.
 */
export async function putStream(
  { client, bucket }: S3Settings,
  key: string,
  contentType: string,
  chunks: AsyncIterable<Uint8Array>,
): Promise<number> {
  let total = 0;
  let gathered: Uint8Array[] = [];
  let gatheredBytes = 0;
  let uploadId: string | undefined;
  const parts: { ETag: string; PartNumber: number }[] = [];

  const sendPart = async () => {
    if (uploadId === undefined) {
      const created = await client.send(
        new CreateMultipartUploadCommand({ Bucket: bucket, Key: key, ContentType: contentType }),
      );
      uploadId = created.UploadId;
      if (!uploadId) throw new Error('The store started an upload without an ID');
    }
    const PartNumber = parts.length + 1;
    const sent = await client.send(
      new UploadPartCommand({
        Bucket: bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber,
        Body: Buffer.concat(gathered),
      }),
    );
    if (!sent.ETag) throw new Error('The store accepted a part without an ETag');
    parts.push({ ETag: sent.ETag, PartNumber });
    gathered = [];
    gatheredBytes = 0;
  };

  try {
    for await (const chunk of chunks) {
      gathered.push(chunk);
      total += chunk.length;
      gatheredBytes += chunk.length;
      if (gatheredBytes >= PART_BYTES) await sendPart();
    }
    if (uploadId === undefined) {
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          ContentType: contentType,
          Body: Buffer.concat(gathered),
        }),
      );
      return total;
    }
    if (gatheredBytes > 0) await sendPart();
    await client.send(
      new CompleteMultipartUploadCommand({
        Bucket: bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: { Parts: parts },
      }),
    );
    return total;
  } catch (error) {
    if (uploadId !== undefined) {
      await client
        .send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }))
        .catch(() => {}); // the original failure is the one worth reporting
    }
    throw error;
  }
}

/**
 * Removes the object stored under exactly this key; absent keys are fine. The whole call, retries
 * included, ends after `S3_TIMEOUT_MS`.
 */
export async function deleteObject({ client, bucket }: S3Settings, key: string): Promise<void> {
  await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }), {
    abortSignal: AbortSignal.timeout(S3_TIMEOUT_MS),
  });
}

/**
 * Whether the store answered the failed call, if only to refuse it. False after a timeout or a
 * failed connection, when the next call would most likely wait as long.
 */
export function storeAnswered(error: unknown): boolean {
  const { $metadata } = error as { $metadata?: { httpStatusCode?: number } };
  return $metadata?.httpStatusCode !== undefined;
}

/** A fresh storage key that says nothing about the file or its owner. */
export function randomKey(prefix: string): string {
  return `${prefix}/${randomUUID()}`;
}
