import type { Db } from '../platform/db/db.ts';

/**
 * Who is in which section now (FR-1.8, FR-1.9). The read behind `Me.sectionId`, `User.sectionId`,
 * and every later rule that needs a person's section or a section's manager. It is membership,
 * never the section stored on a request (that stamp arrives with phase 8's T8).
 *
 * Tenant-scoped like every query; another tenant's user or section ID finds nothing.
 */

/** The section the user manages or belongs to, or null for a section-less user. */
export async function findSectionIdOf(
  db: Db,
  tenantId: string,
  userId: string,
): Promise<string | null> {
  const row = await db
    .selectFrom('section_members')
    .select('section_id')
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .executeTakeFirst();
  return row?.section_id ?? null;
}

/**
 * The section of each of these users, for a page of `User`s in one read. A user in no section
 * is absent from the map.
 */
export async function findSectionIdsOf(
  db: Db,
  tenantId: string,
  userIds: readonly string[],
): Promise<Map<string, string>> {
  if (userIds.length === 0) return new Map();
  const rows = await db
    .selectFrom('section_members')
    .select(['user_id', 'section_id'])
    .where('tenant_id', '=', tenantId)
    .where('user_id', 'in', userIds)
    .execute();
  return new Map(rows.map((row) => [row.user_id, row.section_id]));
}

/**
 * The current manager of the section, or null when it has none (its manager lost the role) or
 * the ID is not one of the tenant's sections.
 */
export async function findSectionManagerId(
  db: Db,
  tenantId: string,
  sectionId: string,
): Promise<string | null> {
  const row = await db
    .selectFrom('section_members')
    .select('user_id')
    .where('tenant_id', '=', tenantId)
    .where('section_id', '=', sectionId)
    .where('is_manager', '=', true)
    .executeTakeFirst();
  return row?.user_id ?? null;
}

/**
 * The section a request takes when `handlerId` becomes its handler: the section they manage or
 * belong to now, or null for a section-less handler and for an investigation, which is never
 * stamped (FR-R11, FR-5.10; the database check on `requests` is the guard behind this).
 *
 * The section row is read `FOR KEY SHARE`, the lock the stamp's foreign key takes anyway, so a
 * section deleted at the same instant either waits for the stamp and then clears it, or is gone
 * and the stamp is null, never a 500 from the foreign key. No lock guards the membership read: a
 * handler moved at the same instant gets the section they were in when this read ran, which is a
 * valid order of the two actions.
 */
export async function findSectionStampFor(
  tx: Db,
  tenantId: string,
  handlerId: string,
  serviceType: string,
): Promise<string | null> {
  if (!tx.isTransaction) throw new Error('findSectionStampFor needs a transaction');
  if (serviceType === 'investigation') return null;
  const sectionId = await findSectionIdOf(tx, tenantId, handlerId);
  if (sectionId === null) return null;
  const section = await tx
    .selectFrom('sections')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('id', '=', sectionId)
    .forKeyShare()
    .executeTakeFirst();
  return section?.id ?? null;
}
