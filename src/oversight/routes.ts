import type { FastifyInstance } from 'fastify';
import { actorOf } from '../auth/session-hook.ts';
import type { Deps } from '../deps.ts';
import { registerOperation } from '../platform/contract/register-operation.ts';
import { getOversight } from './get-oversight.ts';

/** The oversight operations. */
export function registerOversightRoutes(app: FastifyInstance, deps: Deps) {
  registerOperation(app, 'getOversight', async (request) => getOversight(deps, actorOf(request)));
}
