import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { findManagerOfStamp } from '../../legal-team/section-membership.ts';
import { notifyUser } from '../../notifications/commands/notify-user.ts';
import { fixedNow } from '../../platform/time/now.ts';
import {
  hasApprovalRight,
  inApproval,
  isSelfApproval,
  type RequestFacts,
} from '../core/policies.ts';
import { definitionOf } from '../core/service-types.ts';
import { sendBackTarget } from '../core/stage-rules.ts';
import { insertMessage, updateRequestStage } from '../queries.ts';
import { findVisibleRequestForUpdate } from '../visibility.ts';

export type SendBackInput = {
  reason: string;
};

/**
 * The GC, or the manager of the request's stored section, returns a request in Approval to the stage just before it (FR-5.9), with a required
 * reason that only legal reads. Returns nothing; the route answers with `getRequestDetail`.
 *
 * The reason is kept as an internal note by the approver, marked with the two stage keys, because
 * the record of changes holds no free text (ADR 0005, Q3). The audit event holds the note's ID.
 * The handler gets an in-app `request_sent_back` notification and no email: the requester is told
 * nothing here, since the handler explains what they need in the thread.
 *
 * The stage, the note, the audit event, and the notification are written in one transaction, so a
 * failure at any step leaves none of them. The row lock comes first, so a send-back racing an
 * approve (or another send-back) runs after it and is judged against what it left: the loser
 * sees a request that is no longer in Approval (409 `not_in_approval`).
 *
 * The checks run in the one order of every command: 404 if they cannot see it, 409 if the request
 * is not in Approval, 403 if they lack the right, 409 `self_approval` for a section manager on a request they handle or
 * filed, and only then 422 for a reason of only
 * spaces (docs/codebase.md section 5). A missing, empty, or too long reason never gets here: the
 * schema refuses it 422 first, before the 404 check.
 */
export async function sendBackRequest(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  requestId: string,
  input: SendBackInput,
): Promise<void> {
  await db.transaction().execute(async (tx) => {
    const request = await findVisibleRequestForUpdate(tx, actor, requestId);
    // Read after the lock, so a send-back that waited for another action is never stamped before it.
    const at = now();
    if (!request) throw new Refusal('not_found', 'not_found');

    const requestPolicy: RequestFacts = {
      handlerId: request.handler_id,
      requesterId: request.requester_id,
      sectionManagerId: await findManagerOfStamp(tx, actor.tenantId, request.section_id),
      stageKey: request.stage_key,
      state: request.state,
    };
    if (!inApproval(requestPolicy)) throw new Refusal('conflict', 'not_in_approval');
    if (!hasApprovalRight(actor, requestPolicy)) throw new Refusal('forbidden', 'forbidden');
    if (isSelfApproval(actor, requestPolicy)) throw new Refusal('conflict', 'self_approval');

    // The schema refuses a missing or empty reason; this catches one made only of spaces.
    const reason = input.reason.trim();
    if (reason === '')
      throw new Refusal('invalid', 'validation_failed', {
        errors: [{ field: 'reason', code: 'required' }],
      });

    // A request in Approval has a definition with an Approval stage after another one, so a
    // missing target is a broken definition, a defect and not a refusal.
    const toStageKey = sendBackTarget(
      definitionOf(request.service_type, request.definition_version),
    );
    if (toStageKey === null)
      throw new Error(`${request.service_type} has no stage before Approval`);

    // Only an accepted request reaches Approval, so a missing handler is a defect, found before any write.
    const handlerId = request.handler_id;
    if (handlerId === null) throw new Error('A request in Approval has no handler');

    await updateRequestStage(tx, actor.tenantId, request.id, toStageKey);

    const messageId = await insertMessage(tx, {
      tenantId: actor.tenantId,
      requestId: request.id,
      authorId: actor.userId,
      kind: 'internal_note',
      body: reason,
      createdAt: at,
      sendBack: { fromStageKey: request.stage_key, toStageKey },
    });

    await recordAuditEvent(
      { db: tx, now: fixedNow(at) },
      {
        action: 'request.sent_back',
        targetType: 'request',
        targetId: request.id,
        actorId: actor.userId,
        tenantId: actor.tenantId,
        data: { fromStageKey: request.stage_key, toStageKey, messageId },
      },
    );

    await notifyUser(
      { db: tx, now: fixedNow(at) },
      {
        tenantId: actor.tenantId,
        userId: handlerId,
        kind: 'request_sent_back',
        requestId: request.id,
      },
    );
  });
}
