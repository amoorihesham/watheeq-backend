import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { clearStampsOfSection } from '../../requests/commands/clear-section-stamps.ts';
import { notifyNewApprovers, snapshotApprovers } from '../../requests/commands/notify-approver.ts';
import { canManageSections } from '../core/policies.ts';
import { sectionDeleted } from '../core/section-events.ts';
import {
  deleteSectionMembers,
  deleteSectionRow,
  findMemberIds,
  lockSectionForDelete,
  sectionExists,
} from '../queries.ts';

/**
 * Removes a section and its members (FR-1.8). Refuses 404 (an unknown ID or another tenant's),
 * then 403. The section row is locked `FOR UPDATE`, since it is removed: a concurrent update waits
 * and is answered 404, and the event records what the section held when it went. Every request
 * that carries the section, open or closed, loses it first (Q3), so those requests go to the GC
 * for approval and breaches, and those waiting in Approval tell the GC once each (Q5 (b)).
 */
export async function deleteSection(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  id: string,
): Promise<void> {
  if (!(await sectionExists(db, actor.tenantId, id))) throw new Refusal('not_found', 'not_found');
  if (!canManageSections(actor.permissions)) throw new Refusal('forbidden', 'forbidden');

  await db.transaction().execute(async (tx) => {
    // Requests first, then the section: every request command locks its request and then reads
    // the section, so this order cannot meet them in a circle. A stamp written by a command that
    // commits after this read is cleared by the foreign key when the section goes.
    const at = now();
    const approversBefore = await snapshotApprovers(tx, {
      tenantId: actor.tenantId,
      at,
      sectionId: id,
    });
    await clearStampsOfSection(tx, { tenantId: actor.tenantId, sectionId: id });
    const section = await lockSectionForDelete(tx, actor.tenantId, id);
    if (!section) throw new Refusal('not_found', 'not_found');
    const members = await findMemberIds(tx, actor.tenantId, id);
    await deleteSectionMembers(tx, actor.tenantId, id);
    await deleteSectionRow(tx, actor.tenantId, id);
    // The stamps are gone, so a request that waited for the manager now waits for the GC.
    await notifyNewApprovers(tx, {
      tenantId: actor.tenantId,
      actorId: actor.userId,
      at,
      before: approversBefore,
    });
    await recordAuditEvent(
      { db: tx, now },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        ...sectionDeleted({ id, name: section.name, ...members }),
      },
    );
  });
}
