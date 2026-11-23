import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { HeadObjectCommand, ListMultipartUploadsCommand } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { useTestDeps } from '../../test/support/deps.ts';
import { makeTenant, TEST_PASSWORD } from '../../test/support/tenant.ts';
import { buildApp } from '../app.ts';

const t = useTestDeps();
let app: ReturnType<typeof buildApp>;
let tenant: Awaited<ReturnType<typeof makeTenant>>;
let cookie: string;

beforeAll(async () => {
  app = buildApp(t.deps);
  tenant = await makeTenant(t.deps, { domain: `attachments-${randomUUID()}.sa` });
  const login = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email: tenant.handlerOne.email, password: TEST_PASSWORD },
    headers: { origin: t.deps.config.APP_BASE_URL },
  });
  const session = login.cookies[0];
  cookie = `${session?.name}=${session?.value}`;
});
afterAll(() => app.close());

const PDF_HEAD = Buffer.from('%PDF-1.7\n');
const BOUNDARY = 'testboundary';

/**
 * A multipart body made on demand: the file's bytes are generated one 64 KiB chunk at a time,
 * so a 26 MB upload never exists whole in the test either.
 */
function upload(filename: string, head: Buffer, totalBytes: number) {
  async function* body() {
    yield Buffer.from(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
        'Content-Type: application/octet-stream\r\n\r\n',
    );
    yield head;
    const chunk = Buffer.alloc(64 * 1024, 0x61);
    for (let sent = head.length; sent < totalBytes; sent += chunk.length) {
      yield sent + chunk.length <= totalBytes ? chunk : chunk.subarray(0, totalBytes - sent);
    }
    yield Buffer.from(`\r\n--${BOUNDARY}--\r\n`);
  }
  return app.inject({
    method: 'POST',
    url: '/attachments',
    payload: Readable.from(body()),
    headers: {
      cookie,
      origin: t.deps.config.APP_BASE_URL,
      'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
    },
  });
}

const storedRows = () =>
  t.deps.db
    .selectFrom('attachments')
    .selectAll()
    .where('tenant_id', '=', tenant.tenantId)
    .execute();

// Only this file's tenant: the bucket outlives every test run, so a run killed mid-upload leaves
// an unfinished upload under its own tenant that would otherwise fail every later run.
const unfinishedUploads = async () => {
  const { client, bucket } = t.deps.storage;
  const listed = await client.send(
    new ListMultipartUploadsCommand({ Bucket: bucket, Prefix: `attachments/${tenant.tenantId}/` }),
  );
  return listed.Uploads ?? [];
};

describe('POST /attachments', () => {
  it('stores a small PDF and records the uploader and tenant', async () => {
    const res = await upload('NDA.pdf', PDF_HEAD, 2_000);

    expect(res.statusCode).toBe(201);
    assertMatchesContract('uploadAttachment', res);
    expect(res.json()).toMatchObject({
      filename: 'NDA.pdf',
      contentType: 'application/pdf',
      sizeBytes: 2_000,
    });
    const [row] = await storedRows();
    expect(row).toMatchObject({ uploaded_by: tenant.handlerOne.id, tenant_id: tenant.tenantId });
    const { client, bucket } = t.deps.storage;
    const object = await client.send(
      new HeadObjectCommand({ Bucket: bucket, Key: row?.storage_key }),
    );
    expect(object.ContentLength).toBe(2_000);
    expect(row?.storage_key).not.toContain('NDA');
  });

  it('streams a file larger than one part through a multipart upload', async () => {
    const res = await upload('big.pdf', PDF_HEAD, 12 * 1024 * 1024 + 123);

    expect(res.statusCode).toBe(201);
    expect(res.json().sizeBytes).toBe(12 * 1024 * 1024 + 123);
    const row = (await storedRows()).find((r) => r.filename === 'big.pdf');
    const { client, bucket } = t.deps.storage;
    const object = await client.send(
      new HeadObjectCommand({ Bucket: bucket, Key: row?.storage_key }),
    );
    expect(object.ContentLength).toBe(12 * 1024 * 1024 + 123);
  });

  it('accepts exactly 25 MB', async () => {
    const res = await upload('limit.pdf', PDF_HEAD, 25 * 1024 * 1024);
    expect(res.statusCode).toBe(201);
  });

  it('answers 413 file_too_large over 25 MB and leaves no row and no partial upload', async () => {
    const before = (await storedRows()).length;

    const res = await upload('huge.pdf', PDF_HEAD, 26 * 1024 * 1024);

    expect(res.statusCode).toBe(413);
    expect(res.json().code).toBe('file_too_large');
    assertMatchesContract('uploadAttachment', res);
    expect((await storedRows()).length).toBe(before);
    expect(await unfinishedUploads()).toEqual([]);
  });

  it('answers 422 file_type_not_allowed for an executable and stores nothing', async () => {
    const before = (await storedRows()).length;

    const res = await upload('setup.exe', Buffer.from('MZ\x90\x00rest'), 5_000);

    expect(res.statusCode).toBe(422);
    expect(res.json().errors).toEqual([{ field: 'file', code: 'file_type_not_allowed' }]);
    assertMatchesContract('uploadAttachment', res);
    expect((await storedRows()).length).toBe(before);
  });

  it('refuses a file named .pdf whose bytes are not a PDF', async () => {
    const res = await upload('fake.pdf', Buffer.from('MZ\x90\x00rest'), 5_000);
    expect(res.statusCode).toBe(422);
  });

  it('strips control characters from the filename instead of failing on them', async () => {
    const nul = await upload('a\u0000.pdf', PDF_HEAD, 2_000);
    expect(nul.statusCode).toBe(201);
    expect(nul.json().filename).toBe('a.pdf');

    const tab = await upload('b\t\u007fc.pdf', PDF_HEAD, 2_000);
    expect(tab.statusCode).toBe(201);
    expect(tab.json().filename).toBe('bc.pdf');
  });

  it('answers 422 file: required when nothing is left of the filename', async () => {
    const before = (await storedRows()).length;

    const res = await upload('\u0000\u0001', PDF_HEAD, 2_000);

    expect(res.statusCode).toBe(422);
    expect(res.json().errors).toEqual([{ field: 'file', code: 'required' }]);
    assertMatchesContract('uploadAttachment', res);
    expect((await storedRows()).length).toBe(before);
  });

  it('answers 401 with no session', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/attachments',
      headers: { origin: t.deps.config.APP_BASE_URL },
    });
    expect(res.statusCode).toBe(401);
  });
});
