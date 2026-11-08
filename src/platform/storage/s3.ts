import { S3Client } from '@aws-sdk/client-s3';
import type { Config } from '../config/config.ts';

export type S3Settings = {
  client: S3Client;
  bucket: string;
};

type S3Config = Pick<
  Config,
  'S3_ENDPOINT' | 'S3_REGION' | 'S3_BUCKET' | 'S3_ACCESS_KEY_ID' | 'S3_SECRET_ACCESS_KEY'
>;

/**
 * Builds the S3 client from checked config values.
 * Path-style addressing (`endpoint/bucket/key`) is always on: S3-compatible servers, local or
 * hosted in-region, rarely serve the AWS-style `bucket.endpoint` hostnames.
 */
export function s3(config: S3Config): S3Settings {
  return {
    client: new S3Client({
      endpoint: config.S3_ENDPOINT,
      region: config.S3_REGION,
      forcePathStyle: true,
      credentials: {
        accessKeyId: config.S3_ACCESS_KEY_ID,
        secretAccessKey: config.S3_SECRET_ACCESS_KEY,
      },
    }),
    bucket: config.S3_BUCKET,
  };
}
