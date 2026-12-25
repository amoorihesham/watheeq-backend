import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import type { FastifyInstance, FastifyRequest, FastifyServerOptions } from 'fastify';
import { registerAttachmentsRoutes } from './attachments/routes.ts';
import { registerAuditRoutes } from './audit/routes.ts';
import { registerAuthRoutes } from './auth/routes.ts';
import { registerSessionHook } from './auth/session-hook.ts';
import { Refusal } from './core/refusal.ts';
import type { Deps } from './deps.ts';
import { registerLegalTeamRoutes } from './legal-team/routes.ts';
import { registerNotificationsRoutes } from './notifications/routes.ts';
import { registerOperatorRoutes } from './operators/operator-routes.ts';
import { registerOperatorSessionHook } from './operators/session-hook.ts';
import { registerOrganizationOperatorRoutes } from './organization/operator-routes.ts';
import { registerReadOnlyGate } from './organization/read-only-gate.ts';
import { registerOrganizationRoutes } from './organization/routes.ts';
import { registerOversightRoutes } from './oversight/routes.ts';
import { constrainRoutesToHost, hostNameOf, registerOperatorScope } from './platform/http/hosts.ts';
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

  const { API_HOST, OPERATOR_API_HOST } = deps.config;
  const tenantOrigin = new URL(deps.config.APP_BASE_URL).origin;
  const operatorOrigin = new URL(deps.config.OPERATOR_APP_BASE_URL).origin;

  // A host that is neither API host gets 404 for everything, a CORS preflight included.
  app.addHook('onRequest', async (request) => {
    const host = hostNameOf(request.headers.host);
    if (host !== API_HOST && host !== OPERATOR_API_HOST)
      throw new Refusal('not_found', 'not_found');
  });
  // Each host allows only its own web origin.
  app.register(cors, {
    delegator: async (request: FastifyRequest) => ({
      origin:
        hostNameOf(request.headers.host) === OPERATOR_API_HOST ? operatorOrigin : tenantOrigin,
      methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
      credentials: true,
    }),
  });
  // Every route below is a tenant route; the operator scope narrows its own routes to its host.
  constrainRoutesToHost(app, API_HOST);
  app.register(cookie);
  registerSessionHook(app, deps);
  registerReadOnlyGate(app, deps);
  // Each side answers at its bare paths and under its prefix until the callers have moved
  // (ADR 0018); the '' entries go away then.
  for (const prefix of ['', '/api']) {
    app.register(async (scope) => registerTenantRoutes(scope, deps), { prefix });
  }
  for (const prefix of ['', '/op']) {
    app.register(
      async (prefixed) => {
        registerOperatorScope(
          prefixed,
          { operatorHost: OPERATOR_API_HOST, operatorOrigin },
          (scope) => {
            registerOperatorSessionHook(scope, deps);
            registerOperatorRoutes(scope, deps);
            registerOrganizationOperatorRoutes(scope, deps);
          },
        );
      },
      { prefix },
    );
  }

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
