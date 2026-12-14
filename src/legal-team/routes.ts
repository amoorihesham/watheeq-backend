import type { FastifyInstance } from 'fastify';
import { actorOf } from '../auth/session-hook.ts';
import type { Deps } from '../deps.ts';
import { registerOperation } from '../platform/contract/register-operation.ts';
import { createSection } from './commands/create-section.ts';
import { deleteSection } from './commands/delete-section.ts';
import { updateSection } from './commands/update-section.ts';
import type { SectionInput } from './core/section-rules.ts';
import { listSections, readSection } from './list-sections.ts';

/** The legal-team operations: sections. */
export function registerLegalTeamRoutes(app: FastifyInstance, deps: Deps) {
  registerOperation(app, 'listSections', async (request) => listSections(deps, actorOf(request)));

  registerOperation(app, 'createSection', async (request, reply) => {
    const actor = actorOf(request);
    const id = await createSection(deps, actor, request.body as SectionInput);
    return reply.code(201).send(await readSection(deps, actor.tenantId, id));
  });

  registerOperation(app, 'updateSection', async (request) => {
    const actor = actorOf(request);
    const { id } = request.params as { id: string };
    await updateSection(deps, actor, id, request.body as SectionInput);
    return readSection(deps, actor.tenantId, id);
  });

  registerOperation(app, 'deleteSection', async (request, reply) => {
    const { id } = request.params as { id: string };
    await deleteSection(deps, actorOf(request), id);
    return reply.code(204).send();
  });
}
