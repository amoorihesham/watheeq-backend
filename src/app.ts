import cookie from '@fastify/cookie';
import type { FastifyInstance, FastifyServerOptions } from 'fastify';
import { registerAuthRoutes } from './auth/routes.ts';
import { registerSessionHook } from './auth/session-hook.ts';
import type { Deps } from './deps.ts';
import { createHttpApp } from './platform/http/http-app.ts';

/** How this app runs, as opposed to the parts it runs with; the sweep and scripts have no logger rule. */
export type AppOptions = {
  logger?: FastifyServerOptions['logger'];
};

/** Builds the Fastify app from the parts it is given: the HTTP rules, then each feature's routes. */
export function buildApp(deps: Deps, { logger = false }: AppOptions = {}): FastifyInstance {
  const app = createHttpApp({ now: deps.now, logger });
  app.register(cookie);
  registerSessionHook(app, deps);
  registerAuthRoutes(app, deps);

  return app;
}
