import type { FastifyInstance } from 'fastify';
import { actorOf } from '../auth/session-hook.ts';
import type { Deps } from '../deps.ts';
import { registerOperation } from '../platform/contract/register-operation.ts';
import { decideErasureRequest, type ErasureInput } from './commands/decide-erasure-request.ts';
import { listErasureRequests } from './list-erasure-requests.ts';

/** The privacy operations. */
export function registerPrivacyRoutes(app: FastifyInstance, deps: Deps) {
  registerOperation(app, 'listErasureRequests', async (request) =>
    listErasureRequests(deps, actorOf(request)),
  );
  registerOperation(app, 'decideErasureRequest', async (request, reply) => {
    const decision = await decideErasureRequest(
      deps,
      actorOf(request),
      request.body as ErasureInput,
    );
    return reply.code(201).send(decision);
  });
}
