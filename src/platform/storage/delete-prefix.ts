import { DeleteObjectsCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { S3_TIMEOUT_MS, type S3Settings } from './s3.ts';

/**
 * Removes every object whose key starts with `prefix`, and returns how many it removed. Each call
 * to the store (a list page of up to 1,000 keys, then one delete of that page) ends after
 * `timeoutMs`, 5 seconds by default, whatever the connection is doing.
 *
 * The prefix must end with `/`: an empty prefix would empty the bucket, and `exports/<id>` would
 * also match `exports/<id>-other`. A delete the store answers with 200 can still have refused some
 * keys (the failures are in the body), and that is a failure here too. Re-running it after a
 * failure is safe: it removes what is left. Unfinished multipart uploads are not objects and are
 * not touched; `putStream` aborts its own on failure.
 */
export async function deleteObjectsWithPrefix(
  { client, bucket }: S3Settings,
  prefix: string,
  timeoutMs = S3_TIMEOUT_MS,
): Promise<number> {
  if (!prefix.endsWith('/') || prefix === '/') {
    throw new Error(`A prefix to delete must end with "/" and name a folder, got "${prefix}"`);
  }
  let removed = 0;
  let token: string | undefined;
  do {
    const page = await client.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }),
      { abortSignal: AbortSignal.timeout(timeoutMs) },
    );
    const keys = (page.Contents ?? []).flatMap((object) =>
      object.Key ? [{ Key: object.Key }] : [],
    );
    if (keys.length > 0) {
      const deleted = await client.send(
        new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys, Quiet: true } }),
        { abortSignal: AbortSignal.timeout(timeoutMs) },
      );
      const failed = deleted.Errors ?? [];
      if (failed.length > 0) {
        throw new Error(
          `The store refused ${failed.length} of ${keys.length} deletes under ${prefix}, first ${failed[0]?.Key}: ${failed[0]?.Code}`,
        );
      }
      removed += keys.length;
    }
    token = page.NextContinuationToken;
  } while (token);
  return removed;
}
