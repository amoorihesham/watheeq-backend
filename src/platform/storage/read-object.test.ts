import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localEnv } from '../../../test/support/deps.ts';
import { loadConfig } from '../config/config.ts';
import { readObject } from './read-object.ts';
import { s3 } from './s3.ts';

let server: Server;
let settings: ReturnType<typeof s3>;

/** A store that answers the headers and 10 of 1000 bytes of the body, then goes quiet; `/silent` never answers. */
beforeAll(async () => {
  server = createServer((request, response) => {
    if (request.url?.includes('silent')) return;
    response.writeHead(200, { 'content-length': '1000' });
    response.write(Buffer.alloc(10));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  settings = s3(loadConfig({ ...localEnv, S3_ENDPOINT: `http://127.0.0.1:${port}` }));
});

afterAll(async () => {
  server.closeAllConnections();
  server.close();
});

// The client's own limit is 5 seconds of silence; the export's limit must end a read well before it.
describe('readObject', () => {
  it('fails a read whose body stalls once the limit passes, though the connection is not idle for 5 seconds', {
    timeout: 4000,
  }, async () => {
    const body = await readObject(settings, 'attachments/x/stalled', 300);

    await expect(
      (async () => {
        for await (const _chunk of body) {
          // A chunk arrives, then the store goes quiet.
        }
      })(),
    ).rejects.toThrow();
  });

  it('fails a request the store never answers once the limit passes', {
    timeout: 4000,
  }, async () => {
    await expect(readObject(settings, 'attachments/x/silent', 300)).rejects.toThrow();
  });
});
