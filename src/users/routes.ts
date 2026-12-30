import type { FastifyInstance } from 'fastify';
import { actorOf } from '../auth/session-hook.ts';
import type { Role } from '../core/permissions.ts';
import type { Deps } from '../deps.ts';
import { registerOperation } from '../platform/contract/register-operation.ts';
import { appointGc } from './commands/appoint-gc.ts';
import { deactivateUser } from './commands/deactivate-user.ts';
import { endOutgoingGc } from './commands/end-outgoing-gc.ts';
import { grantRole } from './commands/grant-role.ts';
import { type InviteUserInput, inviteUser } from './commands/invite-user.ts';
import { reactivateUser } from './commands/reactivate-user.ts';
import { removeRole } from './commands/remove-role.ts';
import { resendInvitation } from './commands/resend-invitation.ts';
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
  registerOperation(app, 'resendInvitation', async (request) => {
    const actor = actorOf(request);
    const { id } = request.params as { id: string };
    await resendInvitation(deps, actor, id);
    return readUser(deps, actor.tenantId, id);
  });
  registerOperation(app, 'grantRole', async (request) => {
    const actor = actorOf(request);
    const { id } = request.params as { id: string };
    await grantRole(deps, actor, id, (request.body as { role: Role }).role);
    return readUser(deps, actor.tenantId, id);
  });
  registerOperation(app, 'removeRole', async (request) => {
    const actor = actorOf(request);
    const { id, role } = request.params as { id: string; role: Role };
    await removeRole(deps, actor, id, role);
    return readUser(deps, actor.tenantId, id);
  });
  registerOperation(app, 'appointGc', async (request) => {
    const actor = actorOf(request);
    const { userId } = request.body as { userId: string };
    await appointGc(deps, actor, userId);
    return readUser(deps, actor.tenantId, userId);
  });
  registerOperation(app, 'endOutgoingGc', async (request, reply) => {
    await endOutgoingGc(deps, actorOf(request));
    return reply.code(204).send();
  });
  registerOperation(app, 'deactivateUser', async (request) => {
    const actor = actorOf(request);
    const { id } = request.params as { id: string };
    await deactivateUser(deps, actor, id);
    return readUser(deps, actor.tenantId, id);
  });
  registerOperation(app, 'reactivateUser', async (request) => {
    const actor = actorOf(request);
    const { id } = request.params as { id: string };
    await reactivateUser(deps, actor, id);
    return readUser(deps, actor.tenantId, id);
  });
}
