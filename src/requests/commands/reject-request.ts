import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { findManagerOfStamp } from '../../legal-team/section-membership.ts';
import { queueEmail } from '../../notifications/commands/queue-email.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { canReject } from '../core/policies.ts';
import { updateRejectedRequest } from '../queries.ts';
import { findVisibleRequestForUpdate } from '../visibility.ts';

/** The `ReasonInput` body, already checked against the contract's schema (1 to 2000 characters). */
export type RejectInput = {
  reason: string;
};

/**
 * The GC rejects a request in triage with a reason the requester sees (FR-4.4). Rejection is
 * final: the request leaves every work queue, lists under `queue=rejected`, and shows no clock;
 * the requester submits a new request if needed. Returns nothing; the route answers with
 * `getRequestDetail` (codebase.md section 2).
 *
 * It has the shape of `acceptRequest`: the row lock first, so a reject racing an accept or
 * another reject runs second and is refused 409 `not_in_triage`; then 404, 409, 403, and only
 * then the reason, which is stored trimmed and refused as 422 `required` when it is only spaces,
 * as blank text is at submission.
 *
 * The requester gets the `request_rejected` email, which names only the reference and the event
 * (NFR-2); the reason stays on the request page. The audit event holds no reason either, since
 * the record of changes never holds free text (ADR 0005). The request, the event, and the email
 * commit together at one instant.
 */
export async function rejectRequest(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  requestId: string,
  input: RejectInput,
): Promise<void> {
  await db.transaction().execute(async (tx) => {
    const request = await findVisibleRequestForUpdate(tx, actor, requestId);
    // Read after the lock, so an action that waited for another one is never stamped before it.
    const at = now();
    if (!request) throw new Refusal('not_found', 'not_found');
    if (request.state !== 'waiting_triage') throw new Refusal('conflict', 'not_in_triage');
    const policyRequest = {
      requesterId: request.requester_id,
      sectionManagerId: await findManagerOfStamp(tx, actor.tenantId, request.section_id),
      handlerId: request.handler_id,
      state: request.state,
      stageKey: request.stage_key,
    };
    if (!canReject(actor, policyRequest)) throw new Refusal('forbidden', 'forbidden');

    const reason = input.reason.trim();
    if (reason === '') {
      throw new Refusal('invalid', 'validation_failed', {
        errors: [{ field: 'reason', code: 'required' }],
      });
    }

    await updateRejectedRequest(tx, actor.tenantId, request.id, { reason, rejectedAt: at });
    await recordAuditEvent(
      { db: tx, now: fixedNow(at) },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        action: 'request.rejected',
        targetType: 'request',
        targetId: request.id,
        data: {},
      },
    );
    await queueEmail(
      { db: tx, now: fixedNow(at) },
      {
        tenantId: actor.tenantId,
        userId: request.requester_id,
        template: 'request_rejected',
        requestId: request.id,
        linkPath: `/requests/${request.id}`,
      },
    );
  });
}
