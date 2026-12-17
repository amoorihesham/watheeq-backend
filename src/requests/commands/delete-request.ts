import { unlinkAttachments } from '../../attachments/commands/unlink-attachments.ts';
import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { findManagerOfStamp } from '../../legal-team/section-membership.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { canDelete } from '../core/policies.ts';
import { deleteRequestRows } from '../queries.ts';
import { findVisibleRequestForDelete } from '../visibility.ts';

/**
 * The GC deletes a closed or rejected request (FR-8.12a). One transaction locks the request
 * `FOR UPDATE` (the write removes the row), judges 404, 409, 403 on the locked row, unlinks the
 * attachments, deletes every row that points at the request, and writes `request.deleted` with the
 * reference and service type only, as `deleted_request`, since the request's own events are listed
 * nowhere and this one must survive it.
 *
 * No call leaves the process: the stored files stay where they are, now owned by no request, and
 * the sweep's clean-up of unlinked uploads removes them on a later pass, with its own timeout and
 * retry. A file can therefore exist in storage for a while after the answer.
 */
export async function deleteRequest(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  requestId: string,
): Promise<void> {
  await db.transaction().execute(async (tx) => {
    const request = await findVisibleRequestForDelete(tx, actor, requestId);
    // Read after the lock, so a delete that waited for another command is never stamped before it.
    const at = now();
    if (!request) throw new Refusal('not_found', 'not_found');
    if (request.state !== 'closed' && request.state !== 'rejected')
      throw new Refusal('conflict', 'invalid_transition');
    const allowed = canDelete(actor, {
      requesterId: request.requester_id,
      handlerId: request.handler_id,
      sectionManagerId: await findManagerOfStamp(tx, actor.tenantId, request.section_id),
      state: request.state,
      stageKey: request.stage_key,
    });
    if (!allowed) throw new Refusal('forbidden', 'forbidden');

    await unlinkAttachments(
      { db: tx },
      {
        tenantId: actor.tenantId,
        requestId: request.id,
        at,
      },
    );
    await deleteRequestRows(tx, actor.tenantId, request.id);
    await recordAuditEvent(
      { db: tx, now: fixedNow(at) },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        action: 'request.deleted',
        targetType: 'deleted_request',
        targetId: request.id,
        data: { reference: request.reference, serviceType: request.service_type },
      },
    );
  });
}
