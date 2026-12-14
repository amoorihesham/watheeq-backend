import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { findManagerOfStamp, findSectionStampFor } from '../../legal-team/section-membership.ts';
import { notifyUser } from '../../notifications/commands/notify-user.ts';
import { queueEmail } from '../../notifications/commands/queue-email.ts';
import { slaMinutesFor } from '../../organization/sla-duration.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { canAccept } from '../core/policies.ts';
import { isEligibleHandler } from '../handler-eligibility.ts';
import { updateAcceptedRequest } from '../queries.ts';
import { findVisibleRequestForUpdate } from '../visibility.ts';

export type AcceptInput = {
  handlerId: string;
};

/**
 * The GC accepts a request in triage and assigns it in one step (FR-4.5): the request becomes
 * `open` at stage `assigned`, and its SLA clock starts (FR-4.6). The GC may assign to themselves
 * (FR-4.8), but never to the requester of the request, even when that is themselves. The
 * requester gets the `request_accepted` email and the handler an `assigned` notification. Returns nothing; the route answers with `getRequestDetail` (codebase.md section 2).
 *
 * The row lock comes first, so two GCs accepting at once run one after the other: the second
 * waits, then reads the request as the first left it and is refused 409 `not_in_triage`,
 * instead of overwriting the first one's handler (lost update).
 *
 * The checks then run in the order that tells the caller the truth: 404 if they cannot see it,
 * 409 if it left triage, 403 if they may not triage, and only then 422 `handler_not_eligible`
 * (not an eligible user, or the requester of this request). The handler is checked after the
 * policy so that someone who may not accept cannot use this endpoint to learn which user IDs may
 * work requests.
 *
 * The request takes its handler's section now (Q3): the stamp that decides every section rule
 * afterwards, null for a section-less handler and for an investigation. Moving the handler to
 * another section later does not move the request.
 *
 * `sla_minutes` is copied now from the policy for the confirmed type and priority, which a
 * triage edit may have changed, so a later policy change never moves this deadline (FR-1.5).
 *
 * Everything happens in one transaction at one instant: the request, the audit event, the
 * notification, and the email commit together or not at all, and every row carries the same
 * time, read once right after the row lock is taken.
 */
export async function acceptRequest(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  requestId: string,
  input: AcceptInput,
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
    if (!canAccept(actor, policyRequest)) throw new Refusal('forbidden', 'forbidden');

    // A requester never handles their own request, even a GC or lawyer who filed it (D1, phase 3).
    if (!(await isEligibleHandler(tx, actor.tenantId, input.handlerId, request.requester_id, at)))
      throw new Refusal('invalid', 'validation_failed', {
        errors: [{ field: 'handlerId', code: 'handler_not_eligible' }],
      });

    const slaMinutes = await slaMinutesFor(
      tx,
      actor.tenantId,
      request.service_type,
      request.confirmed_priority,
    );

    // After the eligibility read, which holds the handler's user row `FOR SHARE`: a role removal or
    // an appointment of the handler that came first is seen here, so the stamp is never stale.
    const sectionId = await findSectionStampFor(
      tx,
      actor.tenantId,
      input.handlerId,
      request.service_type,
    );

    await updateAcceptedRequest(tx, actor.tenantId, request.id, {
      handlerId: input.handlerId,
      sectionId,
      acceptedAt: at,
      slaMinutes: slaMinutes,
      state: 'open',
      stageKey: 'assigned',
    });

    await recordAuditEvent(
      { db: tx, now: fixedNow(at) },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        action: 'request.accepted',
        targetType: 'request',
        targetId: request.id,
        data: { handlerId: input.handlerId, slaMinutes: slaMinutes },
      },
    );

    await notifyUser(
      { db: tx, now: fixedNow(at) },
      {
        userId: input.handlerId,
        tenantId: actor.tenantId,
        kind: 'assigned',
        requestId: request.id,
      },
    );
    await queueEmail(
      { db: tx, now: fixedNow(at) },
      {
        requestId: request.id,
        tenantId: actor.tenantId,
        userId: request.requester_id,
        linkPath: `/requests/${request.id}`,
        template: 'request_accepted',
      },
    );
  });
}
