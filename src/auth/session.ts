import type { Actor } from '../core/actor.ts';
import { permissionsOf } from '../core/permissions.ts';
import type { Deps } from '../deps.ts';
import type { TenantAccess } from '../organization/core/tenant-lifecycle.ts';
import { accessOfRow } from '../organization/tenant-access.ts';
import { isSessionAlive } from './core/session-expiry.ts';
import { activeRolesOf, findSessionByHash, touchSession } from './queries.ts';
import { hashToken } from './verification-token.ts';

/** A live session: who is calling, and what their tenant allows right now (never `closed`). */
export type ResumedSession = { actor: Actor; access: Exclude<TenantAccess, 'closed'> };

export async function resumeSession(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  sessionId: string,
): Promise<ResumedSession | null> {
  const at = now();
  const idHash = hashToken(sessionId);
  const session = await findSessionByHash(db, idHash);
  if (!session) return null;
  if (session.userStatus !== 'active') return null;
  if (!isSessionAlive(session, at)) return null;
  // From the deletion day (`tenant-lifecycle.ts`) the tenant's sessions are refused (FR-O6.2),
  // before the touch revives anything.
  const access = accessOfRow(session.tenant, at);
  if (access === 'closed') return null;

  const roles = await activeRolesOf(db, session.tenantId, session.userId, at);
  const permissions = permissionsOf(roles);
  await touchSession(db, idHash, at);
  return {
    actor: { tenantId: session.tenantId, userId: session.userId, roles, permissions },
    access,
  };
}
