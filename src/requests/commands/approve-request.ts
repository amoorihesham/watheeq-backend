import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { queueEmail } from '../../notifications/commands/queue-email.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { canApprove, type PolicyRequest } from '../core/policies.ts';
import { updateRequestClosed } from '../queries.ts';
import { findVisibleRequestForUpdate } from '../visibility.ts';

/**
 * The GC approves a request in Approval (FR-5.9): it closes as `completed` and the requester gets
 * the `request_closed` email. The GC may approve a request they handle or filed themselves (FR-5.11);
 * the audit event then says `selfApproval: true`, so the record shows it without blocking it.
 * Approving writes `request.approved` only, never a second `request.closed`. Returns nothing;
 * the route answers with `getRequestDetail`.
 *
 * The row lock comes first, so an approve racing another approve (or a close or a move) runs after
 * it and is judged against what it left: the loser sees a request that is no longer in Approval
 * (409 `not_in_approval`), never two approvals.
 *
 * The checks run in the order that tells the caller the truth: 404 if they cannot see it, 403 if
 * they lack the permission, and only then 409 if the request is not in Approval. A caller who may
 * never approve is told that, not told about the stage.
 */
export async function approveRequest(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  requestId: string,
): Promise<void> {
  await db.transaction().execute(async (tx) => {
    const request = await findVisibleRequestForUpdate(tx, actor, requestId);
    // Read after the lock, so an approve that waited for another action is never stamped before it.
    const at = now();
    if (!request) throw new Refusal('not_found', 'not_found');

    const requestPolicy: PolicyRequest = {
      handlerId: request.handler_id,
      requesterId: request.requester_id,
      stageKey: request.stage_key,
      state: request.state,
    };
    // The same policy asked about a request that is in Approval: false means this caller may
    // never approve, whatever the stage, so the answer is 403 and the stage rule stays in the policy.
    if (!canApprove(actor, { ...requestPolicy, state: 'open', stageKey: 'approval' }))
      throw new Refusal('forbidden', 'forbidden');
    if (!canApprove(actor, requestPolicy)) throw new Refusal('conflict', 'not_in_approval');

    await updateRequestClosed(tx, actor.tenantId, request.id, {
      outcome: 'completed',
      closedAt: at,
    });

    await recordAuditEvent(
      { db: tx, now: fixedNow(at) },
      {
        action: 'request.approved',
        targetType: 'request',
        targetId: request.id,
        actorId: actor.userId,
        tenantId: actor.tenantId,
        data: {
          selfApproval:
            request.handler_id === actor.userId || request.requester_id === actor.userId,
        },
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
