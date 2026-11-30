import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { notifyUser } from '../../notifications/commands/notify-user.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { canReassign } from '../core/policies.ts';
import { isEligibleHandler } from '../handler-eligibility.ts';
import { updateRequestHandler } from '../queries.ts';
import { findVisibleRequestForUpdate } from '../visibility.ts';

export type ReassignInput = {
  handlerId: string;
};

/**
 * The GC moves an open request to another handler (FR-4.9). Only `handler_id` changes. The
 * deadline is computed from `accepted_at`, `sla_minutes`, and the pauses, so a reassign keeps the
 * clock by never touching them; an open question stays open and its answer then notifies the new
 * handler, because the answer reads `handler_id` when it happens. Returns nothing; the route
 * answers with `getRequestDetail` (codebase.md section 2).
 *
 * The row lock comes first, and that is what makes the old handler's access end at one exact
 * point: a move by the old handler queued behind this transaction waits, then Postgres re-checks
 * the visibility filter against the committed row, finds the request is no longer theirs, and
 * the move answers 404 instead of running as a handler who no longer holds the request.
 *
 * The checks then run in the order that tells the caller the truth: 404 if they cannot see it,
 * 409 if it is not open, 403 if they may not reassign, and only then the handler: 422
 * `handler_not_eligible` (the shared rule of accept, so never the requester), then 422
 * `invalid_value` when the request is already theirs. The handler comes after the policy so
 * someone who may not reassign cannot learn which user IDs may work requests.
 *
 * The request, the audit event, and the two in-app notifications (no email, FR-4.11) commit
 * together at one instant, read once after the lock.
 */
export async function reassignRequest(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  requestId: string,
  input: ReassignInput,
): Promise<void> {
  await db.transaction().execute(async (tx) => {
    const request = await findVisibleRequestForUpdate(tx, actor, requestId);
    // Read after the lock, so a reassign that waited for another command is never stamped before it.
    const at = now();
    if (!request) throw new Refusal('not_found', 'not_found');
    if (request.state !== 'open') throw new Refusal('conflict', 'invalid_transition');

    const policyRequest = {
      requesterId: request.requester_id,
      handlerId: request.handler_id,
      state: request.state,
      stageKey: request.stage_key,
    };
    if (!canReassign(actor, policyRequest)) throw new Refusal('forbidden', 'forbidden');

    if (!(await isEligibleHandler(tx, actor.tenantId, input.handlerId, request.requester_id, at)))
      throw new Refusal('invalid', 'validation_failed', {
        errors: [{ field: 'handlerId', code: 'handler_not_eligible' }],
      });

    const fromHandlerId = request.handler_id;
    // An open request always has a handler (migration 0011), so this is a defect, not a refusal.
    if (fromHandlerId === null) throw new Error(`Open request ${request.id} has no handler`);
    if (input.handlerId === fromHandlerId)
      throw new Refusal('invalid', 'validation_failed', {
        errors: [{ field: 'handlerId', code: 'invalid_value' }],
      });

    await updateRequestHandler(tx, actor.tenantId, request.id, input.handlerId);

    await recordAuditEvent(
      { db: tx, now: fixedNow(at) },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        action: 'request.reassigned',
        targetType: 'request',
        targetId: request.id,
        data: { fromHandlerId, toHandlerId: input.handlerId },
      },
    );

    const tell = (userId: string, kind: 'assigned' | 'unassigned') =>
      notifyUser(
        { db: tx, now: fixedNow(at) },
        { tenantId: actor.tenantId, userId, kind, requestId: request.id },
      );
    await tell(input.handlerId, 'assigned');
    await tell(fromHandlerId, 'unassigned');
  });
}
