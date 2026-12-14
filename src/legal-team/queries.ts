import { sql } from 'kysely';
import type { Role } from '../core/permissions.ts';
import type { Db } from '../platform/db/db.ts';
import type { SectionCandidate } from './core/section-eligibility.ts';

/** The unique index on `(tenant_id, lower(name))`, named in migration 0024. */
const SECTION_NAME_INDEX = 'sections_tenant_name_key';

/**
 * Registers a section unless the tenant has one with the same name (compared without case): the
 * unique index on `(tenant_id, lower(name))` decides two creations at once, and the loser gets
 * `null` (the new section's ID otherwise).
 */
export async function insertSectionIfFree(
  db: Db,
  tenantId: string,
  name: string,
  at: Date,
): Promise<string | null> {
  const row = await db
    .insertInto('sections')
    .values({ tenant_id: tenantId, name, created_at: at })
    .onConflict((conflict) => conflict.doNothing())
    .returning('id')
    .executeTakeFirst();
  return row?.id ?? null;
}

/**
 * Puts people into a section unless they already belong to one: the primary key on
 * `(tenant_id, user_id)` is FR-1.9, and decides two sections taking one person at once. Returns the
 * IDs that were added; fewer than asked means someone was in a section by now.
 *
 * Rows go in user ID order, so two sections that share people lock them in the same order and
 * never wait on each other in a circle.
 */
export async function insertSectionMembersIfFree(
  db: Db,
  tenantId: string,
  sectionId: string,
  members: readonly { userId: string; isManager: boolean }[],
): Promise<string[]> {
  if (members.length === 0) return [];
  const rows = await db
    .insertInto('section_members')
    .values(
      [...members]
        .sort((a, b) => (a.userId < b.userId ? -1 : 1))
        .map((m) => ({
          tenant_id: tenantId,
          section_id: sectionId,
          user_id: m.userId,
          is_manager: m.isManager,
        })),
    )
    .onConflict((conflict) => conflict.columns(['tenant_id', 'user_id']).doNothing())
    .returning('user_id')
    .execute();
  return rows.map((row) => row.user_id);
}

/**
 * Locks these users `FOR SHARE`, in ID order, and returns what a section judges about each: active
 * and not erased, and the roles held at `now`. A user the tenant does not have is absent, so an
 * unknown ID and another tenant's look the same. The lock makes a role removal that started first
 * finish before the section is written, and one that starts later wait for it.
 */
export async function lockSectionCandidates(
  db: Db,
  tenantId: string,
  userIds: readonly string[],
  now: Date,
): Promise<Map<string, SectionCandidate>> {
  if (!db.isTransaction) throw new Error('lockSectionCandidates needs a transaction');
  if (userIds.length === 0) return new Map();
  const users = await db
    .selectFrom('users')
    .select(['id', 'status', 'erased_at'])
    .where('tenant_id', '=', tenantId)
    .where('id', 'in', userIds)
    .orderBy('id')
    .forShare()
    .execute();
  const grants = await db
    .selectFrom('role_grants')
    .select(['user_id', 'role'])
    .where('tenant_id', '=', tenantId)
    .where('user_id', 'in', userIds)
    .where((eb) => eb.or([eb('ends_at', 'is', null), eb('ends_at', '>', now)]))
    .execute();
  return new Map(
    users.map((user) => [
      user.id,
      {
        active: user.status === 'active' && user.erased_at === null,
        roles: grants.filter((g) => g.user_id === user.id).map((g) => g.role as Role),
      },
    ]),
  );
}

/** The tenant's sections in name order, then ID; `onlyId` narrows to one (none for another tenant's). */
export function findSections(db: Db, tenantId: string, onlyId?: string) {
  let rows = db.selectFrom('sections').select(['id', 'name']).where('tenant_id', '=', tenantId);
  if (onlyId !== undefined) rows = rows.where('id', '=', onlyId);
  return rows.orderBy(sql`lower(name)`).orderBy('id').execute();
}

/** The members of these sections with their names, ordered by name, then ID; erased people last. */
export function findSectionMembers(db: Db, tenantId: string, sectionIds: readonly string[]) {
  if (sectionIds.length === 0) return Promise.resolve([]);
  return db
    .selectFrom('section_members as m')
    .innerJoin('users as u', (join) =>
      join.onRef('u.tenant_id', '=', 'm.tenant_id').onRef('u.id', '=', 'm.user_id'),
    )
    .select(['m.section_id', 'm.user_id', 'm.is_manager', 'u.name', 'u.erased_at'])
    .where('m.tenant_id', '=', tenantId)
    .where('m.section_id', 'in', sectionIds)
    .orderBy(sql`u.name is null`)
    .orderBy(sql`coalesce(u.name, '')`)
    .orderBy('m.user_id')
    .execute();
}

