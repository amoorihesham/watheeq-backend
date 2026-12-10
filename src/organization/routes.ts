import type { FastifyInstance } from 'fastify';
import { actorOf } from '../auth/session-hook.ts';
import type { Deps } from '../deps.ts';
import { registerOperation } from '../platform/contract/register-operation.ts';
import { addEmailDomain } from './commands/add-email-domain.ts';
import { removeEmailDomain } from './commands/remove-email-domain.ts';
import { updateCalendar } from './commands/update-calendar.ts';
import { getCalendar, getEmailDomain, listEmailDomains } from './settings.ts';

/** The organization operations: the tenant's own setup. */
export function registerOrganizationRoutes(app: FastifyInstance, deps: Deps) {
  registerOperation(app, 'listEmailDomains', async (request) =>
    listEmailDomains(deps, actorOf(request)),
  );

  registerOperation(app, 'addEmailDomain', async (request, reply) => {
    const actor = actorOf(request);
    const id = await addEmailDomain(deps, actor, request.body as { domain: string });
    return reply.code(201).send(await getEmailDomain(deps, actor, id));
  });

  registerOperation(app, 'removeEmailDomain', async (request, reply) => {
    const { id } = request.params as { id: string };
    await removeEmailDomain(deps, actorOf(request), { domainId: id });
    return reply.code(204).send();
  });

  registerOperation(app, 'getCalendar', async (request) => getCalendar(deps, actorOf(request)));

  registerOperation(app, 'updateCalendar', async (request) => {
    const actor = actorOf(request);
    await updateCalendar(deps, actor, request.body as Parameters<typeof updateCalendar>[2]);
    return getCalendar(deps, actor);
  });
}
