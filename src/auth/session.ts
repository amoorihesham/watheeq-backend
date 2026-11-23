import type { Actor } from '../core/actor.ts';
import { permissionsOf } from '../core/permissions.ts';
import type { Deps } from '../deps.ts';
import { isSessionAlive } from './core/session-expiry.ts';
import { activeRolesOf, findSessionByHash, touchSession } from './queries.ts';
import { hashToken } from './verification-token.ts';

export async function resumeSession(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  sessionId: string,
): Promise<Actor | null> {
  const at = now();
  const idHash = hashToken(sessionId);
  const session = await findSessionByHash(db, idHash);
  if (!session) return null;
  if (session.userStatus !== 'active') return null;
  if (!isSessionAlive(session, at)) return null;

  const roles = await activeRolesOf(db, session.tenantId, session.userId, at);
  const permissions = permissionsOf(roles);
  await touchSession(db, idHash, at);
  return { tenantId: session.tenantId, userId: session.userId, roles, permissions };
}
