import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Actor } from '../core/actor.ts';
import { Refusal } from '../core/refusal.ts';
import type { Deps } from '../deps.ts';
import { hostNameOf } from '../platform/http/hosts.ts';
import { resumeSession } from './session.ts';
import { SESSION_COOKIE } from './session-cookie.ts';

const STATE_CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function registerSessionHook(app: FastifyInstance, deps: Deps) {
  const allowedOrigin = new URL(deps.config.APP_BASE_URL).origin;

  app.decorateRequest('actor', null);
  app.decorateRequest('tenantAccess', null);
  app.addHook('onRequest', async (request) => {
    if (request.routeOptions.url === undefined) return;
    // The operator host has its own Origin check and, later, its own session. The request's host
    // decides this: a route answers only on the host it is bound to, so no route setting can opt
    // a tenant route out.
    if (hostNameOf(request.headers.host) === deps.config.OPERATOR_API_HOST) return;
    if (STATE_CHANGING.has(request.method) && request.headers.origin !== allowedOrigin)
      throw new Refusal('forbidden', 'origin_not_allowed');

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
