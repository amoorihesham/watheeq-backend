import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import { issueInvitation } from '../../auth/commands/prepare-requester.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { findManagerOfStamp } from '../../legal-team/section-membership.ts';
import { notifyUser } from '../../notifications/commands/notify-user.ts';
import { queueEmail } from '../../notifications/commands/queue-email.ts';
import type { Db } from '../../platform/db/db.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { canChangeRequester } from '../core/policies.ts';
import { findOrPrepareRequester } from '../find-or-prepare-requester.ts';
import { findUserEmailUnlocked, updateRequestRequester } from '../queries.ts';
import { findVisibleRequestForUpdate, visibleRequests } from '../visibility.ts';
import { takeLookupSlot } from './take-lookup-slot.ts';

export type ChangeRequesterInput = {
  email: string;
  name: string | null;
};

/** The contract's order: 404, then 409 (the state), then 403 (the permission). */
async function judge(
  db: Db,
  actor: Actor,
  request: Awaited<ReturnType<typeof findVisibleRequestForUpdate>>,
): Promise<void> {
  if (!request) throw new Refusal('not_found', 'not_found');
  if (request.state !== 'waiting_triage' && request.state !== 'open')
    throw new Refusal('conflict', 'invalid_transition');
  const allowed = canChangeRequester(actor, {
    requesterId: request.requester_id,
    sectionManagerId: await findManagerOfStamp(db, actor.tenantId, request.section_id),
    handlerId: request.handler_id,
    state: request.state,
    stageKey: request.stage_key,
  });
  if (!allowed) throw new Refusal('forbidden', 'forbidden');
}

/**
 * The GC moves a request to another requester (FR-8.8), for a requester who left or changed jobs.
 * Only `requester_id` changes: the request keeps its state, clock, handler, messages, and any open
 * question, which the new requester now answers. The old requester reads 404 from then on, as for
 * any request that is not theirs.
 *
 * Refusals come in the contract's order: 404, 409, 403 (judged on a read first, so the count below
 * is only spent by a caller who got past them), then 429, then 422. The call counts one unit of the
 * lookup budget (`takeLookupSlot`, its own transaction, committed first) because a 422 on `email`
 * says whether an account exists, as the lookup does.
 *
 * One transaction then locks the request `FOR NO KEY UPDATE` and judges 404, 409, 403 again on the
 * locked row. The lock comes first, before the new requester's user row is read `FOR SHARE`
 * (codebase.md section 7: the request-first order `reassignRequest` also takes), so a reassign
 * making that person the handler either commits first, and this call reads the new handler and
 * refuses, or waits, and its own eligibility check then sees this person as the requester. The new
 * person is judged by `findOrPrepareRequester`, the rule of `POST /requests`; the request's
 * handler is refused as `requester_not_eligible` and the current requester as `invalid_value`.
 * A prepared account gets a fresh invitation, carried by the one `requester_changed` email.
 */
export async function changeRequester(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  requestId: string,
  input: ChangeRequesterInput,
): Promise<void> {
  await judge(
    db,
    actor,
    await visibleRequests(db, actor)
      .where('requests.id', '=', requestId)
      .selectAll('requests')
      .executeTakeFirst(),
  );
  await takeLookupSlot({ db }, actor, now());

  await db.transaction().execute(async (tx) => {
    const request = await findVisibleRequestForUpdate(tx, actor, requestId);
    // Read after the lock, so a change that waited for another command is never stamped before it.
    const at = now();
    await judge(tx, actor, request);
    if (!request) throw new Refusal('not_found', 'not_found');

    // Before `findOrPrepareRequester`, which reads the new person's user row `FOR SHARE`: if that
    // is the request's own handler, a deactivation, a role removal, or a handover holds the row
    // and waits for this request, so reading it while holding the request is a circle (a
    // deadlock). The unlocked read of the handler's email refuses first, as `reassignRequest` does.
    if (request.handler_id !== null) {
      const handlerEmail = await findUserEmailUnlocked(tx, actor.tenantId, request.handler_id);
      if (handlerEmail !== null && handlerEmail.toLowerCase() === input.email.toLowerCase())
        throw new Refusal('invalid', 'validation_failed', {
          errors: [{ field: 'email', code: 'requester_not_eligible' }],
        });
    }

    const next = await findOrPrepareRequester(tx, at, actor, input, [], '');
    if (next.userId === request.requester_id)
      throw new Refusal('invalid', 'validation_failed', {
        errors: [{ field: 'email', code: 'invalid_value' }],
      });
    if (next.userId === request.handler_id)
      throw new Refusal('invalid', 'validation_failed', {
        errors: [{ field: 'email', code: 'requester_not_eligible' }],
      });

    const invite =
      next.status === 'prepared'
        ? await issueInvitation(
            { db: tx, now: fixedNow(at) },
            { tenantId: actor.tenantId, userId: next.userId },
          )
        : null;
    await updateRequestRequester(tx, actor.tenantId, request.id, next.userId);
    await recordAuditEvent(
      { db: tx, now: fixedNow(at) },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        action: 'request.requester_changed',
        targetType: 'request',
        targetId: request.id,
        data: { fromRequesterId: request.requester_id, toRequesterId: next.userId },
      },
    );
    await notifyUser(
      { db: tx, now: fixedNow(at) },
      {
        tenantId: actor.tenantId,
        userId: next.userId,
        kind: 'requester_changed',
        requestId: request.id,
      },
    );
    // The invite link for a prepared account; the request page for any other, or when a later
    // logging already replaced this call's invitation.
    await queueEmail(
      { db: tx, now: fixedNow(at) },
      {
        tenantId: actor.tenantId,
        userId: next.userId,
        template: 'requester_changed',
        requestId: request.id,
        linkPath: invite === null ? `/requests/${request.id}` : `/accept-invite?token=${invite}`,
      },
    );
  });
}
