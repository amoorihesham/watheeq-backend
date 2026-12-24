import type { Db } from '../platform/db/db.ts';
import { selectActiveOwnerIds } from './queries.ts';

/**
 * The IDs of the operators who are Owners and `active`: not invited (they cannot act yet) and not
 * deactivated (they get nothing). The one read other features use to alert the Owners.
 */
export function findActiveOwnerIds(db: Db): Promise<string[]> {
  return selectActiveOwnerIds(db);
}
