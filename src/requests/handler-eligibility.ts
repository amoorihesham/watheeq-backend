import { rolesWith } from '../core/permissions.ts';
import type { Db } from '../platform/db/db.ts';
import { findAssignableUser } from './queries.ts';

/**
 * May this user be made the handler of a request for `requesterId` (FR-4.5, FR-4.8)? One rule for
 * accepting a request in triage and for logging one with `acceptNow`, so the two cannot drift: an
 * active user of the tenant who may work requests, and never the requester of the request, even a
 * GC or lawyer who filed it (D1, phase 3).
 */
export async function isEligibleHandler(
  db: Db,
  tenantId: string,
  handlerId: string,
  requesterId: string,
  at: Date,
): Promise<boolean> {
  if (handlerId === requesterId) return false;
  const found = await findAssignableUser(db, tenantId, handlerId, rolesWith('request.work'), at);
  return found !== undefined;
}
