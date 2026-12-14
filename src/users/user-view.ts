import type { findLiveGrants, findUsersPage } from './queries.ts';

type UserRow = Awaited<ReturnType<typeof findUsersPage>>[number];
type Grant = Awaited<ReturnType<typeof findLiveGrants>>[number];

/**
 * The contract's `User`, shared by `listUsers`, `getUser`, and the replies of the commands that
 * change a user. `grants` may hold other users' grants; only this user's are used.
 */
export function toUser(
  row: UserRow,
  grants: readonly Grant[],
  sectionIds: ReadonlyMap<string, string>,
) {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    status: row.status,
    roles: grants
      .filter((grant) => grant.user_id === row.id)
      .map((grant) => ({
        role: grant.role,
        grantedAt: grant.granted_at.toISOString(),
        grantedBy: grant.granted_by
          ? personRef(grant.granted_by, grant.granter_name, grant.granter_erased_at)
          : null,
        endsAt: grant.ends_at?.toISOString() ?? null,
      })),
    sectionId: sectionIds.get(row.id) ?? null,
    outsideDomains: row.outside_domains,
    erased: row.erased_at !== null,
    createdAt: row.created_at.toISOString(),
    deactivatedAt: row.deactivated_at?.toISOString() ?? null,
  };
}

/** The contract's `PersonRef`: an erased person keeps their ID and loses their name. */
function personRef(id: string, name: string | null, erasedAt: Date | null) {
  const erased = erasedAt !== null;
  return { id, name: erased ? null : name, erased };
}
