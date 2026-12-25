import type { FastifyInstance, FastifyRequest } from 'fastify';
import { hashToken } from '../auth/verification-token.ts';
import { type OperatorActor, toOperatorRole } from '../core/operator-actor.ts';
import { Refusal } from '../core/refusal.ts';
import type { Deps } from '../deps.ts';
import { isOperatorSessionAlive } from './core/session-expiry.ts';
import { findOperatorSessionByHash, touchOperatorSession } from './queries.ts';
import { OPERATOR_SESSION_COOKIE } from './session-cookie.ts';

async function resumeOperatorSession(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  sessionId: string,
): Promise<OperatorActor | null> {
  const at = now();
  const idHash = hashToken(sessionId);
  const session = await findOperatorSessionByHash(db, idHash);
  if (!session) return null;
  if (session.operatorStatus !== 'active') return null;
  if (!isOperatorSessionAlive(session, at)) return null;
  await touchOperatorSession(db, idHash, at);
  return { operatorId: session.operatorId, role: toOperatorRole(session.role) };
}

/**
 * Turns the `watheeq_ops_session` cookie into `request.operator` for every non-public route of the
 * scope it is registered in, or answers 401. The tenant hook reads a different cookie and is
 * registered only in the `/api` scope, so neither side ever sees the other's session.
 */
export function registerOperatorSessionHook(scope: FastifyInstance, deps: Deps) {
  scope.decorateRequest('operator', null);
  scope.addHook('onRequest', async (request) => {
    if (request.routeOptions.url === undefined) return;
    if (request.routeOptions.config.public) return;
    const sessionId = request.cookies[OPERATOR_SESSION_COOKIE];
    const operator = sessionId ? await resumeOperatorSession(deps, sessionId) : null;
    if (!operator) throw new Refusal('unauthenticated', 'unauthenticated');
    request.operator = operator;
  });
}

export function operatorOf(request: FastifyRequest): OperatorActor {
  if (!request.operator) throw new Error('No operator on a route that needs a session');
  return request.operator;
}
