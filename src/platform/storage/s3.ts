import { S3Client } from '@aws-sdk/client-s3';
import type { Config } from '../config/config.ts';

export type S3Settings = {
  client: S3Client;
  /** Signs download links, for the address a browser reaches; it never opens a connection. */
  signingClient: S3Client;
  bucket: string;
};

type S3Config = Pick<
  Config,
  | 'S3_ENDPOINT'
  | 'S3_PUBLIC_ENDPOINT'
  | 'S3_REGION'
  | 'S3_BUCKET'
  | 'S3_ACCESS_KEY_ID'
  | 'S3_SECRET_ACCESS_KEY'
>;

/**
 * How long a connect may take, and how long an open request may sit with no bytes moving, before
 * the call fails. The SDK default is no limit, so a hung store would hold the caller (and, in the
 * sweep, a row lock, a transaction and the sweep lock) forever.
 */
export const S3_TIMEOUT_MS = 5_000;

/**
 * Builds the S3 clients from checked config values.
 * Path-style addressing (`endpoint/bucket/key`) is always on: S3-compatible servers, local or
 * hosted in-region, rarely serve the AWS-style `bucket.endpoint` hostnames.
 */
export function s3(config: S3Config, timeoutMs = S3_TIMEOUT_MS): S3Settings {
  const clientFor = (endpoint: string) =>
    new S3Client({
      endpoint,
      region: config.S3_REGION,
      forcePathStyle: true,
      // Without `throwOnRequestTimeout` this handler version only logs a warning and keeps waiting.
      requestHandler: {
        connectionTimeout: timeoutMs,
        requestTimeout: timeoutMs,
        throwOnRequestTimeout: true,
      },
      credentials: {
        accessKeyId: config.S3_ACCESS_KEY_ID,
        secretAccessKey: config.S3_SECRET_ACCESS_KEY,
      },
    });
  return {
    client: clientFor(config.S3_ENDPOINT),
    signingClient: clientFor(config.S3_PUBLIC_ENDPOINT ?? config.S3_ENDPOINT),
    bucket: config.S3_BUCKET,
  };
}
