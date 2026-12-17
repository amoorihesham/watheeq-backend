import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import type { FastifyInstance, FastifyServerOptions } from 'fastify';
import { registerAttachmentsRoutes } from './attachments/routes.ts';
import { registerAuditRoutes } from './audit/routes.ts';
import { registerAuthRoutes } from './auth/routes.ts';
import { registerSessionHook } from './auth/session-hook.ts';
import type { Deps } from './deps.ts';
import { registerLegalTeamRoutes } from './legal-team/routes.ts';
import { registerNotificationsRoutes } from './notifications/routes.ts';
import { registerOrganizationRoutes } from './organization/routes.ts';
import { registerOversightRoutes } from './oversight/routes.ts';
import { createHttpApp } from './platform/http/http-app.ts';
import { registerPrivacyRoutes } from './privacy/routes.ts';
import { registerRequestsRoutes } from './requests/routes.ts';
import { registerUsersRoutes } from './users/routes.ts';

/** How this app runs, as opposed to the parts it runs with; the sweep and scripts have no logger rule. */
export type AppOptions = {
  logger?: FastifyServerOptions['logger'];
};

/** Builds the Fastify app from the parts it is given: the HTTP rules, then each feature's routes. */
export function buildApp(deps: Deps, { logger = false }: AppOptions = {}): FastifyInstance {
  const app = createHttpApp({ now: deps.now, logger });

  app.register(cors, {
    origin: deps.config.APP_BASE_URL,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
    credentials: true,
  });
  app.register(cookie);
  registerSessionHook(app, deps);
  registerAuthRoutes(app, deps);
  registerAttachmentsRoutes(app, deps);
  registerRequestsRoutes(app, deps);
  registerOversightRoutes(app, deps);
  registerUsersRoutes(app, deps);
  registerNotificationsRoutes(app, deps);
  registerOrganizationRoutes(app, deps);
  registerAuditRoutes(app, deps);
  registerLegalTeamRoutes(app, deps);
  registerPrivacyRoutes(app, deps);

  return app;
}
