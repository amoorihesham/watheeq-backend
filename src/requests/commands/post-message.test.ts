import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { addRequester, makeTenant } from '../../../test/support/tenant.ts';
import { insertAttachment } from '../../attachments/queries.ts';
import type { Actor } from '../../core/actor.ts';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import { acceptRequest } from './accept-request.ts';
import { createRequest } from './create-request.ts';
import { type PostMessageInput, postMessage } from './post-message.ts';
import { withdrawRequest } from './withdraw-request.ts';

const t = useTestDeps();

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
let acme: Tenant;
let globex: Tenant;
let gc: Actor;
let handler: Actor;
let otherHandler: Actor;
let outgoingGc: Actor;
let sara: Actor;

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
  otherHandler = actorOf(acme.tenantId, acme.handlerTwo.id, ['handler']);
  const saraRow = await addRequester(t.deps, acme, 'Sara');
  sara = actorOf(acme.tenantId, saraRow.id, ['requester']);
  // Only the actor's permissions matter to the code under test, so a plain user row stands in.
  const omar = await addRequester(t.deps, acme, 'Omar');
  outgoingGc = actorOf(acme.tenantId, omar.id, ['outgoing_gc']);
});

async function submitFor(requester: Actor) {
  return createRequest(t.deps, requester, {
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

/** Sara's request waiting for triage, or open and assigned to `handler`. */
const waiting = () => submitFor(sara);
async function open() {
  const id = await submitFor(sara);
  await acceptRequest(t.deps, gc, id, { handlerId: handler.userId });
  return id;
}

const post = (overrides: Partial<PostMessageInput> = {}): PostMessageInput => ({
  kind: 'thread',
  body: 'The signed offer is attached.',
  attachmentIds: [],
  answersMessageId: null,
  ...overrides,
});

async function upload(tenantId: string, userId: string) {
  const { id } = await insertAttachment(t.deps.db, {
    tenantId,
    uploadedBy: userId,
    filename: 'offer.pdf',
    contentType: 'application/pdf',
    sizeBytes: 1024,
    storageKey: randomUUID(),
    uploadedAt: DEMO_INSTANT,
  });
  return id;
}

const messagesOf = (requestId: string) =>
  t.deps.db
    .selectFrom('messages')
    .selectAll()
    .where('tenant_id', '=', acme.tenantId)
    .where('request_id', '=', requestId)
    .execute();

const auditOf = (requestId: string) =>
  t.deps.db
    .selectFrom('audit_events')
    .selectAll()
    .where('tenant_id', '=', acme.tenantId)
    .where('target_id', '=', requestId)
    .where('action', '=', 'message.posted')
    .execute();

async function expectRefused(
  requestId: string,
  actor: Actor,
  input: PostMessageInput,
  kind: Refusal['kind'],
  code: string,
) {
  const refusal = await postMessage(t.deps, actor, requestId, input).catch((e) => e);
  expect(refusal).toBeInstanceOf(Refusal);
  expect(refusal).toMatchObject({ kind, code });
  expect(await messagesOf(requestId)).toEqual([]);
  expect(await auditOf(requestId)).toEqual([]);
  return refusal as Refusal;
}

describe('postMessage', () => {
  it('lets the requester post a thread message while open, writing the row and an audit event without the body', async () => {
    const id = await open();

    const messageId = await postMessage(t.deps, sara, id, post());

    const [row] = await messagesOf(id);
    expect(row).toMatchObject({
      id: messageId,
      kind: 'thread',
      author_id: sara.userId,
      body: 'The signed offer is attached.',
      answers_message_id: null,
      send_back_from_stage_key: null,
      send_back_to_stage_key: null,
      created_at: DEMO_INSTANT,
    });
    const [event] = await auditOf(id);
    expect(event).toMatchObject({ actor_id: sara.userId, data: { kind: 'thread', messageId } });
    expect(JSON.stringify(event?.data)).not.toContain('signed offer');
  });

  it('lets the requester post while the request waits for triage', async () => {
    const id = await waiting();
    await postMessage(t.deps, sara, id, post());
    expect(await messagesOf(id)).toHaveLength(1);
  });

  it('lets the handler and the GC post thread messages', async () => {
    const id = await open();
    await postMessage(t.deps, handler, id, post());
    await postMessage(t.deps, gc, id, post());
    expect((await messagesOf(id)).map((row) => row.author_id).sort()).toEqual(
      [handler.userId, gc.userId].sort(),
    );
  });

  it('lets the handler and the GC post internal notes', async () => {
    const id = await open();
    await postMessage(t.deps, handler, id, post({ kind: 'internal_note', body: 'Checking.' }));
    await postMessage(t.deps, gc, id, post({ kind: 'internal_note', body: 'Noted.' }));
    expect((await messagesOf(id)).map((row) => row.kind)).toEqual([
      'internal_note',
      'internal_note',
    ]);
    expect((await auditOf(id)).map((e) => e.data)).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'internal_note' })]),
    );
  });

  it('refuses an internal note from the requester with 403, leaving nothing', async () => {
    const id = await open();
    await expectRefused(id, sara, post({ kind: 'internal_note' }), 'forbidden', 'forbidden');
  });

  it('refuses an internal note and a thread message from the outgoing GC, who only reads', async () => {
    const id = await open();
    await expectRefused(id, outgoingGc, post({ kind: 'internal_note' }), 'forbidden', 'forbidden');
    await expectRefused(id, outgoingGc, post(), 'forbidden', 'forbidden');
  });

  it('refuses an internal note from a handler who is the requester of a request assigned to someone else', async () => {
    const id = await submitFor(handler);
    await acceptRequest(t.deps, gc, id, { handlerId: otherHandler.userId });
    await expectRefused(id, handler, post({ kind: 'internal_note' }), 'forbidden', 'forbidden');
  });

  it('refuses question and answer with 403 until phase 4', async () => {
    const id = await open();
    await expectRefused(id, handler, post({ kind: 'question' }), 'forbidden', 'forbidden');
    await expectRefused(id, sara, post({ kind: 'answer' }), 'forbidden', 'forbidden');
  });

  it('refuses a closed request with 409 invalid_transition, to every caller', async () => {
    const id = await open();
    await withdrawRequest(t.deps, sara, id);
    await expectRefused(id, sara, post(), 'conflict', 'invalid_transition');
    await expectRefused(
      id,
      handler,
      post({ kind: 'internal_note' }),
      'conflict',
      'invalid_transition',
    );
  });

  it("answers 404 for another tenant's request", async () => {
    const id = await open();
    const stranger = actorOf(globex.tenantId, globex.gc.id, ['gc']);
    await expectRefused(id, stranger, post(), 'not_found', 'not_found');
  });

  it('answers 404 to a handler who is not assigned, before any other check', async () => {
    const id = await open();
    await expectRefused(id, otherHandler, post(), 'not_found', 'not_found');
  });

  it('refuses a blank body with 422 required on body', async () => {
    const id = await open();
    const refusal = await expectRefused(
      id,
      sara,
      post({ body: '  \n\t ' }),
      'invalid',
      'validation_failed',
    );
    expect(refusal.errors).toEqual([{ field: 'body', code: 'required' }]);
  });

  it('refuses answersMessageId on a thread message with 422 invalid_value', async () => {
    const id = await open();
    const refusal = await expectRefused(
      id,
      sara,
      post({ answersMessageId: randomUUID() }),
      'invalid',
      'validation_failed',
    );
    expect(refusal.errors).toEqual([{ field: 'answersMessageId', code: 'invalid_value' }]);
  });

  it('links the author’s own unlinked uploads to the message and the request', async () => {
    const id = await open();
    const file = await upload(acme.tenantId, sara.userId);

    const messageId = await postMessage(t.deps, sara, id, post({ attachmentIds: [file] }));

    const row = await t.deps.db
      .selectFrom('attachments')
      .select(['request_id', 'message_id'])
      .where('id', '=', file)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ request_id: id, message_id: messageId });
  });

  it("refuses someone else's upload at its position, leaving no message and the files unlinked", async () => {
    const id = await open();
    const own = await upload(acme.tenantId, sara.userId);
    const handlers = await upload(acme.tenantId, handler.userId);

    const refusal = await expectRefused(
      id,
      sara,
      post({ attachmentIds: [own, handlers] }),
      'invalid',
      'validation_failed',
    );

    expect(refusal.errors).toEqual([{ field: 'attachmentIds.1', code: 'attachment_not_usable' }]);
    const rows = await t.deps.db
      .selectFrom('attachments')
      .select(['request_id', 'message_id'])
      .where('id', 'in', [own, handlers])
      .execute();
    expect(rows).toEqual([
      { request_id: null, message_id: null },
      { request_id: null, message_id: null },
    ]);
  });

  it('refuses an upload that is already linked, changing nothing', async () => {
    const id = await open();
    const file = await upload(acme.tenantId, sara.userId);
    const first = await postMessage(t.deps, sara, id, post({ attachmentIds: [file] }));

    const refusal = await postMessage(t.deps, sara, id, post({ attachmentIds: [file] })).catch(
      (e) => e,
    );

    expect(refusal).toMatchObject({ code: 'validation_failed' });
    expect((refusal as Refusal).errors).toEqual([
      { field: 'attachmentIds.0', code: 'attachment_not_usable' },
    ]);
    expect(await messagesOf(id)).toHaveLength(1);
    const row = await t.deps.db
      .selectFrom('attachments')
      .select('message_id')
      .where('id', '=', file)
      .executeTakeFirstOrThrow();
    expect(row.message_id).toBe(first);
  });

  it('lets only one of two parallel posts on different requests take the same upload', async () => {
    // Different requests lock different request rows, so only the upload's own row lock
    // (the `request_id IS NULL` check in the linking UPDATE) can make the second post lose.
    const first = await open();
    const second = await open();
    const file = await upload(acme.tenantId, sara.userId);

    const results = await Promise.allSettled([
      postMessage(t.deps, sara, first, post({ attachmentIds: [file] })),
      postMessage(t.deps, sara, second, post({ attachmentIds: [file] })),
    ]);

    const won = results.filter((result) => result.status === 'fulfilled');
    const lost = results.filter((result) => result.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    const refusal = lost[0]?.reason as Refusal;
    expect(refusal).toBeInstanceOf(Refusal);
    expect(refusal.code).toBe('validation_failed');
    expect(refusal.errors).toEqual([{ field: 'attachmentIds.0', code: 'attachment_not_usable' }]);

    const messages = [...(await messagesOf(first)), ...(await messagesOf(second))];
    expect(messages).toHaveLength(1);
    const row = await t.deps.db
      .selectFrom('attachments')
      .select(['request_id', 'message_id'])
      .where('id', '=', file)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ request_id: messages[0]?.request_id, message_id: messages[0]?.id });
  });
});
