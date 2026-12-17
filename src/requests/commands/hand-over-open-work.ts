import type { Transaction } from 'kysely';
import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Deps } from '../../deps.ts';
import { findManagerOfStamp } from '../../legal-team/section-membership.ts';
import { notifyUser } from '../../notifications/commands/notify-user.ts';
import { queueEmail } from '../../notifications/commands/queue-email.ts';
import { getWorkingCalendar } from '../../organization/working-calendar.ts';
import type { DB } from '../../platform/db/schema.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { lockLiveGcGrant } from '../../users/tenant-gc.ts';
import { hasReached } from '../core/escalation-rule.ts';
import { approverOf } from '../core/policies.ts';
import {
  findPausesByRequest,
  insertEscalation,
  lockOpenRequestsOfHandler,
  updateRequestHandler,
} from '../queries.ts';
import { tellApprover } from './notify-approver.ts';

/**
 * Moves every open request of `userId` to the tenant's GC, because the user can no longer work
 * requests (Q3). `requests` writes requests, so the role removal calls this instead of updating
 * them itself, and phase 9's deactivation will call it too. It runs in the caller's transaction
 * (the type refuses the pool), so the move commits or fails with the removal.
 *
 * Precondition, the lock order that keeps this deadlock-free against reassign and accept: the
 * caller already holds the user row `FOR NO KEY UPDATE` and has already deleted the grant. Then
 * the GC grant is locked `FOR KEY SHARE` (`lockLiveGcGrant`, so a GC handover in progress is
 * waited for and the work goes to the new GC), and only then the requests, in ID order. A reassign to this user takes the user row (`findAssignableUser`,
 * `FOR SHARE`) before it locks the request, so it either lands before the handover lists the
 * user's requests (and is moved with them) or sees the grant gone and refuses. An accept to this
 * user holds its request in triage and then waits on the user row, and cannot meet the handover,
 * which waits only for requests in state `open`.
 *
 * Only `handler_id` changes and the section stamp is cleared, since the GC is never in a section
 * (Q3), so every deadline keeps its value: the clock reads
 * `accepted_at`, `sla_minutes`, and the pauses. A request the GC filed moves too (Q8): the one
 * documented exception to "nobody handles their own request", and the GC then reassigns it.
 * Each move is a `request.reassigned` event by `actorId`, the admin who removed the role.
 *
 * Reassign's 70% rule applies per request: past 70% the GC gets one in-app `sla_at_risk` for it,
 * and the receipt row is written with ON CONFLICT DO NOTHING so the sweep never refires the
 * level. A request in Approval that waited for the section's manager tells the GC once
 * (`approval_requested`, Q5 (b)), unless the GC is `actorId`. The GC gets one `work_reassigned_to_gc` in-app and by email for the whole move, and
 * none when nothing moved. Returns how many requests moved.
 */
export async function handOverOpenWork(
  { db, now }: { db: Transaction<DB>; now: Deps['now'] },
  input: { tenantId: string; actorId: string; userId: string },
): Promise<number> {
  const { tenantId, actorId, userId } = input;
  // The GC grant before the requests (users, grant, requests: codebase.md section 7). A GC
  // handover in progress holds the grant until it commits, so the move waits for it and lands on
  // the new GC, never on the outgoing one, who is read-only.
  const gcId = await lockLiveGcGrant(db, tenantId, now());
  const requests = await lockOpenRequestsOfHandler(db, tenantId, userId);
  // Read after the locks, so a handover that waited is never stamped before what it waited for.
  const at = now();
  if (requests.length === 0) return 0;

  // A tenant with work but no GC is a defect (migration 0011 and the not-ready refusal of T14).
  if (gcId === null) throw new Error(`Tenant ${tenantId} has open work and no GC`);
  if (gcId === userId) throw new Error(`The GC ${userId} cannot hand their own work to the GC`);

  const pauses = await findPausesByRequest(
    db,
    tenantId,
    requests.map((request) => request.id),
  );
  const calendar = await getWorkingCalendar(db, tenantId);
  const stamped = { db, now: fixedNow(at) };

  for (const request of requests) {
    // A request in Approval whose approver was the section's manager now waits for the GC, who is
    // told once (Q5 (b)); the old manager gets nothing. Read before the stamp is cleared, from the
    // rows this handover has locked, so the approver is the one the request had when it was moved.
    // After the move the approver is always the GC: no stamp, and the GC handles it.
    if (request.stage_key === 'approval') {
      const approverBefore = approverOf(
        {
          handlerId: userId,
          requesterId: request.requester_id,
          sectionManagerId: await findManagerOfStamp(db, tenantId, request.section_id),
        },
        gcId,
      );
      if (approverBefore !== gcId) {
        await tellApprover(db, { tenantId, actorId, approverId: gcId, requestId: request.id, at });
      }
    }
    // The GC is never in a section, so the stamp is cleared (Q3).
    await updateRequestHandler(db, tenantId, request.id, gcId, null);
    await recordAuditEvent(stamped, {
      tenantId,
      actorId,
      action: 'request.reassigned',
      targetType: 'request',
      targetId: request.id,
      data: { fromHandlerId: userId, toHandlerId: gcId },
    });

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
      calendar,
      at,
    );
    if (reachedAtRisk) {
      // The result is ignored on purpose: the alert is for the GC, whoever wrote the receipt.
      await insertEscalation(db, { tenantId, requestId: request.id, level: 'sla_at_risk', at });
      await notifyUser(stamped, {
        tenantId,
        userId: gcId,
        kind: 'sla_at_risk',
        requestId: request.id,
      });
    }
  }

  await notifyUser(stamped, {
    tenantId,
    userId: gcId,
    kind: 'work_reassigned_to_gc',
    requestId: null,
  });
  await queueEmail(stamped, {
    tenantId,
    userId: gcId,
    template: 'work_reassigned_to_gc',
    linkPath: '/requests',
  });
  return requests.length;
}
