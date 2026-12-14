import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { findManagerOfStamp } from '../../legal-team/section-membership.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { canWithdraw, type RequestFacts } from '../core/policies.ts';
import { endOpenPause, updateRequestClosed } from '../queries.ts';
import { findVisibleRequestForUpdate } from '../visibility.ts';

/**
 * The requester withdraws their own request (FR-2.10) while it waits for triage or from any open
 * stage. It closes with the outcome `withdrawn`; a request withdrawn in triage keeps no handler
 * and no acceptance time, because it was never accepted. No email: they are told about their own
 * action by the reply, and nobody else is notified this phase. Returns nothing; the route answers
 * with `getRequestDetail`.
 *
 * The row lock comes first, so a withdraw racing another withdraw, a move, or a triage decision
 * runs after it and is judged against what it left: one wins, the other sees a request that
 * is closed (409) and writes nothing.
 *
 * The checks run in the order that tells the caller the truth: 404 if they cannot see it, 409 if
 * the request is closed or rejected (nobody's to withdraw, whoever asks), then 403 if they are
 * not its requester. The request and the audit event commit together at one instant.
 */
export async function withdrawRequest(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  requestId: string,
): Promise<void> {
  await db.transaction().execute(async (tx) => {
    const request = await findVisibleRequestForUpdate(tx, actor, requestId);
    // Read after the lock, so a withdraw that waited for another action is never stamped before it.
    const at = now();
    if (!request) throw new Refusal('not_found', 'not_found');
    if (request.state !== 'waiting_triage' && request.state !== 'open')
      throw new Refusal('conflict', 'invalid_transition');

    const requestPolicy: RequestFacts = {
      handlerId: request.handler_id,
      requesterId: request.requester_id,
      sectionManagerId: await findManagerOfStamp(tx, actor.tenantId, request.section_id),
      stageKey: request.stage_key,
      state: request.state,
    };
    if (!canWithdraw(actor, requestPolicy)) throw new Refusal('forbidden', 'forbidden');

    await updateRequestClosed(tx, actor.tenantId, request.id, {
      outcome: 'withdrawn',
      closedAt: at,
    });
    await endOpenPause(tx, { tenantId: actor.tenantId, requestId: request.id, endedAt: at });

    await recordAuditEvent(
      { db: tx, now: fixedNow(at) },
      {
        action: 'request.withdrawn',
        targetType: 'request',
        targetId: request.id,
        actorId: actor.userId,
        tenantId: actor.tenantId,
        data: {},
      },
    );
  });
}
