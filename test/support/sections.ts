import type { Deps } from '../../src/deps.ts';
import { heldOpen } from './lock-waiters.ts';

/**
 * Inserts a section and its members straight into the tables, for tests of code that only reads
 * membership. A command that builds sections tests itself through its own operation instead.
 */
export async function seedSection(
  deps: Pick<Deps, 'db' | 'now'>,
  tenantId: string,
  name: string,
  { managerId, handlerIds = [] }: { managerId?: string; handlerIds?: readonly string[] },
) {
  const { id } = await deps.db
    .insertInto('sections')
    .values({ tenant_id: tenantId, name, created_at: deps.now() })
    .returning('id')
    .executeTakeFirstOrThrow();
  const members = [
    ...(managerId ? [{ user_id: managerId, is_manager: true }] : []),
    ...handlerIds.map((user_id) => ({ user_id, is_manager: false })),
  ];
  if (members.length > 0) {
    await deps.db
      .insertInto('section_members')
      .values(members.map((m) => ({ tenant_id: tenantId, section_id: id, ...m })))
      .execute();
  }
  return id;
}

/**
 * Deletes a section in a transaction that stays open until `release()`: the section row is
 * locked `FOR UPDATE`, then its members and the row are deleted, uncommitted. A request command
 * that reads the section meanwhile must wait for it (the stamp's `FOR KEY SHARE`) and then find
 * the section gone, never fail on the foreign key.
 */
export function deleteSectionHeldOpen(deps: Pick<Deps, 'db'>, tenantId: string, id: string) {
  return heldOpen(deps.db, async (tx) => {
    await tx
      .selectFrom('sections')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .forUpdate()
      .execute();
    await tx
      .deleteFrom('section_members')
      .where('tenant_id', '=', tenantId)
      .where('section_id', '=', id)
      .execute();
    await tx
      .deleteFrom('sections')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .execute();
  });
}
