import { HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { heldOpen, waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import { addRequester, makeTenant } from '../../../test/support/tenant.ts';
import {
  findStaleUploads,
  removeStaleUpload,
  UPLOAD_GRACE_MS,
} from '../../attachments/commands/clean-up-uploads.ts';
import { insertAttachment } from '../../attachments/queries.ts';
import { listAuditEvents } from '../../audit/list-audit-events.ts';
import type { Actor } from '../../core/actor.ts';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import { randomKey } from '../../platform/storage/upload.ts';
import { acceptRequest } from './accept-request.ts';
import { createRequest } from './create-request.ts';
import { deleteRequest } from './delete-request.ts';
import { postMessage } from './post-message.ts';
import { rejectRequest } from './reject-request.ts';
import { withdrawRequest } from './withdraw-request.ts';

const t = useTestDeps();

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
let acme: Tenant;
let globex: Tenant;
let gc: Actor;
let handler: Actor;
let sara: Actor;
let outsider: Actor;

const actorOf = (tenantId: string, userId: string, roles: Role[]): Actor => ({
  tenantId,
  userId,
  roles,
  permissions: permissionsOf(roles),
});

beforeAll(async () => {
  acme = await makeTenant(t.deps);
  globex = await makeTenant(t.deps);
  gc = actorOf(acme.tenantId, acme.gc.id, ['gc']);
  handler = actorOf(acme.tenantId, acme.handlerOne.id, ['handler']);
  sara = actorOf(acme.tenantId, (await addRequester(t.deps, acme, 'Sara')).id, ['requester']);
  outsider = actorOf(globex.tenantId, globex.gc.id, ['gc']);
});

async function submit(): Promise<{ id: string; reference: string }> {
  return createRequest(t.deps, sara, {
    serviceType: 'legal_opinion',
    priority: 'normal',
    urgentReason: null,
    subject: 'Overtime policy for Ramadan',
    description: 'Does the new overtime policy comply with the labour law?',
    attachmentIds: [],
    onBehalfOf: null,
    acceptNow: null,
  });
}

/** An upload (the handler's unless given) with a real stored object, `ageMs` old, by default past the grace. */
async function storedUpload(ageMs = UPLOAD_GRACE_MS + 60_000, uploader: Actor = handler) {
  const storageKey = randomKey(`attachments/${acme.tenantId}`);
  await t.deps.storage.client.send(
    new PutObjectCommand({
      Bucket: t.deps.storage.bucket,
      Key: storageKey,
      Body: '%PDF-1.4',
      ContentType: 'application/pdf',
    }),
  );
  const row = await insertAttachment(t.deps.db, {
    tenantId: acme.tenantId,
    uploadedBy: uploader.userId,
    filename: 'offer.pdf',
    contentType: 'application/pdf',
    sizeBytes: 8,
    storageKey,
    uploadedAt: new Date(DEMO_INSTANT.getTime() - ageMs),
  });
  return { id: row.id, storageKey };
}

const stored = (key: string) =>
  t.deps.storage.client
    .send(new HeadObjectCommand({ Bucket: t.deps.storage.bucket, Key: key }))
    .then(() => true)
    .catch(() => false);

/**
 * A request with a row in every table that points at requests, then withdrawn (closed): a thread
 * message with a file, a question that opened a pause (a notification and an email for Sara came
 * with it), and an escalation.
 */
async function closedWithChildren() {
  const request = await submit();
  await acceptRequest(t.deps, gc, request.id, { handlerId: handler.userId });
  const file = await storedUpload();
  const messageId = await postMessage(t.deps, handler, request.id, {
    kind: 'thread',
    body: 'The signed offer is attached.',
    attachmentIds: [file.id],
    answersMessageId: null,
  });
  await postMessage(t.deps, handler, request.id, {
    kind: 'question',
    body: 'Which entity signs?',
    attachmentIds: [],
    answersMessageId: null,
  });
  await t.deps.db
    .insertInto('escalations')
    .values({
      tenant_id: acme.tenantId,
      request_id: request.id,
      level: 'sla_at_risk',
      fired_at: DEMO_INSTANT,
    })
    .execute();
  await withdrawRequest(t.deps, sara, request.id);
  return { ...request, file, messageId };
}

/** Rows in every table the request touches, by request, plus the tenant's audit events. */
async function rowsAbout(id: string) {
  const count = async (
    table: 'messages' | 'clock_pauses' | 'escalations' | 'notifications' | 'outbox_emails',
  ) =>
    Number(
      (
        await t.deps.db
          .selectFrom(table)
          .select((eb) => eb.fn.countAll<string>().as('n'))
          .where('request_id', '=', id)
          .executeTakeFirstOrThrow()
      ).n,
    );
  return {
    request: await t.deps.db
      .selectFrom('requests')
      .select('id')
      .where('id', '=', id)
      .execute()
      .then((rows) => rows.length),
    messages: await count('messages'),
    pauses: await count('clock_pauses'),
    escalations: await count('escalations'),
    notifications: await count('notifications'),
    emails: await count('outbox_emails'),
    attachments: Number(
      (
        await t.deps.db
          .selectFrom('attachments')
          .select((eb) => eb.fn.countAll<string>().as('n'))
          .where('request_id', '=', id)
          .executeTakeFirstOrThrow()
      ).n,
    ),
  };
}

const auditCount = async (tenantId: string) =>
  Number(
    (
      await t.deps.db
        .selectFrom('audit_events')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('tenant_id', '=', tenantId)
        .executeTakeFirstOrThrow()
    ).n,
  );

/** Runs a delete expected to be refused; no row and no audit event may change. */
async function expectRefused(actor: Actor, id: string, kind: Refusal['kind'], code: string) {
  const before = { rows: await rowsAbout(id), audit: await auditCount(acme.tenantId) };
  const refusal = await deleteRequest(t.deps, actor, id).then(
    () => expect.unreachable('the delete went through'),
    (error: unknown) => error,
  );
  expect(refusal).toBeInstanceOf(Refusal);
  expect(refusal).toMatchObject({ kind, code });
  expect({ rows: await rowsAbout(id), audit: await auditCount(acme.tenantId) }).toEqual(before);
}

describe('deleteRequest', () => {
  it('removes the request and every child row, and unlinks the files', async () => {
    const request = await closedWithChildren();
    const before = await rowsAbout(request.id);
    expect(before).toEqual({
      request: 1,
      messages: 2,
      pauses: 1,
      escalations: 1,
      notifications: expect.any(Number),
      emails: expect.any(Number),
      attachments: 1,
    });
    expect(before.notifications).toBeGreaterThan(0);
    expect(before.emails).toBeGreaterThan(0);

    await deleteRequest(t.deps, gc, request.id);

    expect(await rowsAbout(request.id)).toEqual({
      request: 0,
      messages: 0,
      pauses: 0,
      escalations: 0,
      notifications: 0,
      emails: 0,
      attachments: 0,
    });
    const file = await t.deps.db
      .selectFrom('attachments')
      .select(['request_id', 'message_id'])
      .where('id', '=', request.file.id)
      .executeTakeFirstOrThrow();
    expect(file).toEqual({ request_id: null, message_id: null });
  });

  it('leaves the stored file to the next sweep pass, which removes it', async () => {
    const request = await closedWithChildren();
    await deleteRequest(t.deps, gc, request.id);
    expect(await stored(request.file.storageKey)).toBe(true);

    const ref = { tenantId: acme.tenantId, id: request.file.id };
    expect(await findStaleUploads(t.deps)).toContainEqual(ref);
    expect(await removeStaleUpload(t.deps, ref)).toBe(true);

    expect(await stored(request.file.storageKey)).toBe(false);
  });

  it('sweeps at once a file uploaded an hour before the delete, within the grace', async () => {
    const request = await submit();
    const file = await storedUpload(60 * 60_000, sara);
    await t.deps.db
      .updateTable('attachments')
      .set({ request_id: request.id })
      .where('id', '=', file.id)
      .execute();
    await withdrawRequest(t.deps, sara, request.id);
    const ref = { tenantId: acme.tenantId, id: file.id };

    await deleteRequest(t.deps, gc, request.id);

    expect(await findStaleUploads(t.deps)).toContainEqual(ref);
    expect(await removeStaleUpload(t.deps, ref)).toBe(true);
    expect(await stored(file.storageKey)).toBe(false);
  });

  it('refuses to link a deleted request file again, on a new request or a message (attachment_not_usable)', async () => {
    const closed = await submit();
    const mine = await storedUpload(60_000, sara);
    await t.deps.db
      .updateTable('attachments')
      .set({ request_id: closed.id })
      .where('id', '=', mine.id)
      .execute();
    await withdrawRequest(t.deps, sara, closed.id);
    const old = await closedWithChildren();
    await deleteRequest(t.deps, gc, closed.id);
    await deleteRequest(t.deps, gc, old.id);
    const open = await submit();
    await acceptRequest(t.deps, gc, open.id, { handlerId: handler.userId });
    const requestsBefore = await auditCount(acme.tenantId);

    const onRequest = await createRequest(t.deps, sara, {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: 'Overtime policy for Ramadan',
      description: 'Does the new overtime policy comply with the labour law?',
      attachmentIds: [mine.id],
      onBehalfOf: null,
      acceptNow: null,
    }).then(
      () => expect.unreachable('the submit went through'),
      (error: unknown) => error,
    );
    const onMessage = await postMessage(t.deps, handler, open.id, {
      kind: 'thread',
      body: 'Here it is again.',
      attachmentIds: [old.file.id],
      answersMessageId: null,
    }).then(
      () => expect.unreachable('the message went through'),
      (error: unknown) => error,
    );

    for (const [refusal, field] of [
      [onRequest, 'attachmentIds.0'],
      [onMessage, 'attachmentIds.0'],
    ] as const) {
      expect(refusal).toBeInstanceOf(Refusal);
      expect((refusal as Refusal).errors).toEqual([{ field, code: 'attachment_not_usable' }]);
    }
    const rows = await t.deps.db
      .selectFrom('attachments')
      .select(['id', 'request_id', 'message_id'])
      .where('id', 'in', [mine.id, old.file.id])
      .execute();
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.request_id === null && r.message_id === null)).toBe(true);
    expect((await rowsAbout(open.id)).messages).toBe(0);
    expect(await auditCount(acme.tenantId)).toBe(requestsBefore);
  });

  it('deletes a rejected request too', async () => {
    const request = await submit();
    await rejectRequest(t.deps, gc, request.id, { reason: 'Out of scope.' });

    await deleteRequest(t.deps, gc, request.id);

    expect((await rowsAbout(request.id)).request).toBe(0);
  });

  it('lists request.deleted in the audit events with the reference and type only (FR-8.12a)', async () => {
    const request = await closedWithChildren();
    const earlier = await auditCount(acme.tenantId);

    await deleteRequest(t.deps, gc, request.id);

    const page = await listAuditEvents(t.deps, gc, { limit: 100 });
    const events = page.items.filter((item) => item.targetId === request.id);
    expect(events).toEqual([
      {
        id: expect.any(String),
        action: 'request.deleted',
        actor: { id: gc.userId, name: expect.any(String), erased: false },
        actorKind: 'user',
        targetType: 'deleted_request',
        targetId: request.id,
        data: { reference: request.reference, serviceType: 'legal_opinion' },
        at: expect.any(String),
      },
    ]);
    // The request's own events stay stored, listed nowhere, and the new one made one more.
    expect(await auditCount(acme.tenantId)).toBe(earlier + 1);
    expect(page.items.some((item) => item.targetType === 'request')).toBe(false);
    expect(JSON.stringify(events)).not.toContain('Overtime');
  });

  it('refuses 409 a request waiting for triage, and an open one, and writes nothing', async () => {
    const waiting = await submit();
    const open = await submit();
    await acceptRequest(t.deps, gc, open.id, { handlerId: handler.userId });

    await expectRefused(gc, waiting.id, 'conflict', 'invalid_transition');
    await expectRefused(gc, open.id, 'conflict', 'invalid_transition');
  });

  it('refuses 403 a handler, the requester, and writes nothing', async () => {
    const request = await closedWithChildren();

    await expectRefused(handler, request.id, 'forbidden', 'forbidden');
    await expectRefused(sara, request.id, 'forbidden', 'forbidden');
  });

  it('answers 404 for another tenant, and for the request once it is gone', async () => {
    const request = await closedWithChildren();
    const globexBefore = await auditCount(globex.tenantId);

    const foreign = await deleteRequest(t.deps, outsider, request.id).then(
      () => expect.unreachable('the delete went through'),
      (error: unknown) => error,
    );
    expect(foreign).toMatchObject({ kind: 'not_found', code: 'not_found' });
    expect((await rowsAbout(request.id)).request).toBe(1);
    expect(await auditCount(globex.tenantId)).toBe(globexBefore);

    await deleteRequest(t.deps, gc, request.id);
    await expectRefused(gc, request.id, 'not_found', 'not_found');
  });

  it('ends two deletes at once with one deletion and one 404 (the request lock at this caller)', async () => {
    const request = await closedWithChildren();
    const gate = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('requests')
        .select('id')
        .where('id', '=', request.id)
        .forNoKeyUpdate()
        .execute(),
    );

    const first = Promise.allSettled([deleteRequest(t.deps, gc, request.id)]);
    const second = Promise.allSettled([deleteRequest(t.deps, gc, request.id)]);
    await waitForLockWaiters(t.deps.db, 2);
    gate.release();
    await gate.done;
    const results = [...(await first), ...(await second)];

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.filter((r) => r.status === 'rejected');
    expect(refused).toHaveLength(1);
    expect(refused[0]?.reason).toMatchObject({ kind: 'not_found', code: 'not_found' });
    const deleted = await t.deps.db
      .selectFrom('audit_events')
      .select('id')
      .where('target_id', '=', request.id)
      .where('action', '=', 'request.deleted')
      .execute();
    expect(deleted).toHaveLength(1);
  });
});
