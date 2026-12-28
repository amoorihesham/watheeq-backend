import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { seedSection } from '../../test/support/sections.ts';
import { addRequester, addUser, makeTenant, TEST_PASSWORD } from '../../test/support/tenant.ts';
import { buildApp } from '../app.ts';
import type { Actor } from '../core/actor.ts';
import { permissionsOf, type Role } from '../core/permissions.ts';
import { signDownloadLink } from '../platform/storage/download-link.ts';
import { randomKey } from '../platform/storage/upload.ts';
import { fixedNow, systemNow } from '../platform/time/now.ts';
import { acceptRequest } from '../requests/commands/accept-request.ts';
import { createRequest } from '../requests/commands/create-request.ts';
import { postMessage } from '../requests/commands/post-message.ts';
import { insertAttachment } from './queries.ts';

const t = useTestDeps({ now: systemNow });
let app: ReturnType<typeof buildApp>;
let tenant: Awaited<ReturnType<typeof makeTenant>>;
let cookie: string;

beforeAll(async () => {
  app = buildApp(t.deps);
  tenant = await makeTenant(t.deps, { domain: `attachments-${randomUUID()}.sa` });
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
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
    url: '/api/attachments',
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

// Only this file's tenant: other test files upload into the same test bucket at the same time.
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

  it('answers 413 file_too_large over 25 MiB and leaves no row and no partial upload', async () => {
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
      url: '/api/attachments',
      headers: { origin: t.deps.config.APP_BASE_URL },
    });
    expect(res.statusCode).toBe(401);
  });
});

// Links are really fetched from the local store, which judges a signature against the real time;
// they are signed at the real time whatever the app's clock says. One test passes a past signing
// time on purpose.
let site: Awaited<ReturnType<typeof makeTenant>>;

const actorOf = (tenantId: string, userId: string, roles: Role[]): Actor => ({
  tenantId,
  userId,
  roles,
  permissions: permissionsOf(roles),
});

const ARABIC_NAME = 'عقد توريد.pdf';
const PDF = '%PDF-1.7\nthe bytes of the file';

let sara: Awaited<ReturnType<typeof addRequester>>;
let omar: Awaited<ReturnType<typeof addRequester>>;
let outgoing: Awaited<ReturnType<typeof addUser>>;
let requestId: string;
const file: Record<'onRequest' | 'thread' | 'note' | 'unlinked', string> = {
  onRequest: '',
  thread: '',
  note: '',
  unlinked: '',
};

async function storedFile(uploadedBy: string, filename: string) {
  const storageKey = randomKey(`attachments/${site.tenantId}`);
  const { client, bucket } = t.deps.storage;
  await client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: storageKey,
      Body: PDF,
      ContentType: 'application/pdf',
    }),
  );
  const row = await insertAttachment(t.deps.db, {
    tenantId: site.tenantId,
    uploadedBy,
    filename,
    contentType: 'application/pdf',
    sizeBytes: PDF.length,
    storageKey,
    uploadedAt: DEMO_INSTANT,
  });
  return row.id;
}

async function cookieFor(email: string, at = app) {
  const login = await at.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: TEST_PASSWORD },
    headers: { origin: t.deps.config.APP_BASE_URL },
  });
  const session = login.cookies[0];
  return `${session?.name}=${session?.value}`;
}

async function link(email: string, id: string, at = app) {
  return at.inject({
    method: 'GET',
    url: `/api/attachments/${id}/download-link`,
    headers: { cookie: await cookieFor(email, at) },
  });
}

beforeAll(async () => {
  site = await makeTenant(t.deps, { domain: `download-${randomUUID()}.sa` });
  sara = await addRequester(t.deps, site, 'Sara');
  omar = await addRequester(t.deps, site, 'Omar');
  // An outgoing GC is a GC whose grant has an end date (FR-8.10); a handler stands in for the base role.
  outgoing = await addUser(t.deps, site, 'Noura', 'handler');
  await t.deps.db
    .insertInto('role_grants')
    .values({
      tenant_id: site.tenantId,
      user_id: outgoing.id,
      role: 'outgoing_gc',
      granted_at: DEMO_INSTANT,
      ends_at: new Date(Date.now() + 24 * 3_600_000),
    })
    .execute();
  const saraActor = actorOf(site.tenantId, sara.id, ['requester']);
  const gc = actorOf(site.tenantId, site.gc.id, ['gc']);
  const handler = actorOf(site.tenantId, site.handlerOne.id, ['handler']);

  file.onRequest = await storedFile(sara.id, ARABIC_NAME);
  requestId = await createRequest(t.deps, saraActor, {
    serviceType: 'legal_opinion',
    priority: 'normal',
    urgentReason: null,
    subject: 'Supplier contract',
    description: 'Please review the attached contract.',
    attachmentIds: [file.onRequest],
    onBehalfOf: null,
    acceptNow: null,
  }).then(({ id }) => id);
  await acceptRequest(t.deps, gc, requestId, { handlerId: handler.userId });

  file.thread = await storedFile(sara.id, 'thread.pdf');
  await postMessage(t.deps, saraActor, requestId, {
    kind: 'thread',
    body: 'One more file.',
    attachmentIds: [file.thread],
    answersMessageId: null,
  });
  file.note = await storedFile(handler.userId, 'note.pdf');
  await postMessage(t.deps, handler, requestId, {
    kind: 'internal_note',
    body: 'Our view.',
    attachmentIds: [file.note],
    answersMessageId: null,
  });
  file.unlinked = await storedFile(sara.id, 'unlinked.pdf');
});

