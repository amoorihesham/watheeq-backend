import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { findManagerOfStamp } from '../../legal-team/section-membership.ts';
import { queueEmail } from '../../notifications/commands/queue-email.ts';
import { fixedNow } from '../../platform/time/now.ts';
import {
  hasApprovalRight,
  inApproval,
  isSelfApproval,
  type RequestFacts,
} from '../core/policies.ts';
import { endOpenPause, updateRequestClosed } from '../queries.ts';
import { findVisibleRequestForUpdate } from '../visibility.ts';

/**
 * The GC, or the manager of the request's stored section, approves a request in Approval (FR-5.9): it closes as `completed` and the requester gets
 * the `request_closed` email. The GC may approve a request they handle or filed themselves (FR-5.11);
 * the audit event then says `selfApproval: true`, so the record shows it without blocking it.
 * Approving writes `request.approved` only, never a second `request.closed`. Returns nothing;
 * the route answers with `getRequestDetail`.
 *
 * The row lock comes first, so an approve racing another approve (or a close or a move) runs after
 * it and is judged against what it left: the loser sees a request that is no longer in Approval
 * (409 `not_in_approval`), never two approvals.
 *
 * The checks run in the one order of every command: 404 if they cannot see it, 409 if the request
 * is not in Approval, then 403 if they lack the right, then 409 `self_approval` for a section manager on a request they
 * handle or filed (docs/codebase.md section 5). The right comes from the request row this command
 * already locks, so no other lock is taken (phase 8 plan).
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

    await updateRequestClosed(tx, actor.tenantId, request.id, {
      outcome: 'completed',
      closedAt: at,
    });
    await endOpenPause(tx, { tenantId: actor.tenantId, requestId: request.id, endedAt: at });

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
