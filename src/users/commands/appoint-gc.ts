import type { Transaction } from 'kysely';
import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { leaveSection } from '../../legal-team/commands/change-membership.ts';
import { notifyUser } from '../../notifications/commands/notify-user.ts';
import { queueEmail } from '../../notifications/commands/queue-email.ts';
import type { DB } from '../../platform/db/schema.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { clearStampsOfOpenWork } from '../../requests/commands/clear-section-stamps.ts';
import { handOverOpenWork } from '../../requests/commands/hand-over-open-work.ts';
import {
  findApprovalsOfGc,
  tellInheritedApprovals,
} from '../../requests/commands/notify-approver.ts';
import { canAppointGc } from '../core/policies.ts';
import {
  deleteOutgoingGcGrants,
  deleteRoleGrant,
  holdsAnyRole,
  insertGcGrant,
  insertOutgoingGcGrant,
  lockGcGrants,
  lockUserForRoleChange,
} from '../queries.ts';
import { findTenantGcId } from '../tenant-gc.ts';

/**
 * Appoints the tenant's GC (FR-1.10), with the handover (FR-8.9) when a GC is in place. Refuses
 * in the contract's order: 403 without `roles.manage_admin` (before any read), then in one
 * transaction 403 for a caller whose own `outgoing_gc` grant is live (whoever she names, Q10),
 * 404 for a user not of this tenant, 409 `gc_already_appointed` (the user is already the GC),
 * 409 `user_not_active` (any status but `active`, and an erased user).
 *
 * The handover, in the order of codebase.md section 7: user rows first, in ID order (the
 * appointee and the current GC), then the GC grant rows, then the old GC's open requests
 * (`handOverOpenWork`, the one allowed wait on a user's own requests). The old GC loses `gc`,
 * `handler`, and `section_manager`, gains `outgoing_gc` for one calendar month (Q2), and is told
 * with `gc_replaced` in-app and by email (FR-8.11); any earlier outgoing GC is removed, expired
 * or not, so a tenant has at most one. The appointee leaves their section and their request
 * stamps clear. `gc.appointed` closes the transaction with `previousGc`, and no `role.granted`
 * is written.
 *
 * Who the current GC is cannot be known before the locks, so it is read, then both rows are
 * locked, then it is read again: when another appointment committed meanwhile, this one starts
 * over against the new GC (it is "judged against the first"). The caller's own outgoing grant
 * is read only after the user locks, so a handover that made her the outgoing GC while she
 * waited refuses her 403. The retry is a returned value, not a caught error: nothing was written.
 *
 * The new GC gets one `approval_inherited` (in-app and by email, naming no one) per open request
 * in Approval whose approver was the old GC (Q3): the list is read before the grants change, and
 * the requests are claimed `SKIP LOCKED` after the handover. A request whose approver was a
 * section manager is told by the handover as `approval_requested` and is not on the list, so none
 * is told twice. No `approval_requested` goes out for an inherited approval.
 */
export async function appointGc(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  userId: string,
): Promise<void> {
  if (!canAppointGc(actor.permissions)) throw new Refusal('forbidden', 'forbidden');

  // Each pass that does not finish ends because another appointment committed, so this ends.
  while (!(await db.transaction().execute((tx) => appointOnce(tx, { now }, actor, userId)))) {}
}

/** One attempt; false means another appointment committed first and nothing was written. */
async function appointOnce(
  tx: Transaction<DB>,
  { now }: Pick<Deps, 'now'>,
  actor: Actor,
  userId: string,
): Promise<boolean> {
  const tenantId = actor.tenantId;
  const gcBefore = await findTenantGcId(tx, tenantId, now());
  // User rows in ID order: two appointments at once then queue on the same first row.
  const toLock = [...new Set([userId, ...(gcBefore === null ? [] : [gcBefore])])].sort();
  let user: Awaited<ReturnType<typeof lockUserForRoleChange>>;
  for (const id of toLock) {
    const row = await lockUserForRoleChange(tx, tenantId, id);
    if (id === userId) user = row;
  }

  // Read after the locks, so an appointment that waited is stamped after what it waited for.
  const at = now();
  if (await holdsAnyRole(tx, tenantId, actor.userId, ['outgoing_gc'], at)) {
    throw new Refusal('forbidden', 'forbidden');
  }
  const gcId = await findTenantGcId(tx, tenantId, at);
  if (gcId !== gcBefore) return false;
  if (!user) throw new Refusal('not_found', 'not_found');
  if (gcId === userId) throw new Refusal('conflict', 'gc_already_appointed');
  if (user.status !== 'active' || user.erased_at !== null) {
    throw new Refusal('conflict', 'user_not_active');
  }

  // Who approves what is judged while the old GC still has the grant and the requests: after
  // the grants change and the handover, a request they handled looks like one that was always
  // the new GC's. A plain read, so it waits for nothing.
  const inherited = gcId === null ? [] : await findApprovalsOfGc(tx, { tenantId, gcId });
  if (gcId !== null) {
    // The grant rows before any deletion, so a reader of the GC grant waits for the whole step.
    await lockGcGrants(tx, tenantId);
    await deleteOutgoingGcGrants(tx, tenantId);
    for (const role of ['gc', 'handler', 'section_manager'] as const) {
      await deleteRoleGrant(tx, tenantId, gcId, role);
    }
    await insertOutgoingGcGrant(tx, { tenantId, userId: gcId, grantedBy: actor.userId, at });
  }
  const granted = await insertGcGrant(tx, { tenantId, userId, grantedBy: actor.userId, at });
  if (!granted) {
    // Only a first appointment can meet the index: another one committed meanwhile.
    if (gcId === null) return false;
    throw new Error(`Tenant ${tenantId} has two GCs during a handover`);
  }

  if (gcId !== null) {
    await handOverOpenWork({ db: tx, now }, { tenantId, actorId: actor.userId, userId: gcId });
    // The claim comes last, after the grant and every wait of the handover (codebase.md section 7).
    await tellInheritedApprovals(tx, { tenantId, newGcId: userId, requestIds: inherited, at });
    const told = { db: tx, now: fixedNow(at) };
    await notifyUser(told, { tenantId, userId: gcId, kind: 'gc_replaced', requestId: null });
    await queueEmail(told, {
      tenantId,
      userId: gcId,
      template: 'gc_replaced',
      linkPath: '/requests',
    });
  }

  // The GC is never in a section, and their open requests, handled like any GC's, carry no
  // stamp (Q3). Requests first, then the membership: `deleteSection` clears the stamps of the
  // section and then deletes its members, so the other order meets it in a circle. A section
  // the appointee managed is left without a manager. No `section.updated`: `gc.appointed` is
  // the one event.
  await clearStampsOfOpenWork(tx, { tenantId, userId });
  await leaveSection(tx, tenantId, userId);

  await recordAuditEvent(
    { db: tx, now },
    {
      tenantId,
      actorId: actor.userId,
      action: 'gc.appointed',
      targetType: 'user',
      targetId: userId,
      data: { userId, previousGcId: gcId },
    },
  );
  return true;
}
