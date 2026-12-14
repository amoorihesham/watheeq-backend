import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { findManagerOfStamp } from '../../legal-team/section-membership.ts';
import { queueEmail } from '../../notifications/commands/queue-email.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { type CloseOutcome, canClose, type RequestFacts } from '../core/policies.ts';
import { definitionOf } from '../core/service-types.ts';
import { canCloseCompleted } from '../core/stage-rules.ts';
import { endOpenPause, updateRequestClosed } from '../queries.ts';
import { findVisibleRequestForUpdate } from '../visibility.ts';

export type CloseInput = {
  outcome: CloseOutcome;
};

/**
 * The handler closes an open request (FR-5.12) as `withdrawn` from any stage, or as `completed`
 * only where the type has no Approval and the request is at the last stage before Closed
 * (litigation_case at Enforcement); every other type ends through approve. The requester gets
 * the `request_closed` email. Returns nothing; the route answers with `getRequestDetail`.
 *
 * The row lock comes first, so a close racing another close or a move runs after it and is judged
 * against what it left: the loser sees a closed request (409) or a stage that no longer allows
 * `completed`, never both winning.
 *
 * The checks run in the order that tells the caller the truth: 404 if they cannot see it, 409 if
 * the request is not open, 403 if they may not close it, and only then 409 for a `completed`
 * the stage does not allow. The request, audit event, and email commit together at one instant.
 */
export async function closeRequest(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  requestId: string,
  input: CloseInput,
): Promise<void> {
  await db.transaction().execute(async (tx) => {
    const request = await findVisibleRequestForUpdate(tx, actor, requestId);
    // Read after the lock, so a close that waited for another action is never stamped before it.
    const at = now();
    if (!request) throw new Refusal('not_found', 'not_found');
    if (request.state !== 'open') throw new Refusal('conflict', 'invalid_transition');

    const requestPolicy: RequestFacts = {
      handlerId: request.handler_id,
      requesterId: request.requester_id,
      sectionManagerId: await findManagerOfStamp(tx, actor.tenantId, request.section_id),
      stageKey: request.stage_key,
      state: request.state,
    };
    if (!canClose(actor, requestPolicy)) throw new Refusal('forbidden', 'forbidden');

    if (
      input.outcome === 'completed' &&
      !canCloseCompleted(
        definitionOf(request.service_type, request.definition_version),
        request.stage_key,
      )
    )
      throw new Refusal('conflict', 'invalid_transition');

    await updateRequestClosed(tx, actor.tenantId, request.id, {
      outcome: input.outcome,
      closedAt: at,
    });
    await endOpenPause(tx, { tenantId: actor.tenantId, requestId: request.id, endedAt: at });

    await recordAuditEvent(
      { db: tx, now: fixedNow(at) },
      {
        action: 'request.closed',
        targetType: 'request',
        targetId: request.id,
        actorId: actor.userId,
        tenantId: actor.tenantId,
        data: { outcome: input.outcome },
      },
    );

    await queueEmail(
      { db: tx, now: fixedNow(at) },
      {
        requestId: request.id,
        tenantId: actor.tenantId,
        userId: request.requester_id,
        linkPath: `/requests/${request.id}`,
        template: 'request_closed',
      },
    );
  });
}
