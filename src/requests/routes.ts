import type { FastifyInstance } from 'fastify';
import { actorOf } from '../auth/session-hook.ts';
import type { Deps } from '../deps.ts';
import { registerOperation } from '../platform/contract/register-operation.ts';
import { serviceTypesFor } from './core/service-types.ts';

/** The requests operations. */
export function registerRequestsRoutes(app: FastifyInstance, _deps: Deps) {
  registerOperation(app, 'listServiceTypes', async (request) => ({
    items: serviceTypesFor(actorOf(request).permissions),
  }));
}
