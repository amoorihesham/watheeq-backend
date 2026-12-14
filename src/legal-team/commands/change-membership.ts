import type { Db } from '../../platform/db/db.ts';
import { clearManagerFlag, deleteHandlerMembershipOf, deleteMembershipOf } from '../queries.ts';

/**
 * The membership changes a role change causes, called by `users` inside its own transaction
 * after it has locked the user's row (users are locked before member rows, so no circle forms).
 * `legal-team` owns the table; neither writes an event, since the role change's own event is the
 * one record of the change (one change, one event).
 */

/**
 * The person leaves their section: they lost `request.work`, or became the GC, who is never in a
 * section. A section they managed is left without a manager (Q1 (c)), which is simply no manager
 * row. Needs the caller's transaction, with the user's row already locked.
 */
export async function leaveSection(tx: Db, tenantId: string, userId: string): Promise<void> {
  if (!tx.isTransaction) throw new Error('leaveSection needs a transaction');
  await deleteMembershipOf(tx, tenantId, userId);
}

/**
 * The person stays in their section as a handler and no longer manages it (they lost
 * `section_manager` but keep another work role). Their `sectionId` is unchanged; the section is
 * left without a manager. A person who is not a manager changes nothing.
 */
export async function stepDownAsSectionManager(
  tx: Db,
  tenantId: string,
  userId: string,
): Promise<void> {
  if (!tx.isTransaction) throw new Error('stepDownAsSectionManager needs a transaction');
  await clearManagerFlag(tx, tenantId, userId);
}

/**
 * A handler member (not the manager) loses `handler`: they leave their section even when another
 * work role remains, since a member stays eligible for their position (tech lead, 2026-12-14). A
 * manager changes nothing: they sit there by `section_manager`, which they still hold.
 */
export async function leaveSectionAsHandler(
  tx: Db,
  tenantId: string,
  userId: string,
): Promise<void> {
  if (!tx.isTransaction) throw new Error('leaveSectionAsHandler needs a transaction');
  await deleteHandlerMembershipOf(tx, tenantId, userId);
}
