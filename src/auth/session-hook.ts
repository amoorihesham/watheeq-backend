import type { FastifyInstance } from 'fastify';
import { Refusal } from '../core/refusal.ts';
import type { Deps } from '../deps.ts';
import { resumeSession } from './session.ts';

const STATE_CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function registerSessionHook(app: FastifyInstance, deps: Deps) {
  const allowedOrigin = new URL(deps.config.APP_BASE_URL).origin;

  app.decorateRequest('actor', null);
  app.addHook('onRequest', async (request) => {
    if (request.routeOptions.url === undefined) return;
    if (STATE_CHANGING.has(request.method) && request.headers.origin !== allowedOrigin)
      throw new Refusal('forbidden', 'origin_not_allowed');

    if (request.routeOptions.config.public) return;
    const sessionId = request.cookies.watheeq_session;
    const actor = sessionId ? await resumeSession(deps, sessionId) : null;
    if (!actor) throw new Refusal('unauthenticated', 'unauthenticated');
    request.actor = actor;
  });
}
