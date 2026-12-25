import type { FastifyInstance } from 'fastify';
import { Refusal } from '../../core/refusal.ts';
import type { Config } from '../config/config.ts';

const STATE_CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * A state-changing call on any route registered after this, public or not, must carry the web
 * app's origin (ADR 0018). It is an `onRequest` hook of the whole app, so it runs before the
 * session check. An unknown URL has no route and stays 404.
 */
export function registerOriginCheck(app: FastifyInstance, config: Pick<Config, 'APP_BASE_URL'>) {
  const allowedOrigin = new URL(config.APP_BASE_URL).origin;
  app.addHook('onRequest', async (request) => {
    if (request.routeOptions.url === undefined) return;
    if (STATE_CHANGING.has(request.method) && request.headers.origin !== allowedOrigin)
      throw new Refusal('forbidden', 'origin_not_allowed');
  });
}
