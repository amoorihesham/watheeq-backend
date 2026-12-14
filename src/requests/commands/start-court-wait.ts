import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { findManagerOfStamp } from '../../legal-team/section-membership.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { isPastHearingDate } from '../core/hearing-date.ts';
import { canStartCourtWait, type PolicyRequest } from '../core/policies.ts';
import { findOpenPause, insertCourtPause, updateCourtPauseHearingDate } from '../queries.ts';
import { findVisibleRequestForUpdate } from '../visibility.ts';

export type CourtWaitInput = {
  nextHearingDate: string;
};

/**
 * The handler of a litigation_case stops the SLA clock until the court's next hearing (FR-5.7),
 * or, when the request already waits on the court, moves the hearing date on that open pause and
 * leaves its start and the clock alone (Q4). Returns nothing; the route answers with
 * `getRequestDetail`.
 *
 * The checks run in the order that tells the caller the truth: 404 if they cannot see the
 * request, 409 if it is not an open litigation_case (the request alone decides this, whoever
 * asks), 403 from the policy, 409 `already_paused` if a question is open, then 422 for a hearing
 * date before today in Riyadh. The 403 never looks at the pause, so someone who may not act
 * never learns that the request waits on anything.
 *
 * The audit event and the pause use the same instant, so the working time is split at one point.
 * Nobody is emailed or notified: no rule says they are.
 */
export async function startCourtWait(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  requestId: string,
  input: CourtWaitInput,
): Promise<void> {
  await db.transaction().execute(async (tx) => {
    // Why the lock: "no question is open" is read and the court pause is written, and a question
    // doing the same on the same request must not interleave. FOR NO KEY UPDATE makes them queue, so the
    // second reads what the first left and is refused 409. The partial unique index on open
    // pauses is only the backstop: without this lock the loser would die on it as a 500.
    const request = await findVisibleRequestForUpdate(tx, actor, requestId);
    // Read after the lock, so a wait that queued behind another action is never stamped before it.
    const at = now();
    if (!request) throw new Refusal('not_found', 'not_found');
    if (request.state !== 'open' || request.service_type !== 'litigation_case')
      throw new Refusal('conflict', 'invalid_transition');

    const facts: PolicyRequest = {
      handlerId: request.handler_id,
      requesterId: request.requester_id,
      sectionManagerId: await findManagerOfStamp(tx, actor.tenantId, request.section_id),
      stageKey: request.stage_key,
      state: request.state,
      serviceType: request.service_type,
      openPause: null,
    };
    if (!canStartCourtWait(actor, facts)) throw new Refusal('forbidden', 'forbidden');

    const pause = await findOpenPause(tx, actor.tenantId, request.id);
    if (pause?.kind === 'requester') throw new Refusal('conflict', 'already_paused');

    if (isPastHearingDate(input.nextHearingDate, at))
      throw new Refusal('invalid', 'validation_failed', {
        errors: [{ field: 'nextHearingDate', code: 'invalid_value' }],
      });

    const updating = pause?.kind === 'court';
    if (updating) {
      await updateCourtPauseHearingDate(tx, {
        tenantId: actor.tenantId,
        requestId: request.id,
        nextHearingDate: input.nextHearingDate,
      });
    } else {
      await insertCourtPause(tx, {
        tenantId: actor.tenantId,
        requestId: request.id,
        nextHearingDate: input.nextHearingDate,
        startedAt: at,
      });
    }
    await recordAuditEvent(
      { db: tx, now: fixedNow(at) },
      {
        action: updating ? 'request.court_wait_updated' : 'request.court_wait_started',
        targetType: 'request',
        targetId: request.id,
        actorId: actor.userId,
        tenantId: actor.tenantId,
        data: { nextHearingDate: input.nextHearingDate },
      },
    );
  });
}
