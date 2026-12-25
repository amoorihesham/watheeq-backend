import cookie from '@fastify/cookie';
import type { FastifyInstance, FastifyServerOptions } from 'fastify';
import { registerAttachmentsRoutes } from './attachments/routes.ts';
import { registerAuditRoutes } from './audit/routes.ts';
import { registerAuthRoutes } from './auth/routes.ts';
import { registerSessionHook } from './auth/session-hook.ts';
import type { Deps } from './deps.ts';
import { registerLegalTeamRoutes } from './legal-team/routes.ts';
import { registerNotificationsRoutes } from './notifications/routes.ts';
import { registerOperatorRoutes } from './operators/operator-routes.ts';
import { registerOperatorSessionHook } from './operators/session-hook.ts';
import { registerOrganizationOperatorRoutes } from './organization/operator-routes.ts';
import { registerReadOnlyGate } from './organization/read-only-gate.ts';
import { registerOrganizationRoutes } from './organization/routes.ts';
import { registerOversightRoutes } from './oversight/routes.ts';
import { createHttpApp } from './platform/http/http-app.ts';
import { registerOriginCheck } from './platform/http/origin-check.ts';
import { registerPrivacyRoutes } from './privacy/routes.ts';
import { registerRequestsRoutes } from './requests/routes.ts';
import { registerUsersRoutes } from './users/routes.ts';

/** How this app runs, as opposed to the parts it runs with; the sweep and scripts have no logger rule. */
export type AppOptions = {
  logger?: FastifyServerOptions['logger'];
};

/**
 * Builds the Fastify app from the parts it is given: the HTTP rules, then each feature's routes.
 * The path picks the side (ADR 0018). Each side's session hook is registered in its own scope, so
 * a route belongs inside one of the two scopes: outside them nothing checks who is calling.
 */
export function buildApp(deps: Deps, { logger = false }: AppOptions = {}): FastifyInstance {
  const app = createHttpApp({ now: deps.now, logger });

  app.register(cookie);
  registerOriginCheck(app, deps.config);
  app.register(
    async (scope) => {
      registerSessionHook(scope, deps);
      registerReadOnlyGate(scope);
      registerTenantRoutes(scope, deps);
    },
    { prefix: '/api' },
  );
  app.register(
    async (scope) => {
      registerOperatorSessionHook(scope, deps);
      registerOperatorRoutes(scope, deps);
      registerOrganizationOperatorRoutes(scope, deps);
    },
    { prefix: '/op' },
  );

  return app;
}

function registerTenantRoutes(scope: FastifyInstance, deps: Deps) {
  registerAuthRoutes(scope, deps);
  registerAttachmentsRoutes(scope, deps);
  registerRequestsRoutes(scope, deps);
  registerOversightRoutes(scope, deps);
  registerUsersRoutes(scope, deps);
  registerNotificationsRoutes(scope, deps);
  registerOrganizationRoutes(scope, deps);
  registerAuditRoutes(scope, deps);
  registerLegalTeamRoutes(scope, deps);
  registerPrivacyRoutes(scope, deps);
}
