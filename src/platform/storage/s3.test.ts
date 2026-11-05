import { randomUUID } from 'node:crypto';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../config/config.ts';
import { s3 } from './s3.ts';

// The real local stack, read from .env through config exactly as the server reads it.
const config = loadConfig();

describe('S3 storage (local compose stack)', () => {
  const { client, bucket } = s3(config);
  const key = `test/${randomUUID()}.txt`;

  afterAll(async () => {
    await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    client.destroy();
  });

  it('puts an object into the attachments bucket and reads the same bytes back', async () => {
    const body = 'عقد توريد - supply contract';
    await client.send(
      new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: 'text/plain' }),
    );

    const got = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));

    expect(got.ContentType).toBe('text/plain');
    expect(await got.Body?.transformToString()).toBe(body);
  });

  it('refuses a bucket that does not exist instead of creating it', async () => {
    await expect(
      client.send(new PutObjectCommand({ Bucket: `${bucket}-missing`, Key: key, Body: 'x' })),
    ).rejects.toMatchObject({ name: 'NoSuchBucket' });
  });
});