/** Whether the tenant has this section; a plain read, for the 404 that comes before the 403. */
export async function sectionExists(db: Db, tenantId: string, id: string): Promise<boolean> {
  const row = await db
    .selectFrom('sections')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('id', '=', id)
    .executeTakeFirst();
  return row !== undefined;
}

/** Locks one section row so it can be changed and returns it, or `undefined` when it is gone. */
export function lockSectionForUpdate(db: Db, tenantId: string, id: string) {
  return lockSectionRow(db, tenantId, id).forNoKeyUpdate().executeTakeFirst();
}

/** Locks the section row to remove it, so no update or insert pointing at it runs meanwhile. */
export function lockSectionForDelete(db: Db, tenantId: string, id: string) {
  return lockSectionRow(db, tenantId, id).forUpdate().executeTakeFirst();
}

function lockSectionRow(db: Db, tenantId: string, id: string) {
  if (!db.isTransaction) throw new Error('A section lock needs a transaction');
  return db
    .selectFrom('sections')
    .select(['id', 'name'])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', id);
}

/** The members of one section as IDs, for the record of changes; no names. */
export async function findMemberIds(db: Db, tenantId: string, sectionId: string) {
  const rows = await db
    .selectFrom('section_members')
    .select(['user_id', 'is_manager'])
    .where('tenant_id', '=', tenantId)
    .where('section_id', '=', sectionId)
    .orderBy('user_id')
    .execute();
  return {
    managerId: rows.find((r) => r.is_manager)?.user_id ?? null,
    handlerIds: rows.filter((r) => !r.is_manager).map((r) => r.user_id),
  };
}

/** Whether another section of the tenant already has this name, compared without case. */
export async function nameTakenElsewhere(
  db: Db,
  tenantId: string,
  name: string,
  sectionId: string,
): Promise<boolean> {
  const row = await db
    .selectFrom('sections')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('id', '<>', sectionId)
    .where(sql<boolean>`lower(name) = lower(${name})`)
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Renames a section. Returns false when another section took the name at the same instant: the
 * unique index on `(tenant_id, lower(name))` makes the loser wait for the winner and then fail,
 * and that failure is the answer `section_name_taken`, never a 500. Only that index's violation
 * is caught; any other error, including another unique violation, is a defect and escapes. An
 * `UPDATE` has no `ON CONFLICT`, so this is the one caught database error (codebase.md section 5).
 */
export async function renameSection(
  db: Db,
  tenantId: string,
  id: string,
  name: string,
): Promise<boolean> {
  try {
    await db
      .updateTable('sections')
      .set({ name })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .execute();
    return true;
  } catch (error) {
    const { code, constraint } = error as { code?: string; constraint?: string };
    if (code === '23505' && constraint === SECTION_NAME_INDEX) return false;
    throw error;
  }
}

/** Removes every member of one section. */
export async function deleteSectionMembers(db: Db, tenantId: string, sectionId: string) {
  await db
    .deleteFrom('section_members')
    .where('tenant_id', '=', tenantId)
    .where('section_id', '=', sectionId)
    .execute();
}

/** Removes the section row; its members must already be gone. */
export async function deleteSectionRow(db: Db, tenantId: string, id: string) {
  await db.deleteFrom('sections').where('tenant_id', '=', tenantId).where('id', '=', id).execute();
}

/** Removes the user from their section, as its manager or as a handler; no row is no change. */
export async function deleteMembershipOf(db: Db, tenantId: string, userId: string) {
  await db
    .deleteFrom('section_members')
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .execute();
}

/** Removes the user from their section only when they are a handler member there, not its manager. */
export async function deleteHandlerMembershipOf(db: Db, tenantId: string, userId: string) {
  await db
    .deleteFrom('section_members')
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .where('is_manager', '=', false)
    .execute();
}

/** Keeps the user in their section as a handler; a user who is not its manager changes nothing. */
export async function clearManagerFlag(db: Db, tenantId: string, userId: string) {
  await db
    .updateTable('section_members')
    .set({ is_manager: false })
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .where('is_manager', '=', true)
    .execute();
}
