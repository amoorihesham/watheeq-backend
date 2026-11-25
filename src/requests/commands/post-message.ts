import { linkAttachments } from '../../attachments/commands/link-attachments.ts';
import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { canPostInternalNote, canPostMessage, type PolicyRequest } from '../core/policies.ts';
import { insertMessage } from '../queries.ts';
import { findVisibleRequestForUpdate } from '../visibility.ts';

export type PostMessageInput = {
  kind: 'thread' | 'internal_note' | 'question' | 'answer';
  body: string;
  attachmentIds: string[];
  answersMessageId: string | null;
};

/**
 * Posts a thread message or an internal note (FR-5.4, FR-5.8) and returns the message ID; the route
 * answers with `getMessage`. `question` and `answer` are 403 until phase 4 builds them.
 *
 * The checks run in the order that tells the caller the truth: 404 if they cannot see the request,
 * 409 if it is closed or rejected (nobody may post, whoever asks), 403 from the policy of the kind,
 * then 422 for the body and the answered message. The author's own unlinked uploads are linked in
 * the same transaction, so a refused upload leaves no message. The audit event holds the kind and the
 * message ID, never the body (ADR 0005). Nobody is notified: no rule of this phase says a
 * thread message or a note notifies anyone.
 */
export async function postMessage(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  requestId: string,
  input: PostMessageInput,
): Promise<string> {
  return db.transaction().execute(async (tx) => {
    const request = await findVisibleRequestForUpdate(tx, actor, requestId);
    // Read after the lock, so a message that waited for another action is never stamped before it.
    const at = now();
    if (!request) throw new Refusal('not_found', 'not_found');
    if (request.state !== 'waiting_triage' && request.state !== 'open')
      throw new Refusal('conflict', 'invalid_transition');

    const policyRequest: PolicyRequest = {
      handlerId: request.handler_id,
      requesterId: request.requester_id,
      stageKey: request.stage_key,
      state: request.state,
    };
    const { kind } = input;
    if (kind !== 'thread' && kind !== 'internal_note') throw new Refusal('forbidden', 'forbidden');
    const allowed = kind === 'thread' ? canPostMessage : canPostInternalNote;
    if (!allowed(actor, policyRequest)) throw new Refusal('forbidden', 'forbidden');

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
    return messageId;
  });
}
