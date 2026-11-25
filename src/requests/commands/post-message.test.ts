import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { heldOpen, waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import { addRequester, makeTenant } from '../../../test/support/tenant.ts';
import { insertAttachment } from '../../attachments/queries.ts';
import type { Actor } from '../../core/actor.ts';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Db } from '../../platform/db/db.ts';
import { getRequestDetail } from '../request-detail.ts';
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

  it('refuses an answer with 403 until the answer is built', async () => {
    const id = await open();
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

describe('postMessage, asking a question', () => {
  const ask = (overrides: Partial<PostMessageInput> = {}) =>
    post({ kind: 'question', body: 'Which entity signed the offer?', ...overrides });

  const pausesOf = (requestId: string) =>
    t.deps.db
      .selectFrom('clock_pauses')
      .selectAll()
      .where('tenant_id', '=', acme.tenantId)
      .where('request_id', '=', requestId)
      .orderBy('id')
      .execute();

  const emailsOf = (requestId: string) =>
    t.deps.db
      .selectFrom('outbox_emails')
      .selectAll()
      .where('tenant_id', '=', acme.tenantId)
      .where('request_id', '=', requestId)
      .where('template', '=', 'question_asked')
      .execute();

  /** A court pause put in by hand, as the court-wait command will one day (T8). */
  const insertCourtPause = (db: Db, requestId: string) =>
    db
      .insertInto('clock_pauses')
      .values({
        tenant_id: acme.tenantId,
        request_id: requestId,
        kind: 'court',
        started_at: DEMO_INSTANT,
        ended_at: null,
        next_hearing_date: '2026-12-01',
        question_message_id: null,
      })
      .execute();

  /**
   * A refused question leaves no message, no audit event, no email, and the pauses as they were:
   * the refusal rolls the whole transaction back.
   */
  async function expectQuestionRefused(
    requestId: string,
    actor: Actor,
    input: PostMessageInput,
    kind: Refusal['kind'],
    code: string,
  ) {
    const pausesBefore = await pausesOf(requestId);
    const messagesBefore = await messagesOf(requestId);
    const refusal = await postMessage(t.deps, actor, requestId, input).catch((e) => e);
    expect(refusal).toBeInstanceOf(Refusal);
    expect(refusal).toMatchObject({ kind, code });
    expect(await messagesOf(requestId)).toEqual(messagesBefore);
    expect(await pausesOf(requestId)).toEqual(pausesBefore);
    expect(await auditOf(requestId)).toEqual([]);
    expect(await emailsOf(requestId)).toEqual([]);
    return refusal as Refusal;
  }

  it('lets the assigned handler ask: one message and one open pause at the same instant, an audit event, and an email', async () => {
    const id = await open();

    const messageId = await postMessage(t.deps, handler, id, ask());

    const [message] = await messagesOf(id);
    expect(message).toMatchObject({ id: messageId, kind: 'question', author_id: handler.userId });
    const [pause] = await pausesOf(id);
    expect(pause).toMatchObject({
      kind: 'requester',
      question_message_id: messageId,
      ended_at: null,
      next_hearing_date: null,
    });
    // One instant: the clock stops exactly when the question exists.
    expect(pause?.started_at).toEqual(message?.created_at);
    expect(pause?.started_at).toEqual(DEMO_INSTANT);
    const [event] = await auditOf(id);
    expect(event).toMatchObject({
      actor_id: handler.userId,
      data: { kind: 'question', messageId },
    });
    expect(JSON.stringify(event?.data)).not.toContain('entity');
    const [email] = await emailsOf(id);
    expect(email).toMatchObject({
      user_id: sara.userId,
      template: 'question_asked',
      link_path: `/requests/${id}`,
      created_at: DEMO_INSTANT,
    });
  });

  it('stops the clock for legal and shows the requester the open question', async () => {
    const id = await open();
    const messageId = await postMessage(t.deps, handler, id, ask());

    const legal = await getRequestDetail(t.deps, handler, id);
    expect(legal.clock).toMatchObject({
      deadlineAt: null,
      pause: { kind: 'requester', since: DEMO_INSTANT.toISOString(), nextHearingDate: null },
    });
    const asked = await getRequestDetail(t.deps, sara, id);
    expect(asked.clock).toBeNull();
    expect(asked.openQuestion).toEqual({ messageId, askedAt: DEMO_INSTANT.toISOString() });
  });

  it('lets the GC ask on a request assigned to the GC', async () => {
    const id = await submitFor(sara);
    await acceptRequest(t.deps, gc, id, { handlerId: gc.userId });
    await postMessage(t.deps, gc, id, ask());
    expect(await pausesOf(id)).toHaveLength(1);
  });

  it('lets the handler ask again once the earlier pause has ended', async () => {
    const id = await open();
    const first = await postMessage(t.deps, handler, id, ask());
    await t.deps.db
      .updateTable('clock_pauses')
      .set({ ended_at: new Date(DEMO_INSTANT.getTime() + 60_000) })
      .where('question_message_id', '=', first)
      .execute();

    await postMessage(t.deps, handler, id, ask({ body: 'And the start date?' }));

    expect((await pausesOf(id)).map((pause) => pause.ended_at === null)).toEqual([false, true]);
  });

  it('refuses a request waiting for triage with 409 invalid_transition, since the notice clock never pauses', async () => {
    // The GC sees a request in triage, and there is no handler yet; the state decides, whoever asks.
    const id = await waiting();
    await expectQuestionRefused(id, gc, ask(), 'conflict', 'invalid_transition');
  });

  it('refuses a closed request with 409 invalid_transition', async () => {
    const id = await open();
    await withdrawRequest(t.deps, sara, id);
    await expectQuestionRefused(id, handler, ask(), 'conflict', 'invalid_transition');
  });

  it('answers 404 to another tenant and to a handler who is not assigned', async () => {
    const id = await open();
    const stranger = actorOf(globex.tenantId, globex.gc.id, ['gc']);
    await expectQuestionRefused(id, stranger, ask(), 'not_found', 'not_found');
    await expectQuestionRefused(id, otherHandler, ask(), 'not_found', 'not_found');
  });

  it('refuses the requester, the GC who is not the handler, and the outgoing GC with 403', async () => {
    const id = await open();
    await expectQuestionRefused(id, sara, ask(), 'forbidden', 'forbidden');
    await expectQuestionRefused(id, gc, ask(), 'forbidden', 'forbidden');
    await expectQuestionRefused(id, outgoingGc, ask(), 'forbidden', 'forbidden');
  });

  it('refuses a second question with 409 question_already_open', async () => {
    const id = await open();
    await postMessage(t.deps, handler, id, ask());
    // The first question's rows stay; the second leaves nothing.
    const refusal = await postMessage(t.deps, handler, id, ask({ body: 'Again?' })).catch((e) => e);
    expect(refusal).toMatchObject({ kind: 'conflict', code: 'question_already_open' });
    expect(await messagesOf(id)).toHaveLength(1);
    expect(await pausesOf(id)).toHaveLength(1);
    expect(await auditOf(id)).toHaveLength(1);
    expect(await emailsOf(id)).toHaveLength(1);
  });

  it('refuses a question during a court wait with 409 already_paused', async () => {
    const id = await open();
    await insertCourtPause(t.deps.db, id);
    await expectQuestionRefused(id, handler, ask(), 'conflict', 'already_paused');
  });

  it('answers 403, not 409, to someone who may not ask, even while a pause is open', async () => {
    // The pause is the request's business; a caller who may not ask learns nothing about it.
    const id = await open();
    await insertCourtPause(t.deps.db, id);
    await expectQuestionRefused(id, sara, ask(), 'forbidden', 'forbidden');
    await expectQuestionRefused(id, gc, ask(), 'forbidden', 'forbidden');
  });

  it('refuses a blank body and an answersMessageId with 422, leaving no pause', async () => {
    const id = await open();
    const blank = await expectQuestionRefused(
      id,
      handler,
      ask({ body: ' \n ' }),
      'invalid',
      'validation_failed',
    );
    expect(blank.errors).toEqual([{ field: 'body', code: 'required' }]);
    const answers = await expectQuestionRefused(
      id,
      handler,
      ask({ answersMessageId: randomUUID() }),
      'invalid',
      'validation_failed',
    );
    expect(answers.errors).toEqual([{ field: 'answersMessageId', code: 'invalid_value' }]);
  });

  it("refuses someone else's upload with 422, rolling back the message and the pause", async () => {
    const id = await open();
    const others = await upload(acme.tenantId, sara.userId);
    const refusal = await expectQuestionRefused(
      id,
      handler,
      ask({ attachmentIds: [others] }),
      'invalid',
      'validation_failed',
    );
    expect(refusal.errors).toEqual([{ field: 'attachmentIds.0', code: 'attachment_not_usable' }]);
  });

  /** Locks the request row in a held-open transaction, then adds what `work` does under that lock. */
  const holdRequestLock = (id: string, work: (tx: Db) => Promise<unknown> = async () => {}) =>
    heldOpen(t.deps.db, async (tx) => {
      await tx
        .selectFrom('requests')
        .select('id')
        .where('tenant_id', '=', acme.tenantId)
        .where('id', '=', id)
        .forUpdate()
        .execute();
      await work(tx);
    });

  it('lets only one of two questions at once through: one message, one open pause, one 409', async () => {
    const id = await open();

    // The gate holds the request lock until both questions are in flight. With the lock in
    // postMessage both queue at their SELECT ... FOR UPDATE; the one that gets the lock first
    // opens the pause, and the other then reads it and is refused 409. Which one wins is not
    // decided; that exactly one does is.
    const gate = await holdRequestLock(id);
    const outcomes = Promise.allSettled([
      postMessage(t.deps, handler, id, ask({ body: 'First?' })),
      postMessage(t.deps, handler, id, ask({ body: 'Second?' })),
    ]);
    await waitForLockWaiters(t.deps.db, 2);
    gate.release();
    await gate.done;
    const settled = await outcomes;

    expect(settled.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    const lost = settled.find((outcome) => outcome.status === 'rejected');
    expect(lost?.status === 'rejected' && lost.reason).toMatchObject({
      kind: 'conflict',
      code: 'question_already_open',
    });
    const messages = await messagesOf(id);
    expect(messages).toHaveLength(1);
    expect(await auditOf(id)).toHaveLength(1);
    expect(await emailsOf(id)).toHaveLength(1);
    expect((await pausesOf(id)).map((pause) => pause.question_message_id)).toEqual([
      messages[0]?.id,
    ]);
  });

  it('lets only one of a question and a court wait at once through', async () => {
    const id = await open();

    // The competing transaction is what the court-wait command will be (T8): it locks the
    // request, opens a court pause, and commits last. The question waits for the lock, then reads
    // the court pause and is refused 409 already_paused. Without the lock it would read no pause,
    // insert its own, and only the partial unique index would stop it.
    const court = await holdRequestLock(id, (tx) => insertCourtPause(tx, id));
    const question = postMessage(t.deps, handler, id, ask()).catch((e) => e);
    await waitForLockWaiters(t.deps.db, 1);
    court.release();
    await court.done;

    expect(await question).toMatchObject({ kind: 'conflict', code: 'already_paused' });
    expect(await messagesOf(id)).toEqual([]);
    expect(await auditOf(id)).toEqual([]);
    expect(await emailsOf(id)).toEqual([]);
    expect((await pausesOf(id)).map((pause) => pause.kind)).toEqual(['court']);
  });
});
