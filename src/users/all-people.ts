import type { Deps } from '../deps.ts';
import { findSectionIdsOf } from '../legal-team/section-membership.ts';
import { findLiveGrants, findUsersPage, type UserKey } from './queries.ts';
import { toUser } from './user-view.ts';

const PAGE = 500;

/**
 * Every person of the tenant as `GET /users` shows them, name order, for the tenant export
 * (`people.json`). An erased person has no name and no email, so none is written (FR-8.13).
 */
export async function allPeople({ db, now }: Pick<Deps, 'db' | 'now'>, tenantId: string) {
  const at = now();
  const people: ReturnType<typeof toUser>[] = [];
  let after: UserKey | null = null;
  for (;;) {
    const rows = await findUsersPage(db, tenantId, at, { filter: {}, after, limit: PAGE });
    const ids = rows.map((row) => row.id);
    const grants = await findLiveGrants(db, tenantId, ids, at);
    const sectionIds = await findSectionIdsOf(db, tenantId, ids);
    people.push(...rows.map((row) => toUser(row, grants, sectionIds)));
    const last = rows.at(-1);
    if (rows.length < PAGE || !last) return people;
    after = { name: last.name, id: last.id };
  }
}
