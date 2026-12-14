import { linkAttachments } from '../../attachments/commands/link-attachments.ts';
import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { findManagerOfStamp } from '../../legal-team/section-membership.ts';
import { notifyUser } from '../../notifications/commands/notify-user.ts';
import { queueEmail } from '../../notifications/commands/queue-email.ts';
import type { Db } from '../../platform/db/db.ts';
import { fixedNow } from '../../platform/time/now.ts';
import {
  canAnswer,
  canAskQuestion,
  canPostInternalNote,
  canPostMessage,
  type PolicyRequest,
  type RequestFacts,
} from '../core/policies.ts';
import {
  endRequesterPause,
  findOpenPause,
  insertMessage,
  insertRequesterPause,
} from '../queries.ts';
import { findVisibleRequestForUpdate } from '../visibility.ts';

export type PostMessageInput = {
  kind: 'thread' | 'internal_note' | 'question' | 'answer';
  body: string;
  attachmentIds: string[];
  answersMessageId: string | null;
};

/**
 * Posts a thread message, an internal note, a question, or an answer (FR-5.4, FR-5.5, FR-5.8) and
 * returns the message ID; the route answers with `getMessage`.
 *
 * The checks run in the order that tells the caller the truth: 404 if they cannot see the request,
 * 409 if it is closed or rejected (nobody may post, whoever asks; a question and an answer also
 * need it open), 403 from the policy of the kind, 409 for the pause (an open one for a caller
 * allowed to ask; no open question for a caller allowed to answer), then 422 for the body and the
 * answered message. The author's own unlinked uploads are linked in
 * the same transaction, so a refused upload leaves no message.
 *
 * A question also opens the requester pause, which stops the SLA clock, and queues the
 * `question_asked` email (reference and event only, NFR-2), all in the transaction of the message.
 * An answer ends that pause at its own instant, which restarts the clock with no action from the
 * handler (FR-5.5), and gives the assigned handler an in-app `question_answered` notification and
 * no email (Q3), in the transaction of the message. Only an answer ends the pause: a thread
 * message from the requester never does.
 * The audit event holds the kind and the message ID, never the body (ADR 0005). Thread messages
 * and notes notify nobody: no rule says they do.
 */
export async function postMessage(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  requestId: string,
  input: PostMessageInput,
): Promise<string> {
  return db.transaction().execute(async (tx) => {
    // Why the lock: the question's check ("no pause is open") and its write (open one) must not
    // interleave with another question or a court wait on the same request, and an answer's check
    // (the open question, an open request) and its write (end the pause) must not interleave with
    // a close or a second answer. FOR NO KEY UPDATE makes them queue, so the second reads what the first
    // left and is refused 409. The partial unique index on open pauses is the backstop if some
    // code path ever forgets this lock.
    const request = await findVisibleRequestForUpdate(tx, actor, requestId);
    // Read after the lock, so a message that waited for another action is never stamped before it.
    const at = now();
    if (!request) throw new Refusal('not_found', 'not_found');
    if (request.state !== 'waiting_triage' && request.state !== 'open')
      throw new Refusal('conflict', 'invalid_transition');

    const facts: RequestFacts = {
      handlerId: request.handler_id,
      requesterId: request.requester_id,
      sectionManagerId: await findManagerOfStamp(tx, actor.tenantId, request.section_id),
      stageKey: request.stage_key,
      state: request.state,
    };
    const { kind } = input;
    let answeredQuestionId: string | null = null;
    if (kind === 'answer') {
      answeredQuestionId = (
        await refuseUnlessCanAnswer(tx, actor, request.id, {
          ...facts,
          serviceType: request.service_type,
        })
      ).questionMessageId;
    } else if (kind === 'question') {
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
    if (kind === 'answer') {
      if (input.answersMessageId === null)
        throw new Refusal('invalid', 'validation_failed', {
          errors: [{ field: 'answersMessageId', code: 'required' }],
        });
      if (input.answersMessageId.toLowerCase() !== answeredQuestionId)
        throw new Refusal('invalid', 'validation_failed', {
          errors: [{ field: 'answersMessageId', code: 'invalid_value' }],
        });
    } else if (input.answersMessageId !== null)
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
      ...(answeredQuestionId === null ? {} : { answersMessageId: answeredQuestionId }),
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
    if (answeredQuestionId !== null) {
      // Why the same `at`: the clock restarts at the instant the answer exists, so the working time
      // is split at one point, and the deadline moves by exactly the time the question held it.
      await endRequesterPause(tx, {
        tenantId: actor.tenantId,
        requestId: request.id,
        questionMessageId: answeredQuestionId,
        endedAt: at,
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
    if (answeredQuestionId !== null && request.handler_id !== null) {
      // In the app only (Q3): the clock restarts against the handler, who should know it runs again.
      await notifyUser(
        { db: tx, now: fixedNow(at) },
        {
          tenantId: actor.tenantId,
          userId: request.handler_id,
          kind: 'question_answered',
          requestId: request.id,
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

/**
 * An answer's refusals after the 404, in the contract's order, and the ID of the open question.
 * The state comes first (an answer needs an open request, whoever asks), then the 403, which
 * ignores the pause, so a handler who may not answer never learns whether a question is open;
 * only the requester is then told there is no question to answer. The policy is asked with a
 * requester pause standing in, because "is a question open" is the 409 below, not a 403.
 */
async function refuseUnlessCanAnswer(
  tx: Db,
  actor: Actor,
  requestId: string,
  request: Omit<PolicyRequest, 'openPause'>,
) {
  if (request.state !== 'open') throw new Refusal('conflict', 'invalid_transition');
  if (!canAnswer(actor, { ...request, openPause: { kind: 'requester' } }))
    throw new Refusal('forbidden', 'forbidden');
  const pause = await findOpenPause(tx, actor.tenantId, requestId);
  if (pause?.kind !== 'requester' || pause.question_message_id === null)
    throw new Refusal('conflict', 'invalid_transition');
  return { questionMessageId: pause.question_message_id };
}
