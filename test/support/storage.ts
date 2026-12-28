import {
  AbortMultipartUploadCommand,
  DeleteObjectsCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import type { S3Settings } from '../../src/platform/storage/s3.ts';

/**
 * Deletes every object and aborts every unfinished multipart upload under `prefix` (the whole
 * bucket by default). Global setup runs it over the test bucket at the start of each run, inside
 * the run lock, so a run killed midway leaves nothing behind for long (issue #29).
 */
export async function emptyBucket(
  { client, bucket }: Pick<S3Settings, 'client' | 'bucket'>,
  prefix = '',
) {
  let token: string | undefined;
  do {
    // A page holds at most 1,000 keys, the most one DeleteObjects call accepts.
    const page = await client.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }),
    );
    const keys = (page.Contents ?? []).flatMap((object) =>
      object.Key ? [{ Key: object.Key }] : [],
    );
    if (keys.length > 0) {
      const deleted = await client.send(
        new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys, Quiet: true } }),
      );
      // DeleteObjects answers 200 even when some keys fail; the failures are in the body.
      const failed = deleted.Errors ?? [];
      if (failed.length > 0) {
        throw new Error(
          `Could not empty ${bucket}: ${failed.length} objects refused, first ${failed[0]?.Key}: ${failed[0]?.Message}`,
        );
      }
    }
    token = page.NextContinuationToken;
  } while (token);

  // Uploaded parts of an unfinished upload take space but are not objects, so listing misses them.
  let keyMarker: string | undefined;
  let uploadIdMarker: string | undefined;
  let more = true;
  while (more) {
    const page = await client.send(
      new ListMultipartUploadsCommand({
        Bucket: bucket,
        Prefix: prefix,
        KeyMarker: keyMarker,
        UploadIdMarker: uploadIdMarker,
      }),
    );
    for (const upload of page.Uploads ?? []) {
      await client.send(
        new AbortMultipartUploadCommand({
          Bucket: bucket,
          Key: upload.Key,
          UploadId: upload.UploadId,
        }),
      );
    }
    more = page.IsTruncated === true;
    keyMarker = page.NextKeyMarker;
    uploadIdMarker = page.NextUploadIdMarker;
  }
}
