import type { FastifyInstance } from 'fastify';
import { actorOf } from '../auth/session-hook.ts';
import type { Deps } from '../deps.ts';
import { registerOperation } from '../platform/contract/register-operation.ts';
import { type InviteUserInput, inviteUser } from './commands/invite-user.ts';
import { getUser, readUser } from './get-user.ts';
import { type ListUsersQuery, listUsers } from './list-users.ts';

/** The users operations. */
export function registerUsersRoutes(app: FastifyInstance, deps: Deps) {
  registerOperation(app, 'listUsers', async (request) =>
    listUsers(deps, actorOf(request), request.query as ListUsersQuery),
  );
  registerOperation(app, 'getUser', async (request) =>
    getUser(deps, actorOf(request), (request.params as { id: string }).id),
  );
  registerOperation(app, 'inviteUser', async (request, reply) => {
    const actor = actorOf(request);
    const id = await inviteUser(deps, actor, request.body as InviteUserInput);
    return reply.code(201).send(await readUser(deps, actor.tenantId, id));
  });
}
