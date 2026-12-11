import type { FastifyInstance } from 'fastify';
import { actorOf } from '../auth/session-hook.ts';
import type { Deps } from '../deps.ts';
import { registerOperation } from '../platform/contract/register-operation.ts';
import { type ListAuditEventsQuery, listAuditEvents } from './list-audit-events.ts';

/** The audit operations. */
export function registerAuditRoutes(app: FastifyInstance, deps: Deps) {
  registerOperation(app, 'listAuditEvents', async (request) =>
    listAuditEvents(deps, actorOf(request), request.query as ListAuditEventsQuery),
  );
}
