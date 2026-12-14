import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { findManagerOfStamp } from '../../legal-team/section-membership.ts';
import { notifyUser } from '../../notifications/commands/notify-user.ts';
import { queueEmail } from '../../notifications/commands/queue-email.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { approverOf, canMove, type RequestFacts } from '../core/policies.ts';
import { definitionOf } from '../core/service-types.ts';
import { checkMove } from '../core/stage-rules.ts';
import { findTenantGcId, updateRequestStage } from '../queries.ts';
import { findVisibleRequestForUpdate } from '../visibility.ts';

export type MoveStageInput = {
  toStageKey: string;
};

/**
 * The handler moves an open request to another stage (FR-5.1, FR-5.2): forward one step or past
 * optional stages only, or back to any earlier stage except New. Returns nothing; the route
 * answers with `getRequestDetail` (codebase.md section 2).
 *
 * The row lock comes first, so two moves at once run one after the other: the second waits, then
 * is judged against the stage the first left, instead of both judging the old stage and both
 * succeeding.
 *
 * The checks then run in the order that tells the caller the truth: 404 if they cannot see it,
 * 409 if the request is not open, 403 if they may not move it, and only then the stage rules
 * (422 for a key that is no stage, 409 for a stage that cannot be reached from here). The state
 * check comes before the policy because a request that is not open is nobody's to move, so the
 * answer does not depend on who asks.
 *
 * A move into Approval tells the approver (`approverOf`) in-app and by email, in the same
 * transaction, once per move, unless the approver is the person who moved it, so a send-back and a second move notify again (Q4).
 *
 * The request, the audit event, and the time all commit together, the time read once after the lock.
 */
export async function moveRequestStage(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  requestId: string,
  input: MoveStageInput,
): Promise<void> {
  await db.transaction().execute(async (tx) => {
    const request = await findVisibleRequestForUpdate(tx, actor, requestId);
    // Read after the lock, so a move that waited for another one is never stamped before it.
    const at = now();
    if (!request) throw new Refusal('not_found', 'not_found');
    if (request.state !== 'open') throw new Refusal('conflict', 'invalid_transition');
    // Approval is left only by approve or send-back, so like a closed request it is nobody's to
    // move; the policy hides the button there, and the contract's answer stays 409.
    if (request.stage_key === 'approval') throw new Refusal('conflict', 'invalid_transition');

    const requestPolicy: RequestFacts = {
      handlerId: request.handler_id,
      requesterId: request.requester_id,
      sectionManagerId: await findManagerOfStamp(tx, actor.tenantId, request.section_id),
      stageKey: request.stage_key,
      state: request.state,
    };

    if (!canMove(actor, requestPolicy)) throw new Refusal('forbidden', 'forbidden');

    const check = checkMove(
      definitionOf(request.service_type, request.definition_version),
      request.stage_key,
      input.toStageKey,
    );
    if (!check.ok) {
      if (check.reason === 'not_a_stage')
        throw new Refusal('invalid', 'validation_failed', {
          errors: [{ field: 'toStageKey', code: 'invalid_value' }],
        });

      throw new Refusal('conflict', 'invalid_transition');
    }

    await updateRequestStage(tx, actor.tenantId, request.id, input.toStageKey);

    await recordAuditEvent(
      { db: tx, now: fixedNow(at) },
      {
        action: 'request.moved',
        targetType: 'request',
        targetId: request.id,
        actorId: actor.userId,
        tenantId: actor.tenantId,
        data: { fromStageKey: request.stage_key, toStageKey: input.toStageKey },
      },
    );

    if (input.toStageKey === 'approval') {
      const approverId = approverOf(requestPolicy, await findTenantGcId(tx, actor.tenantId, at));
      // A tenant with no GC and no manager has nobody to tell, and the actor needs no message
      // about their own move (the GC handling the request); the move stands either way.
      if (approverId !== null && approverId !== actor.userId) {
        const write = { db: tx, now: fixedNow(at) };
        await notifyUser(write, {
          tenantId: actor.tenantId,
          userId: approverId,
          kind: 'approval_requested',
          requestId: request.id,
        });
        await queueEmail(write, {
          tenantId: actor.tenantId,
          userId: approverId,
          template: 'approval_requested',
          requestId: request.id,
          linkPath: `/requests/${request.id}`,
        });
      }
    }
  });
}
