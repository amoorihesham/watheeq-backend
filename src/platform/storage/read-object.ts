import { Readable } from 'node:stream';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import type { S3Settings } from './s3.ts';

/**
 * Opens one stored object for reading. The whole read, from the request to the last byte, must
 * finish within `timeoutMs`: the signal ends the request and destroys the body stream with an
 * error, so a store that stalls halfway through a file fails the read instead of holding the
 * caller. The client's own 5 second limit only watches for an idle connection.
 */
export async function readObject(
  { client, bucket }: S3Settings,
  key: string,
  timeoutMs: number,
): Promise<Readable> {
  const { Body } = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), {
    abortSignal: AbortSignal.timeout(timeoutMs),
  });
  if (!(Body instanceof Readable)) throw new Error(`The store returned no body for ${key}`);
  return Body;
}
