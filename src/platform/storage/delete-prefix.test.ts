import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localEnv, testDeps } from '../../../test/support/deps.ts';
import { loadConfig } from '../config/config.ts';
import { deleteObjectsWithPrefix } from './delete-prefix.ts';
import { s3 } from './s3.ts';

const store = testDeps().storage;
const folder = `delete-prefix-test/${crypto.randomUUID()}`;

async function put(key: string) {
  await store.client.send(new PutObjectCommand({ Bucket: store.bucket, Key: key, Body: 'x' }));
}

async function keysUnder(prefix: string): Promise<string[]> {
  const page = await store.client.send(
    new ListObjectsV2Command({ Bucket: store.bucket, Prefix: prefix }),
  );
  return (page.Contents ?? []).flatMap((object) => (object.Key ? [object.Key] : []));
}

describe('deleteObjectsWithPrefix', () => {
  it('removes every object under the prefix and only those, however many pages', async () => {
    const keys = Array.from({ length: 1005 }, (_, i) => `${folder}/a/${i}`);
    for (let i = 0; i < keys.length; i += 50)
      await Promise.all(keys.slice(i, i + 50).map((key) => put(key)));
    await put(`${folder}/a-other/keep`);
    await put(`${folder}/b/keep`);

    expect(await deleteObjectsWithPrefix(store, `${folder}/a/`)).toBe(1005);

    expect(await keysUnder(`${folder}/a/`)).toEqual([]);
    expect((await keysUnder(`${folder}/`)).sort()).toEqual([
      `${folder}/a-other/keep`,
      `${folder}/b/keep`,
    ]);
    expect(await deleteObjectsWithPrefix(store, `${folder}/a/`)).toBe(0);
  }, 60_000);

  // Reads the object back too, so a mutation that skips the delete cannot hide behind the listing.
  it('leaves nothing to read', async () => {
    await put(`${folder}/c/one`);
    await deleteObjectsWithPrefix(store, `${folder}/c/`);
    await expect(
      store.client.send(new GetObjectCommand({ Bucket: store.bucket, Key: `${folder}/c/one` })),
    ).rejects.toThrow();
  });

  it.each(['', '/', 'attachments', `${folder}/a`])('refuses the prefix "%s"', async (prefix) => {
    await put(`${folder}/d/keep`);
    await expect(deleteObjectsWithPrefix(store, prefix)).rejects.toThrow('must end with');
    expect(await keysUnder(`${folder}/d/`)).toEqual([`${folder}/d/keep`]);
  });
});

describe('deleteObjectsWithPrefix against a store that does not answer', () => {
  let server: Server;
  let silent: ReturnType<typeof s3>;
  beforeAll(async () => {
    server = createServer(() => {});
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    silent = s3(loadConfig({ ...localEnv, S3_ENDPOINT: `http://127.0.0.1:${port}` }));
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  it('fails a call once the limit passes, well before the client idle limit', {
    timeout: 4000,
  }, async () => {
    await expect(deleteObjectsWithPrefix(silent, 'attachments/x/', 300)).rejects.toThrow();
  });
});

describe('deleteObjectsWithPrefix against a store that answers 200 but refuses a key', () => {
  let server: Server;
  let refusing: ReturnType<typeof s3>;
  beforeAll(async () => {
    server = createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'application/xml' });
      if (request.method === 'POST') {
        response.end(
          '<DeleteResult><Error><Key>attachments/x/one</Key><Code>AccessDenied</Code></Error></DeleteResult>',
        );
      } else {
        response.end(
          '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>attachments/x/one</Key></Contents></ListBucketResult>',
        );
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    refusing = s3(loadConfig({ ...localEnv, S3_ENDPOINT: `http://127.0.0.1:${port}` }));
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  it('fails, since the body lists what was refused', async () => {
    await expect(deleteObjectsWithPrefix(refusing, 'attachments/x/')).rejects.toThrow(
      'refused 1 of 1 deletes',
    );
  });
});
