import { randomUUID } from 'node:crypto';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localEnv } from '../../../test/support/deps.ts';
import { loadConfig } from '../config/config.ts';
import { signDownloadLink } from './download-link.ts';
import { readObject } from './read-object.ts';
import { s3 } from './s3.ts';
import { deleteObject, putStream } from './upload.ts';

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

describe('S3_PUBLIC_ENDPOINT, the storage address in download links', () => {
  const LOCAL_STORE = 'http://127.0.0.1:58333';
  // The same local store under another host name, so a link shows which address it was made from.
  const LOCAL_STORE_BY_NAME = 'http://localhost:58333';
  const DEAD_PORT = 'http://127.0.0.1:1';
  // Every byte value, so a change of encoding on the way would show.
  const BYTES = Buffer.from(Array.from({ length: 256 }, (_, byte) => byte));

  const opened: ReturnType<typeof s3>[] = [];
  /** Storage built from its own env object, so `process.env` and other tests' clients stay as they are. */
  function storageWith(env: { S3_ENDPOINT: string; S3_PUBLIC_ENDPOINT?: string | undefined }) {
    const storage = s3(loadConfig({ ...localEnv, ...env }));
    opened.push(storage);
    return storage;
  }

  const local = storageWith({ S3_ENDPOINT: LOCAL_STORE });
  const key = `test/${randomUUID()}.pdf`;

  async function* chunks() {
    yield BYTES;
  }

  // The real clock: the store checks the signing time against its own.
  const linkFrom = (storage: ReturnType<typeof s3>) =>
    signDownloadLink(storage, key, 'contract.pdf', new Date());

  async function download(url: string) {
    const response = await fetch(url, { signal: AbortSignal.timeout(4_000) });
    return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()) };
  }

  beforeAll(async () => {
    await putStream(local, key, 'application/pdf', chunks());
  });

  afterAll(async () => {
    await deleteObject(local, key);
    for (const { client } of opened) client.destroy();
  });

  it('starts the link with the public address, and the link downloads the original bytes', async () => {
    const url = await linkFrom(
      storageWith({ S3_ENDPOINT: LOCAL_STORE, S3_PUBLIC_ENDPOINT: LOCAL_STORE_BY_NAME }),
    );

    expect(url.startsWith(`${LOCAL_STORE_BY_NAME}/`), url).toBe(true);
    expect(await download(url)).toEqual({ status: 200, bytes: BYTES });
  });

  it('gives a link that downloads while S3_ENDPOINT is dead, and a direct storage call fails', async () => {
    const storage = storageWith({ S3_ENDPOINT: DEAD_PORT, S3_PUBLIC_ENDPOINT: LOCAL_STORE });

    await expect(readObject(storage, key, 4_000)).rejects.toMatchObject({ code: 'ECONNREFUSED' });

    const url = await linkFrom(storage);
    expect(url.startsWith(`${LOCAL_STORE}/`), url).toBe(true);
    expect(await download(url)).toEqual({ status: 200, bytes: BYTES });
  });

  it('uploads, reads, and deletes through S3_ENDPOINT while the public address is dead', async () => {
    const storage = storageWith({ S3_ENDPOINT: LOCAL_STORE, S3_PUBLIC_ENDPOINT: DEAD_PORT });
    const own = `test/${randomUUID()}.pdf`;

    expect(await putStream(storage, own, 'application/pdf', chunks())).toBe(256);
    const read = await (await readObject(storage, own, 4_000)).toArray();
    expect(Buffer.concat(read)).toEqual(BYTES);
    await deleteObject(storage, own);
    await expect(readObject(storage, own, 4_000)).rejects.toMatchObject({ name: 'NoSuchKey' });

    // The setting did reach this storage: its links name the dead address.
    const url = await linkFrom(storage);
    expect(url.startsWith(`${DEAD_PORT}/`), url).toBe(true);
  });

  it.each([undefined, ''])('makes links from S3_ENDPOINT when it is %j', async (address) => {
    const url = await linkFrom(
      storageWith({ S3_ENDPOINT: LOCAL_STORE_BY_NAME, S3_PUBLIC_ENDPOINT: address }),
    );

    expect(url.startsWith(`${LOCAL_STORE_BY_NAME}/`), url).toBe(true);
    expect(await download(url)).toEqual({ status: 200, bytes: BYTES });
  });
});
