import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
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
 * and is answered 404, and the event records what the section held when it went. Requests that
 * carry the section lose it here once the stamp exists (phase 8, T8).
 */
export async function deleteSection(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  id: string,
): Promise<void> {
  if (!(await sectionExists(db, actor.tenantId, id))) throw new Refusal('not_found', 'not_found');
  if (!canManageSections(actor.permissions)) throw new Refusal('forbidden', 'forbidden');

  await db.transaction().execute(async (tx) => {
    const section = await lockSectionForDelete(tx, actor.tenantId, id);
    if (!section) throw new Refusal('not_found', 'not_found');
    const members = await findMemberIds(tx, actor.tenantId, id);
    await deleteSectionMembers(tx, actor.tenantId, id);
    await deleteSectionRow(tx, actor.tenantId, id);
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
