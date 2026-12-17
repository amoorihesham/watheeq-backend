import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { findManagerOfStamp, findSectionStampFor } from '../../legal-team/section-membership.ts';
import { notifyUser } from '../../notifications/commands/notify-user.ts';
import { getWorkingCalendar } from '../../organization/working-calendar.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { hasReached } from '../core/escalation-rule.ts';
import { canReassign } from '../core/policies.ts';
import { isEligibleHandler } from '../handler-eligibility.ts';
import { findPausesByRequest, insertEscalation, updateRequestHandler } from '../queries.ts';
import { findVisibleRequestForUpdate, visibleRequests } from '../visibility.ts';
import { notifyNewApprovers, snapshotApprovers } from './notify-approver.ts';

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
 * The locks follow codebase.md section 7, users before requests: the GC handover holds the
 * appointee's user row and waits for the old GC's requests, so a reassign that locked the request
 * and then waited for that row would be a circle (a deadlock). The transaction judges once on an
 * unlocked read, which takes the new handler's user row `FOR SHARE` (held to the end), then locks
 * the request and judges everything again on the locked row. The lock still makes the old
 * handler's access end at one exact point: a move by the old handler queued behind this
 * transaction waits, then Postgres re-checks the visibility filter against the committed row,
 * finds the request is no longer theirs, and the move answers 404.
 *
 * The checks run in the order that tells the caller the truth: 404 if they cannot see it,
 * 409 if it is not open, 403 if they may not reassign, and only then the handler: 422
 * `invalid_value` when the request is already theirs, else 422 `handler_not_eligible` (the shared
 * rule of accept, so never the requester). The handler comes after the policy so
 * someone who may not reassign cannot learn which user IDs may work requests.
 *
 * The request takes the new handler's section at that moment, or none (Q3); the old one does not
 * follow it. The request, the audit event, and the two in-app notifications (no email, FR-4.11) commit
 * together at one instant, read once after the lock. A request in Approval whose approver changes
 * with its new stamp tells the new approver once, in the same transaction (Q5 (b)).
 *
 * Past 70% of the SLA the new handler also gets one `sla_at_risk` (FR-6.6), because they now own
 * work that is nearly late and the previous handler's alert went to the previous handler. Two
 * facts are kept apart. The escalations row is the level's receipt: it is recorded here when
 * missing (ON CONFLICT DO NOTHING, shared with the sweep) so the sweep never fires the level
 * again, and a level already recorded is never rewritten. The alert is for a person, so it is
 * sent whenever the request is at or past 70%, whether this call or an earlier pass wrote the
 * receipt. Only `sla_at_risk` is touched: a breach level is the sweep's, never refired here.
 */
export async function reassignRequest(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  requestId: string,
  input: ReassignInput,
): Promise<void> {
  await db.transaction().execute(async (tx) => {
    /** The refusals, in the contract's order, for a read of the request, locked or not. */
    const judge = async (
      request: Awaited<ReturnType<typeof findVisibleRequestForUpdate>>,
      at: Date,
    ) => {
      if (!request) throw new Refusal('not_found', 'not_found');
      if (request.state !== 'open') throw new Refusal('conflict', 'invalid_transition');

      const policyRequest = {
        requesterId: request.requester_id,
        sectionManagerId: await findManagerOfStamp(tx, actor.tenantId, request.section_id),
        handlerId: request.handler_id,
        state: request.state,
        stageKey: request.stage_key,
      };
      if (!canReassign(actor, policyRequest)) throw new Refusal('forbidden', 'forbidden');

      // An open request always has a handler (migration 0011), so this is a defect, not a refusal.
      if (request.handler_id === null) throw new Error(`Open request ${request.id} has no handler`);
      // Before the eligibility read, which waits for the new handler's user row `FOR SHARE`: the
      // removal of that handler's role holds the user row and waits for their work, so the answer
      // for a request already theirs must not depend on it. Nothing here reads the user. A
      // requester who handles their own request (Q8) still gets `handler_not_eligible` below,
      // because the eligibility rule refuses them before any read.
      if (input.handlerId === request.handler_id && input.handlerId !== request.requester_id)
        throw new Refusal('invalid', 'validation_failed', {
          errors: [{ field: 'handlerId', code: 'invalid_value' }],
        });

      if (!(await isEligibleHandler(tx, actor.tenantId, input.handlerId, request.requester_id, at)))
        throw new Refusal('invalid', 'validation_failed', {
          errors: [{ field: 'handlerId', code: 'handler_not_eligible' }],
        });
    };

    // Without a lock: the handler's user row is locked here, before the request (section 7). A
    // second pass on the locked row follows; its eligibility read finds the row already held.
    await judge(
      await visibleRequests(tx, actor)
        .where('requests.id', '=', requestId)
        .selectAll('requests')
        .executeTakeFirst(),
      now(),
    );
    const request = await findVisibleRequestForUpdate(tx, actor, requestId);
    // Read after the lock, so a reassign that waited for another command is never stamped before it.
    const at = now();
    await judge(request, at);
    if (!request) throw new Refusal('not_found', 'not_found');
    const fromHandlerId = request.handler_id;
    if (fromHandlerId === null) throw new Error(`Open request ${request.id} has no handler`);

    // The request takes the new handler's section now, after the eligibility read that holds their
    // user row (Q3); an investigation takes none.
    const sectionId = await findSectionStampFor(
      tx,
      actor.tenantId,
      input.handlerId,
      request.service_type,
    );
    // A request in Approval may change approver with its handler and stamp (Q5 (b)).
    const approversBefore =
      request.stage_key === 'approval'
        ? await snapshotApprovers(tx, { tenantId: actor.tenantId, at, requestIds: [request.id] })
        : null;
    await updateRequestHandler(tx, actor.tenantId, request.id, input.handlerId, sectionId);
    if (approversBefore) {
      await notifyNewApprovers(tx, {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        at,
        before: approversBefore,
      });
    }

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

    const tell = (userId: string, kind: 'assigned' | 'unassigned' | 'sla_at_risk') =>
      notifyUser(
        { db: tx, now: fixedNow(at) },
        { tenantId: actor.tenantId, userId, kind, requestId: request.id },
      );
    await tell(input.handlerId, 'assigned');
    await tell(fromHandlerId, 'unassigned');

    // The pauses and calendar are read as committed under the lock, like the sweep reads them.
    const pauses = await findPausesByRequest(tx, actor.tenantId, [request.id]);
    // Nothing is passed as fired: "at or past 70%" is a fact of the clock, not of the receipt.
    const reachedAtRisk = hasReached(
      'sla_at_risk',
      {
        state: request.state,
        submittedAt: request.submitted_at,
        noticeMinutes: request.notice_minutes,
        acceptedAt: request.accepted_at,
        slaMinutes: request.sla_minutes,
        pauses: pauses.get(request.id) ?? [],
      },
      await getWorkingCalendar(tx, actor.tenantId),
      at,
    );
    // A to B and back to A past 70% alerts A again by design: "the new handler gets one" is per reassignment.
    if (reachedAtRisk) {
      // The result is ignored on purpose: the alert does not depend on who wrote the receipt.
      await insertEscalation(tx, {
        tenantId: actor.tenantId,
        requestId: request.id,
        level: 'sla_at_risk',
        at,
      });
      await tell(input.handlerId, 'sla_at_risk');
    }
  });
}
