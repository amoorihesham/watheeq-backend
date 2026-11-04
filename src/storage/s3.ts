import { S3Client } from '@aws-sdk/client-s3';

export type S3Settings = {
  client: S3Client;
  bucket: string;
};

const REQUIRED = [
  'S3_ENDPOINT',
  'S3_REGION',
  'S3_BUCKET',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY',
] as const;

/**
 * Builds the S3 client from environment variables, failing loudly when one is missing.
 * Path-style addressing (`endpoint/bucket/key`) is always on: S3-compatible servers, local or
 * hosted in-region, rarely serve the AWS-style `bucket.endpoint` hostnames.
 */
export function s3FromEnv(env: NodeJS.ProcessEnv): S3Settings {
  const missing = REQUIRED.filter((name) => !env[name]);
  if (missing.length > 0) {
    throw new Error(`Missing S3 settings: ${missing.join(', ')}; see .env.example`);
  }
  const value = (name: (typeof REQUIRED)[number]) => env[name] as string;
  return {
    client: new S3Client({
      endpoint: value('S3_ENDPOINT'),
      region: value('S3_REGION'),
      forcePathStyle: true,
      credentials: {
        accessKeyId: value('S3_ACCESS_KEY_ID'),
        secretAccessKey: value('S3_SECRET_ACCESS_KEY'),
      },
    }),
    bucket: value('S3_BUCKET'),
  };
}
