import type { IncomingMessage } from 'node:http';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Refusal } from '../../core/refusal.ts';

/**
 * Host routing (ADR 0014): a route answers only on the host name it is given. The name of the
 * constraint is `apiHost`; a route with no constraint answers on any host.
 */
export const HOST_CONSTRAINT = 'apiHost';

/** The host name of a `Host` header: lowercase, port removed, so `Localhost:3000` is `localhost`. */
export function hostNameOf(header: string | undefined): string | undefined {
  return header?.toLowerCase().replace(/:\d+$/, '');
}

/**
 * Fastify's own `host` constraint compares the header as sent, port included, so a request to
 * `localhost:3000` would miss a route for `localhost`. This one compares the name alone.
 */
export const hostConstraintStrategy = {
  name: HOST_CONSTRAINT,
  mustMatchWhenDerived: false,
  storage() {
    // Fastify hands in its own route handler type, which the package does not export.
    const routes = new Map<string, never>();
    return {
      get(host: string) {
        return routes.get(host) ?? null;
      },
      set(host: string, handler: never) {
        routes.set(host, handler);
      },
    };
  },
  deriveConstraint: (request: IncomingMessage) => hostNameOf(request.headers.host) ?? '',
  validate(value: unknown) {
    if (typeof value !== 'string') throw new Error('apiHost must be a string');
  },
};

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Set on every route of the operator scope, so the tenant session check skips it. */
    operator?: boolean;
  }
}

/** Every route registered after this, in this scope and below, answers only on `host`. */
export function constrainRoutesToHost(app: FastifyInstance, host: string, config = {}) {
  app.addHook('onRoute', (route) => {
    route.constraints = { ...route.constraints, [HOST_CONSTRAINT]: host };
    if (Object.keys(config).length > 0) route.config = { ...route.config, ...config };
  });
}

/**
 * The operator host's scope: routes registered by `routes` answer only on `operatorHost`, replies
 * carry the operator web origin's CORS headers, and a state-changing call must come from that
 * origin. Its session check arrives with the operator sign-in; until then the scope is empty.
 */
export function registerOperatorScope(
  app: FastifyInstance,
  options: { operatorHost: string; operatorOrigin: string },
  routes: (scope: FastifyInstance) => void = () => {},
) {
  const allowedOrigin = new URL(options.operatorOrigin).origin;
  app.register(async (scope) => {
    constrainRoutesToHost(scope, options.operatorHost, { operator: true });
    scope.addHook('onRequest', async (request: FastifyRequest) => {
      if (request.routeOptions.url === undefined) return;
      if (STATE_CHANGING.has(request.method) && request.headers.origin !== allowedOrigin)
        throw new Refusal('forbidden', 'origin_not_allowed');
    });
    routes(scope);
  });
}

const STATE_CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
