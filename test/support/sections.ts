import { permissionsOf } from '../../src/core/permissions.ts';
import type { Deps } from '../../src/deps.ts';
import { acceptRequest } from '../../src/requests/commands/accept-request.ts';
import { heldOpen } from './lock-waiters.ts';
import { submitRequest } from './requests.ts';
import { addUser, makeTenant } from './tenant.ts';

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

/**
 * Another tenant that holds a section with the same ID as `sectionId` (sections are keyed by
 * `(tenant_id, id)`), and one open request of that tenant stamped with it. A read of one tenant's
 * section that forgets the tenant filter finds this request; returns its ID.
 */
export async function plantRequestInSameSectionOfAnotherTenant(
  deps: Pick<Deps, 'db' | 'now'>,
  sectionId: string,
) {
  const stranger = await makeTenant(deps as Deps);
  const handler = await addUser(deps as Deps, stranger, 'StrangerHandler', 'handler');
  await deps.db
    .insertInto('sections')
    .values({
      tenant_id: stranger.tenantId,
      id: sectionId,
      name: 'Same ID elsewhere',
      created_at: deps.now(),
    })
    .execute();
  const { id } = await submitRequest(deps, stranger, 'StrangerRequester');
  await acceptRequest(
    deps as Deps,
    {
      tenantId: stranger.tenantId,
      userId: stranger.gc.id,
      roles: ['gc'],
      permissions: permissionsOf(['gc']),
    },
    id,
    { handlerId: handler.id },
  );
  await deps.db
    .updateTable('requests')
    .set({ section_id: sectionId })
    .where('tenant_id', '=', stranger.tenantId)
    .where('id', '=', id)
    .execute();
  return id;
}