describe('GET /attachments/{id}/download-link', () => {
  it('gives the requester and the handler a link to a file on the request, matching the contract', async () => {
    for (const email of [sara.email, site.handlerOne.email]) {
      const res = await link(email, file.onRequest);
      expect(res.statusCode).toBe(200);
      assertMatchesContract('downloadAttachment', res);
    }
  });

  it('gives the requester a link to a file of a thread message', async () => {
    const res = await link(sara.email, file.thread);
    expect(res.statusCode).toBe(200);
    assertMatchesContract('downloadAttachment', res);
  });

  it('gives a link that really downloads the bytes, under the original Arabic name, for 5 minutes', async () => {
    const before = Date.now();
    const res = await link(sara.email, file.onRequest);
    const { url, expiresAt } = res.json();

    expect(new URL(url).searchParams.get('X-Amz-Expires')).toBe('300');
    expect(Math.abs(new Date(expiresAt).getTime() - (before + 300_000))).toBeLessThan(5_000);

    const stored = await fetch(url);
    expect(stored.status).toBe(200);
    expect(await stored.text()).toBe(PDF);
    const disposition = stored.headers.get('content-disposition');
    expect(disposition).toContain('attachment;');
    expect(disposition).toContain(`filename*=UTF-8''${encodeURIComponent(ARABIC_NAME)}`);
    expect(disposition).toContain('filename="_');
  });

  describe('with the app clock pinned to 2026-11-08 07:00 UTC', () => {
    let pinned: ReturnType<typeof buildApp>;

    beforeAll(() => {
      pinned = buildApp({ ...t.deps, now: fixedNow(DEMO_INSTANT) });
    });
    afterAll(() => pinned.close());

    it('gives a link the store opens, with the original bytes under the original Arabic name', async () => {
      const res = await link(sara.email, file.onRequest, pinned);
      expect(res.statusCode).toBe(200);
      assertMatchesContract('downloadAttachment', res);

      const { url } = res.json();
      expect(new URL(url).searchParams.get('X-Amz-Expires')).toBe('300');
      const stored = await fetch(url, { signal: AbortSignal.timeout(4_000) });
      const body = await stored.text();
      expect(stored.status, body).toBe(200);
      expect(body).toBe(PDF);
      const disposition = stored.headers.get('content-disposition');
      expect(disposition).toMatch(/^attachment;/);
      expect(disposition).toContain(
        "filename*=UTF-8''%D8%B9%D9%82%D8%AF%20%D8%AA%D9%88%D8%B1%D9%8A%D8%AF.pdf",
      );
    });

    it('says the link expires 5 minutes after the pinned instant', async () => {
      const res = await link(sara.email, file.onRequest, pinned);

      expect(res.statusCode).toBe(200);
      expect(res.json().expiresAt).toBe('2026-11-08T07:05:00.000Z');
    });
  });

  it('is refused by the store once 5 minutes have passed since signing', async () => {
    const stale = await signDownloadLink(
      t.deps.storage,
      (
        await t.deps.db
          .selectFrom('attachments')
          .select('storage_key')
          .where('id', '=', file.onRequest)
          .executeTakeFirstOrThrow()
      ).storage_key,
      'a.pdf',
      new Date(Date.now() - 6 * 60_000),
    );
    expect((await fetch(stale)).status).toBe(403);
  });

  it('answers 404 to the requester for an internal note file, and to a lawyer who filed the request', async () => {
    expect((await link(sara.email, file.note)).statusCode).toBe(404);

    const { id: lawyerRequest } = await createRequest(
      t.deps,
      actorOf(site.tenantId, site.handlerTwo.id, ['handler']),
      {
        serviceType: 'legal_opinion',
        priority: 'normal',
        urgentReason: null,
        subject: 'A lawyer asks',
        description: 'A lawyer filing for themselves.',
        attachmentIds: [],
        onBehalfOf: null,
        acceptNow: null,
      },
    );
    await acceptRequest(t.deps, actorOf(site.tenantId, site.gc.id, ['gc']), lawyerRequest, {
      handlerId: site.handlerOne.id,
    });
    const lawyerNote = await storedFile(site.handlerOne.id, 'lawyer-note.pdf');
    await postMessage(
      t.deps,
      actorOf(site.tenantId, site.handlerOne.id, ['handler']),
      lawyerRequest,
      {
        kind: 'internal_note',
        body: 'Note on the lawyer request.',
        attachmentIds: [lawyerNote],
        answersMessageId: null,
      },
    );

    const refused = await link(site.handlerTwo.email, lawyerNote);
    expect(refused.statusCode).toBe(404);
    assertMatchesContract('downloadAttachment', refused);
    expect((await link(site.handlerOne.email, lawyerNote)).statusCode).toBe(200);
  });

  it('gives the handler, the GC, and the outgoing GC an internal note file', async () => {
    for (const email of [site.handlerOne.email, site.gc.email, outgoing.email]) {
      expect((await link(email, file.note)).statusCode).toBe(200);
    }
  });

  it('answers 404 for an unlinked upload, even to its uploader', async () => {
    for (const email of [sara.email, site.gc.email]) {
      const res = await link(email, file.unlinked);
      expect(res.statusCode).toBe(404);
      assertMatchesContract('downloadAttachment', res);
    }
  });

  it('answers 404 for a file of a request the caller cannot see', async () => {
    expect((await link(omar.email, file.onRequest)).statusCode).toBe(404);
    expect((await link(omar.email, randomUUID())).statusCode).toBe(404);
  });

  it('answers 404 across tenants', async () => {
    const other = await makeTenant(t.deps, { domain: `other-${randomUUID()}.sa` });
    for (const email of [other.gc.email, other.handlerOne.email]) {
      expect((await link(email, file.onRequest)).statusCode).toBe(404);
    }
  });

  it('answers 401 with no session', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/attachments/${file.onRequest}/download-link`,
    });
    expect(res.statusCode).toBe(401);
  });
});

// Guard: `findVisibleAttachment` starts at `visibleRequests`, so the section clause decides which
// files a section manager may even look up. The manager manages one section; the other section
// and an investigation of the manager's own handler must find nothing, not a refusal that
// confirms the file exists.
describe('GET /attachments/{id}/download-link for a section manager (visibility, T9)', () => {
  let mona: Awaited<ReturnType<typeof addUser>>;
  const files: Record<'own' | 'otherSection' | 'investigation', string> = {
    own: '',
    otherSection: '',
    investigation: '',
  };

  beforeAll(async () => {
    mona = await addUser(t.deps, site, 'MonaDownload', 'section_manager');
    const hana = await addUser(t.deps, site, 'HanaDownload', 'handler');
    const hadi = await addUser(t.deps, site, 'HadiDownload', 'handler');
    await seedSection(t.deps, site.tenantId, 'Download own', {
      managerId: mona.id,
      handlerIds: [hana.id],
    });
    await seedSection(t.deps, site.tenantId, 'Download other', { handlerIds: [hadi.id] });
    const gc = actorOf(site.tenantId, site.gc.id, ['gc']);
    // The GC logs each request for an address and accepts it at once: the stamp is the handler's section.
    const logged = async (
      kind: 'own' | 'otherSection' | 'investigation',
      serviceType: 'legal_opinion' | 'investigation',
      handlerId: string,
    ) => {
      files[kind] = await storedFile(gc.userId, `${kind}.pdf`);
      await createRequest(t.deps, gc, {
        serviceType,
        priority: 'normal',
        urgentReason: null,
        subject: `Download ${kind}`,
        description: 'A file sits on this request.',
        attachmentIds: [files[kind]],
        onBehalfOf: {
          email: `${kind.toLowerCase()}@${site.domain}`,
          name: `Caller ${kind}`,
          channel: 'call',
        },
        acceptNow: { handlerId },
      });
    };
    await logged('own', 'legal_opinion', hana.id);
    await logged('otherSection', 'legal_opinion', hadi.id);
    // An investigation held by the manager's own handler: never stamped, never theirs to see.
    await logged('investigation', 'investigation', hana.id);
  });

  it('gives the manager a link to a file on a request stamped with their section', async () => {
    expect((await link(mona.email, files.own)).statusCode).toBe(200);
  });

  it('answers 404 for a file on another section request', async () => {
    const res = await link(mona.email, files.otherSection);
    expect(res.statusCode).toBe(404);
    assertMatchesContract('downloadAttachment', res);
  });

  it('answers 404 for a file on an investigation of their own handler', async () => {
    const res = await link(mona.email, files.investigation);
    expect(res.statusCode).toBe(404);
    assertMatchesContract('downloadAttachment', res);
  });
});
