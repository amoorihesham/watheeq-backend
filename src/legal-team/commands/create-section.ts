import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { canManageSections } from '../core/policies.ts';
import { ineligiblePeople } from '../core/section-eligibility.ts';
import { sectionCreated } from '../core/section-events.ts';
import { normaliseSectionInput, type SectionInput } from '../core/section-rules.ts';
import {
  insertSectionIfFree,
  insertSectionMembersIfFree,
  lockSectionCandidates,
} from '../queries.ts';
import { findSectionIdsOf } from '../section-membership.ts';

/**
 * Builds a section with its manager and handlers (FR-1.8, FR-1.9) and returns its ID. Refuses in
 * the order of codebase.md section 5: 403, then the conflicts the body causes (409
 * `section_name_taken`, then `handler_in_other_section`), then 422 (a name that is empty after
 * trimming, a manager among the handlers, a person who may not be there), all after the people
 * are locked `FOR SHARE`. A refusal rolls everything back, so a refused call leaves no row and no
 * event.
 *
 * Two guards decide what a read cannot: the unique name index (two sections with one name at
 * once) and the membership primary key (two sections taking one person at once); each insert
 * skips the taken row instead of failing, so the loser gets the same 409, never a 500.
 */
export async function createSection(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  body: SectionInput,
): Promise<string> {
  if (!canManageSections(actor.permissions)) throw new Refusal('forbidden', 'forbidden');
  const checked = normaliseSectionInput(body);

  return db.transaction().execute(async (tx) => {
    const at = now();
    const people = [...new Set([body.managerId, ...body.handlerIds])].sort();
    const candidates = await lockSectionCandidates(tx, actor.tenantId, people, at);

    // A name that failed the rules cannot be taken, so only a valid one reaches the index.
    let sectionId: string | null = null;
    if (checked.input) {
      sectionId = await insertSectionIfFree(tx, actor.tenantId, checked.input.name, at);
      if (sectionId === null) throw new Refusal('conflict', 'section_name_taken');
    }
    if ((await findSectionIdsOf(tx, actor.tenantId, people)).size > 0) {
      throw new Refusal('conflict', 'handler_in_other_section');
    }

    // One error per field: a manager listed as a handler is `invalid_value`, not also ineligible.
    const flagged = new Set(checked.errors.map((e) => e.field));
    const errors = [
      ...checked.errors,
      ...ineligiblePeople(body, candidates).filter((e) => !flagged.has(e.field)),
    ];
    const { input } = checked;
    if (sectionId === null || input === null || errors.length > 0) {
      throw new Refusal('invalid', 'validation_failed', { errors });
    }
    const added = await insertSectionMembersIfFree(tx, actor.tenantId, sectionId, [
      { userId: body.managerId, isManager: true },
      ...body.handlerIds.map((userId) => ({ userId, isManager: false })),
    ]);
    if (added.length < people.length) throw new Refusal('conflict', 'handler_in_other_section');

    await recordAuditEvent(
      { db: tx, now },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        ...sectionCreated({
          id: sectionId,
          name: input.name,
          managerId: body.managerId,
          handlerIds: body.handlerIds,
        }),
      },
    );
    return sectionId;
  });
}
