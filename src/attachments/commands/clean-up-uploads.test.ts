import { randomUUID } from 'node:crypto';
import { createServer, type Socket } from 'node:net';
import { HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { heldOpen, waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import { submitRequest } from '../../../test/support/requests.ts';
import { makeTenant } from '../../../test/support/tenant.ts';
import { Refusal } from '../../core/refusal.ts';
import { s3 } from '../../platform/storage/s3.ts';
import { randomKey } from '../../platform/storage/upload.ts';
import { insertAttachment, linkUnlinkedUploads } from '../queries.ts';
import { findStaleUploads, removeStaleUpload, UPLOAD_GRACE_MS } from './clean-up-uploads.ts';
import { linkAttachments } from './link-attachments.ts';

const t = useTestDeps();
let tenant: Awaited<ReturnType<typeof makeTenant>>;
let requestId: string;

beforeAll(async () => {
  tenant = await makeTenant(t.deps, { domain: `uploads-${randomUUID()}.sa` });
  requestId = (await submitRequest(t.deps, tenant, 'Sara')).id;
});

/** An upload with a real stored object, `ageMs` old. */
async function upload(ageMs: number) {
  const storageKey = randomKey(`attachments/${tenant.tenantId}`);
  await t.deps.storage.client.send(
    new PutObjectCommand({
      Bucket: t.deps.storage.bucket,
      Key: storageKey,
      Body: '%PDF-1.4',
      ContentType: 'application/pdf',
    }),
  );
  const row = await insertAttachment(t.deps.db, {
    tenantId: tenant.tenantId,
    uploadedBy: tenant.gc.id,
    filename: 'a.pdf',
    contentType: 'application/pdf',
    sizeBytes: 8,
    storageKey,
    uploadedAt: new Date(DEMO_INSTANT.getTime() - ageMs),
  });
  return { ref: { tenantId: tenant.tenantId, id: row.id }, storageKey };
}

const stored = (key: string) =>
  t.deps.storage.client
    .send(new HeadObjectCommand({ Bucket: t.deps.storage.bucket, Key: key }))
    .then(() => true)
    .catch(() => false);

const rowExists = async (id: string) =>
  (await t.deps.db.selectFrom('attachments').select('id').where('id', '=', id).execute()).length ===
  1;

const link = (db: typeof t.deps.db, id: string) =>
  linkUnlinkedUploads(db, {
    tenantId: tenant.tenantId,
    uploadedBy: tenant.gc.id,
    requestId,
    attachmentIds: [id],
  });

const OLD = UPLOAD_GRACE_MS + 1_000;

describe('unlinked uploads older than 24 hours', () => {
  it('removes the file and the row, and leaves fresh uploads alone', async () => {
    const old = await upload(OLD);
    const fresh = await upload(UPLOAD_GRACE_MS - 60_000);

    const listed = await findStaleUploads(t.deps);
    expect(listed).toContainEqual(old.ref);
    expect(listed).not.toContainEqual(fresh.ref);
    expect(await removeStaleUpload(t.deps, old.ref)).toBe(true);

    expect(await stored(old.storageKey)).toBe(false);
    expect(await rowExists(old.ref.id)).toBe(false);
    expect(await stored(fresh.storageKey)).toBe(true);
    expect(await rowExists(fresh.ref.id)).toBe(true);
  });

  it('keeps an upload that is linked to a request, however old', async () => {
    const linked = await upload(OLD);
    await link(t.deps.db, linked.ref.id);

    expect(await findStaleUploads(t.deps)).not.toContainEqual(linked.ref);
  });

  it('keeps an upload that was linked after the list was read (the re-check)', async () => {
    const racing = await upload(OLD);
    const listed = await findStaleUploads(t.deps);
    expect(listed).toContainEqual(racing.ref);
    await link(t.deps.db, racing.ref.id); // commits before the sweep gets to this row

    expect(await removeStaleUpload(t.deps, racing.ref)).toBe(false);

    expect(await stored(racing.storageKey)).toBe(true);
    expect(await rowExists(racing.ref.id)).toBe(true);
  });

  it('skips an upload a submit is linking right now, and the link then commits intact', async () => {
    const racing = await upload(OLD);
    const submit = await heldOpen(t.deps.db, (tx) => link(tx, racing.ref.id));
    try {
      expect(await removeStaleUpload(t.deps, racing.ref)).toBe(false);
    } finally {
      submit.release();
      await submit.done;
    }

    expect(await stored(racing.storageKey)).toBe(true);
    const row = await t.deps.db
      .selectFrom('attachments')
      .select('request_id')
      .where('id', '=', racing.ref.id)
      .executeTakeFirstOrThrow();
    expect(row.request_id).toBe(requestId);
  });

  it('refuses a submit whose link waited on the sweep and found the upload deleted (422 attachment_not_usable)', async () => {
    const racing = await upload(OLD);
    // The sweep is held inside its storage delete with the row locked; the submit's link must wait.
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const inDelete = new Promise<void>((resolve) => (entered = resolve));
    const gated = {
      ...t.deps.storage,
      client: {
        send: async (command: unknown) => {
          entered();
          await gate;
          return t.deps.storage.client.send(command as never);
        },
      } as unknown as typeof t.deps.storage.client,
    };

    const sweep = removeStaleUpload({ ...t.deps, storage: gated }, racing.ref);
    await inDelete;
    const submit = t.deps.db
      .transaction()
      .execute((tx) =>
        linkAttachments(
          { db: tx },
          {
            tenantId: tenant.tenantId,
            uploadedBy: tenant.gc.id,
            requestId,
            attachmentIds: [racing.ref.id],
          },
        ),
      )
      .catch((error: unknown) => error);
    await waitForLockWaiters(t.deps.db, 1);
    release();

    expect(await sweep).toBe(true);
    const refusal = (await submit) as Refusal;
    expect(refusal).toBeInstanceOf(Refusal);
    expect(refusal).toMatchObject({ kind: 'invalid', code: 'validation_failed' });
    expect(refusal.errors).toEqual([{ field: 'attachmentIds.0', code: 'attachment_not_usable' }]);
    expect(await rowExists(racing.ref.id)).toBe(false);
    expect(await stored(racing.storageKey)).toBe(false);
  });

  it('leaves the row for the next pass when storage fails, and removes it once storage is back', async () => {
    const stuck = await upload(OLD);
    // Nothing listens on port 1, so every delete is refused.
    const down = s3({ ...t.deps.config, S3_ENDPOINT: 'http://127.0.0.1:1' });

    await expect(removeStaleUpload({ ...t.deps, storage: down }, stuck.ref)).rejects.toThrow();
    expect(await rowExists(stuck.ref.id)).toBe(true);
    expect(await stored(stuck.storageKey)).toBe(true);

    expect(await removeStaleUpload(t.deps, stuck.ref)).toBe(true);
    expect(await rowExists(stuck.ref.id)).toBe(false);
    expect(await stored(stuck.storageKey)).toBe(false);
  });

  it('gives up on storage that accepts the connection and never answers, leaving the row for the next pass', async () => {
    const stuck = await upload(OLD);
    // A socket that accepts and stays silent: without a request timeout the delete never ends.
    const sockets = new Set<Socket>();
    const silent = createServer((socket) => sockets.add(socket));
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    const { port } = silent.address() as { port: number };
    const hung = s3({ ...t.deps.config, S3_ENDPOINT: `http://127.0.0.1:${port}` }, 300);
    try {
      const started = Date.now();
      await expect(removeStaleUpload({ ...t.deps, storage: hung }, stuck.ref)).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      hung.client.destroy();
      for (const socket of sockets) socket.destroy();
      silent.close();
    }

    expect(await rowExists(stuck.ref.id)).toBe(true);
    expect(await stored(stuck.storageKey)).toBe(true);
    expect(await removeStaleUpload(t.deps, stuck.ref)).toBe(true);
  });

  it('two sweeps at once remove each upload exactly once, the second not waiting for the first', async () => {
    const shared = await upload(OLD);
    // The first sweep is held inside its storage delete, row lock held; the second must not wait.
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const inDelete = new Promise<void>((resolve) => (entered = resolve));
    let storageDeletes = 0;
    const counting = {
      ...t.deps.storage,
      client: {
        send: async (command: unknown) => {
          storageDeletes++;
          entered();
          await gate;
          return t.deps.storage.client.send(command as never);
        },
      } as unknown as typeof t.deps.storage.client,
    };

    const first = removeStaleUpload({ ...t.deps, storage: counting }, shared.ref);
    await inDelete;
    // Without SKIP LOCKED this waits for the first sweep's lock, so the timer wins the race.
    const second = await Promise.race([
      removeStaleUpload(t.deps, shared.ref),
      new Promise((resolve) => setTimeout(resolve, 3_000, 'blocked')),
    ]);
    release();

    expect(second).toBe(false);
    expect(await first).toBe(true);
    expect(storageDeletes).toBe(1);
    expect(await rowExists(shared.ref.id)).toBe(false);
  });
});
