import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { findManagerOfStamp } from '../../legal-team/section-membership.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { canEndCourtWait, type PolicyRequest } from '../core/policies.ts';
import { endCourtPause, findOpenPause } from '../queries.ts';
import { findVisibleRequestForUpdate } from '../visibility.ts';

/**
 * The handler resumes the clock after the court (FR-5.7): the open court pause ends at this
 * instant, so the deadline moves later by the working time spent waiting. Returns nothing; the
 * route answers with `getRequestDetail`.
 *
 * The checks run in the order that tells the caller the truth: 404 if they cannot see the
 * request, 409 if it is not open, 403 from the policy, then 409 if no court pause is open (no
 * pause at all, or a question instead: only the requester's answer ends that). The 403 is asked
 * with a court pause standing in and ignores the real one, so someone who may not resume never
 * learns whether the request waits on the court.
 */
export async function endCourtWait(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  requestId: string,
): Promise<void> {
  await db.transaction().execute(async (tx) => {
    // Why the lock: the check ("a court pause is open") and the write (end it) must not
    // interleave with a second resume or a close, so the loser reads the ended pause and is
    // refused 409 instead of ending it again at a later instant.
    const request = await findVisibleRequestForUpdate(tx, actor, requestId);
    // Read after the lock, so a resume that queued behind another action is never stamped before it.
    const at = now();
    if (!request) throw new Refusal('not_found', 'not_found');
    if (request.state !== 'open') throw new Refusal('conflict', 'invalid_transition');

    const facts: PolicyRequest = {
      handlerId: request.handler_id,
      requesterId: request.requester_id,
      sectionManagerId: await findManagerOfStamp(tx, actor.tenantId, request.section_id),
      stageKey: request.stage_key,
      state: request.state,
      serviceType: request.service_type,
      openPause: { kind: 'court' },
    };
    if (!canEndCourtWait(actor, facts)) throw new Refusal('forbidden', 'forbidden');

    const pause = await findOpenPause(tx, actor.tenantId, request.id);
    if (pause?.kind !== 'court') throw new Refusal('conflict', 'invalid_transition');

    await endCourtPause(tx, { tenantId: actor.tenantId, requestId: request.id, endedAt: at });
    await recordAuditEvent(
      { db: tx, now: fixedNow(at) },
      {
        action: 'request.court_wait_ended',
        targetType: 'request',
        targetId: request.id,
        actorId: actor.userId,
        tenantId: actor.tenantId,
        data: {},
      },
    );
  });
}
