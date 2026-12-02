import type { FastifyInstance } from 'fastify';
import { actorOf } from '../auth/session-hook.ts';
import type { Deps } from '../deps.ts';
import { registerOperation } from '../platform/contract/register-operation.ts';
import { getOversight, type OversightPeriod } from './get-oversight.ts';

/** The oversight operations. */
export function registerOversightRoutes(app: FastifyInstance, deps: Deps) {
  registerOperation(app, 'getOversight', async (request) =>
    // Fastify has checked the types and the date format against the contract; the dates are
    // judged against each other (`from` after `to`) by `getOversight`.
    getOversight(deps, actorOf(request), request.query as OversightPeriod),
  );
}
