import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { notifyNewApprovers, snapshotApprovers } from '../../requests/commands/notify-approver.ts';
import { canManageSections } from '../core/policies.ts';
import { ineligiblePeople } from '../core/section-eligibility.ts';
import { sectionUpdated } from '../core/section-events.ts';
import { normaliseSectionInput, type SectionInput } from '../core/section-rules.ts';
import {
  deleteSectionMembers,
  findMemberIds,
  insertSectionMembersIfFree,
  lockSectionCandidates,
  lockSectionForUpdate,
  nameTakenElsewhere,
  renameSection,
  sectionExists,
} from '../queries.ts';
import { findSectionIdsOf } from '../section-membership.ts';

/**
 * Replaces a section's name, manager, and handlers with the body (PUT); anyone left out leaves.
 * Refuses in the order 404, 403, 409 (`section_name_taken`, then `handler_in_other_section`), 422,
 * as `createSection` does.
 * A body that changes nothing answers like any update but writes no event.
 * A person already in this same section is not in another one, and the section's own name is not a
 * repeat.
 * A refusal rolls everything back: no row, no event.
 * Requests waiting in Approval whose approver changes (a manager replaced, or named for a section
 * that had none) tell the new approver once each, in the same transaction (Q5 (b)).
 *
 * Guards: the section row `FOR NO KEY UPDATE`, so a second update waits and reads the first's
 * result as its `from`; the named users `FOR SHARE` (taken after the section, before the member
 * rows, the order every section command keeps); the membership primary key (`ON CONFLICT`, as in
 * `createSection`) and the name index (`renameSection`), which decide what a read cannot.
 */
export async function updateSection(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  id: string,
  body: SectionInput,
): Promise<void> {
  if (!(await sectionExists(db, actor.tenantId, id))) throw new Refusal('not_found', 'not_found');
  if (!canManageSections(actor.permissions)) throw new Refusal('forbidden', 'forbidden');
  const checked = normaliseSectionInput(body);

  await db.transaction().execute(async (tx) => {
    const at = now();
    const section = await lockSectionForUpdate(tx, actor.tenantId, id);
    if (!section) throw new Refusal('not_found', 'not_found');
    const people = [...new Set([body.managerId, ...body.handlerIds])].sort();
    const candidates = await lockSectionCandidates(tx, actor.tenantId, people, at);
    const before = await findMemberIds(tx, actor.tenantId, id);
    // After the section and the users are held, so the manager read here is the one the update
    // replaces. The snapshot never waits for a request while this
    // transaction holds a user (see `snapshotApprovers`).
    const approversBefore = await snapshotApprovers(tx, {
      tenantId: actor.tenantId,
      at,
      sectionId: id,
    });

    if (checked.input && (await nameTakenElsewhere(tx, actor.tenantId, checked.input.name, id))) {
      throw new Refusal('conflict', 'section_name_taken');
    }
    for (const [, sectionId] of await findSectionIdsOf(tx, actor.tenantId, people)) {
      if (sectionId !== id) throw new Refusal('conflict', 'handler_in_other_section');
    }

    const flagged = new Set(checked.errors.map((e) => e.field));
    const errors = [
      ...checked.errors,
      ...ineligiblePeople(body, candidates).filter((e) => !flagged.has(e.field)),
    ];
    const { input } = checked;
    if (input === null || errors.length > 0) {
      throw new Refusal('invalid', 'validation_failed', { errors });
    }

    // A body that names what the section already holds changes nothing: no write, no event.
    const same =
      input.name === section.name &&
      body.managerId === before.managerId &&
      [...body.handlerIds].sort().join() === [...before.handlerIds].sort().join();
    if (same) return;

    if (!(await renameSection(tx, actor.tenantId, id, input.name))) {
      throw new Refusal('conflict', 'section_name_taken');
    }
    await deleteSectionMembers(tx, actor.tenantId, id);
    const added = await insertSectionMembersIfFree(tx, actor.tenantId, id, [
      { userId: body.managerId, isManager: true },
      ...body.handlerIds.map((userId) => ({ userId, isManager: false })),
    ]);
    if (added.length < people.length) throw new Refusal('conflict', 'handler_in_other_section');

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
        ...sectionUpdated(
          { id, name: section.name, ...before },
          { id, name: input.name, managerId: body.managerId, handlerIds: body.handlerIds },
        ),
      },
    );
  });
}
