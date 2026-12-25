import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Actor } from '../core/actor.ts';
import { Refusal } from '../core/refusal.ts';
import type { Deps } from '../deps.ts';
import { resumeSession } from './session.ts';
import { SESSION_COOKIE } from './session-cookie.ts';

export function registerSessionHook(app: FastifyInstance, deps: Deps) {
  app.decorateRequest('actor', null);
  app.decorateRequest('tenantAccess', null);
  app.addHook('onRequest', async (request) => {
    if (request.routeOptions.url === undefined) return;
    if (request.routeOptions.config.public) return;
    const sessionId = request.cookies[SESSION_COOKIE];
    const session = sessionId ? await resumeSession(deps, sessionId) : null;
    if (!session) throw new Refusal('unauthenticated', 'unauthenticated');
    request.actor = session.actor;
    request.tenantAccess = session.access;
  });
}

export function actorOf(request: FastifyRequest): Actor {
  if (!request.actor) throw new Error('No actor on a route that needs a session');
  return request.actor;
}
