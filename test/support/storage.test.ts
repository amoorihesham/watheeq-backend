import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import {
  CreateMultipartUploadCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { describe, expect, it } from 'vitest';
import { testDeps } from './deps.ts';
import { emptyBucket } from './storage.ts';

describe('test storage', () => {
  // Issue #29: tests shared the dev bucket, and nothing ever deleted what they uploaded.
  it('is a bucket of its own, never the dev bucket', () => {
    const devBucket = parseEnv(readFileSync('.env.example', 'utf8')).S3_BUCKET;

    expect(devBucket).toBeTruthy();
    expect(testDeps().storage.bucket).not.toBe(devBucket);
  });

  // Global setup empties the whole bucket at the start of a run; here only a prefix of this
  // test's own, since other test files are uploading into the same bucket right now.
  it('empties every object and unfinished upload under a prefix', async () => {
    const { client, bucket } = testDeps().storage;
    const prefix = `empty-bucket-test/${randomUUID()}/`;
    for (const name of ['a.txt', 'b.txt']) {
      await client.send(new PutObjectCommand({ Bucket: bucket, Key: prefix + name, Body: 'x' }));
    }
    await client.send(
      new CreateMultipartUploadCommand({ Bucket: bucket, Key: `${prefix}unfinished.pdf` }),
    );

    await emptyBucket({ client, bucket }, prefix);

    const objects = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix }));
    const uploads = await client.send(
      new ListMultipartUploadsCommand({ Bucket: bucket, Prefix: prefix }),
    );
    expect(objects.Contents ?? []).toEqual([]);
    expect(uploads.Uploads ?? []).toEqual([]);
  });
});
