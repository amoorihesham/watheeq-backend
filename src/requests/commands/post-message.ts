import { linkAttachments } from '../../attachments/commands/link-attachments.ts';
import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { queueEmail } from '../../notifications/commands/queue-email.ts';
import { fixedNow } from '../../platform/time/now.ts';
import {
  canAskQuestion,
  canPostInternalNote,
  canPostMessage,
  type PolicyRequest,
  type RequestFacts,
} from '../core/policies.ts';
import { findOpenPause, insertMessage, insertRequesterPause } from '../queries.ts';
import { findVisibleRequestForUpdate } from '../visibility.ts';

export type PostMessageInput = {
  kind: 'thread' | 'internal_note' | 'question' | 'answer';
  body: string;
  attachmentIds: string[];
  answersMessageId: string | null;
};

/**
 * Posts a thread message, an internal note, or a question (FR-5.4, FR-5.5, FR-5.8) and returns the
 * message ID; the route answers with `getMessage`. `answer` is 403 until T6 builds it.
 *
 * The checks run in the order that tells the caller the truth: 404 if they cannot see the request,
 * 409 if it is closed or rejected (nobody may post, whoever asks; a question also needs it open),
 * 403 from the policy of the kind, 409 for an open pause (only for a caller allowed to ask), then
 * 422 for the body and the answered message. The author's own unlinked uploads are linked in
 * the same transaction, so a refused upload leaves no message.
 *
 * A question also opens the requester pause, which stops the SLA clock, and queues the
 * `question_asked` email (reference and event only, NFR-2), all in the transaction of the message.
 * The audit event holds the kind and the message ID, never the body (ADR 0005). Other kinds
 * notify nobody: no rule says a thread message or a note does.
 */
export async function postMessage(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  requestId: string,
  input: PostMessageInput,
): Promise<string> {
  return db.transaction().execute(async (tx) => {
    // Why the lock: the question's check ("no pause is open") and its write (open one) must not
    // interleave with another question or a court wait on the same request. FOR UPDATE makes them
    // queue, so the second reads the first's pause and is refused 409. The partial unique index
    // on open pauses is the backstop if some code path ever forgets this lock.
    const request = await findVisibleRequestForUpdate(tx, actor, requestId);
    // Read after the lock, so a message that waited for another action is never stamped before it.
    const at = now();
    if (!request) throw new Refusal('not_found', 'not_found');
    if (request.state !== 'waiting_triage' && request.state !== 'open')
      throw new Refusal('conflict', 'invalid_transition');

    const facts: RequestFacts = {
      handlerId: request.handler_id,
      requesterId: request.requester_id,
      stageKey: request.stage_key,
      state: request.state,
    };
    const { kind } = input;
    if (kind === 'answer') throw new Refusal('forbidden', 'forbidden');
    if (kind === 'question') {
      refuseUnlessCanAsk(actor, {
        ...facts,
        serviceType: request.service_type,
        openPause: (await findOpenPause(tx, actor.tenantId, request.id)) ?? null,
      });
    } else {
      const allowed = kind === 'thread' ? canPostMessage : canPostInternalNote;
      if (!allowed(actor, facts)) throw new Refusal('forbidden', 'forbidden');
    }

    if (input.body.trim() === '')
      throw new Refusal('invalid', 'validation_failed', {
        errors: [{ field: 'body', code: 'required' }],
      });
    if (input.answersMessageId !== null)
      throw new Refusal('invalid', 'validation_failed', {
        errors: [{ field: 'answersMessageId', code: 'invalid_value' }],
      });

    const messageId = await insertMessage(tx, {
      tenantId: actor.tenantId,
      requestId: request.id,
      authorId: actor.userId,
      kind,
      body: input.body,
      createdAt: at,
    });
    if (kind === 'question') {
      // Why the same `at`: the clock stops at the instant the question exists, so the pause starts
      // exactly when the message was created, and the working time is split at one point, not two.
      await insertRequesterPause(tx, {
        tenantId: actor.tenantId,
        requestId: request.id,
        questionMessageId: messageId,
        startedAt: at,
      });
    }
    await linkAttachments(
      { db: tx },
      {
        tenantId: actor.tenantId,
        uploadedBy: actor.userId,
        requestId: request.id,
        messageId,
        attachmentIds: input.attachmentIds,
      },
    );
    await recordAuditEvent(
      { db: tx, now: fixedNow(at) },
      {
        action: 'message.posted',
        targetType: 'request',
        targetId: request.id,
        actorId: actor.userId,
        tenantId: actor.tenantId,
        data: { kind, messageId },
      },
    );
    if (kind === 'question') {
      await queueEmail(
        { db: tx, now: fixedNow(at) },
        {
          requestId: request.id,
          tenantId: actor.tenantId,
          userId: request.requester_id,
          linkPath: `/requests/${request.id}`,
          template: 'question_asked',
        },
      );
    }
    return messageId;
  });
}

/**
 * A question's refusals after the 404 and the state check, in the contract's order. The 403 comes
 * first and ignores the pause, so someone who may not ask is told 403 and never learns that the
 * request waits on the court; only a caller who could ask is told the request is already paused.
 * The 409 for an open pause comes before the body checks, since it is the request's doing.
 */
function refuseUnlessCanAsk(actor: Actor, request: PolicyRequest) {
  if (request.state !== 'open') throw new Refusal('conflict', 'invalid_transition');
  if (!canAskQuestion(actor, { ...request, openPause: null }))
    throw new Refusal('forbidden', 'forbidden');
  if (request.openPause?.kind === 'requester')
    throw new Refusal('conflict', 'question_already_open');
  if (request.openPause?.kind === 'court') throw new Refusal('conflict', 'already_paused');
}
