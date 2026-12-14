import type { Db } from '../../platform/db/db.ts';
import { ineligiblePeople } from '../core/section-eligibility.ts';
import {
  insertSectionIfFree,
  insertSectionMembersIfFree,
  lockSectionCandidates,
} from '../queries.ts';

/**
 * Builds a section while a tenant is being set up, called by `organization` inside its own
 * transaction after the users exist (the same hand-off as `change-membership.ts`). `legal-team`
 * owns the tables, so the write lives here, and it applies the rules `createSection` applies: the
 * manager holds `section_manager`, each handler holds `handler`, nobody is the GC or in another
 * section. A seed that breaks one is an operator mistake, not a refusal to a caller, so it throws
 * a plain error that rolls the whole setup back.
 */
export async function buildSectionAtSetup(
  tx: Db,
  tenantId: string,
  input: { name: string; managerId: string; handlerIds: readonly string[] },
  at: Date,
): Promise<string> {
  if (!tx.isTransaction) throw new Error('buildSectionAtSetup needs a transaction');
  const people = [...new Set([input.managerId, ...input.handlerIds])].sort();
  const candidates = await lockSectionCandidates(tx, tenantId, people, at);
  const errors = ineligiblePeople(input, candidates);
  if (errors.length > 0) {
    throw new Error(
      `Section "${input.name}" names people who may not be in it: ${errors.map((e) => e.field).join(', ')}`,
    );
  }
  const sectionId = await insertSectionIfFree(tx, tenantId, input.name, at);
  if (sectionId === null) throw new Error(`Section "${input.name}" already exists`);
  const added = await insertSectionMembersIfFree(tx, tenantId, sectionId, [
    { userId: input.managerId, isManager: true },
    ...input.handlerIds.map((userId) => ({ userId, isManager: false })),
  ]);
  if (added.length < people.length) {
    throw new Error(`Section "${input.name}" names someone who is already in a section`);
  }
  return sectionId;
}
