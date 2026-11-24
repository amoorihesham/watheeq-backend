import type { FastifyInstance } from 'fastify';
import { actorOf } from '../auth/session-hook.ts';
import type { Deps } from '../deps.ts';
import { registerOperation } from '../platform/contract/register-operation.ts';
import { markNotificationRead } from './commands/mark-notification-read.ts';
import { type ListNotificationsQuery, listNotifications } from './list-notifications.ts';

/** The notifications operations: the caller's own in-app alerts. */
export function registerNotificationsRoutes(app: FastifyInstance, deps: Deps) {
  registerOperation(app, 'listNotifications', async (request) =>
    listNotifications(deps, actorOf(request), request.query as ListNotificationsQuery),
  );

  registerOperation(app, 'markNotificationRead', async (request, reply) => {
    const { id } = request.params as { id: string };
    await markNotificationRead(deps, actorOf(request), { notificationId: id });
    return reply.code(204).send();
  });
}
