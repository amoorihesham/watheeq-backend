import type { FastifyInstance } from 'fastify';
import { actorOf } from '../auth/session-hook.ts';
import type { Deps } from '../deps.ts';
import { registerOperation } from '../platform/contract/register-operation.ts';
import { type AcceptInput, acceptRequest } from './commands/accept-request.ts';
import { approveRequest } from './commands/approve-request.ts';
import { type ChangeRequesterInput, changeRequester } from './commands/change-requester.ts';
import { type CloseInput, closeRequest } from './commands/close-request.ts';
import { type CreateRequestInput, createRequest } from './commands/create-request.ts';
import { deleteRequest } from './commands/delete-request.ts';
import { editRequestInTriage, type TriageEditInput } from './commands/edit-request-in-triage.ts';
import { endCourtWait } from './commands/end-court-wait.ts';
import { lookupRequester } from './commands/lookup-requester.ts';
import { type MoveStageInput, moveRequestStage } from './commands/move-request-stage.ts';
import { type PostMessageInput, postMessage } from './commands/post-message.ts';
import { type ReassignInput, reassignRequest } from './commands/reassign-request.ts';
import { type RejectInput, rejectRequest } from './commands/reject-request.ts';
import { type SendBackInput, sendBackRequest } from './commands/send-back-request.ts';
import { type CourtWaitInput, startCourtWait } from './commands/start-court-wait.ts';
import { withdrawRequest } from './commands/withdraw-request.ts';
import { serviceTypesFor } from './core/service-types.ts';
import { getRequestHistory, type RequestHistoryQuery } from './history.ts';
import { type ListRequestsQuery, listRequests } from './list-requests.ts';
import { getMessage, type ListMessagesQuery, listMessages } from './messages.ts';
import { getRequestDetail } from './request-detail.ts';

/** The requests operations. */
export function registerRequestsRoutes(app: FastifyInstance, deps: Deps) {
  registerOperation(app, 'listServiceTypes', async (request) => ({
    items: serviceTypesFor(actorOf(request).permissions),
  }));

  registerOperation(app, 'createRequest', async (request, reply) => {
    const created = await createRequest(deps, actorOf(request), request.body as CreateRequestInput);
    return reply.code(201).send(created);
  });

  registerOperation(app, 'lookupRequester', async (request) =>
    lookupRequester(deps, actorOf(request), request.query as { email: string }),
  );

  registerOperation(app, 'listRequests', async (request) =>
    listRequests(deps, actorOf(request), request.query as ListRequestsQuery),
  );

  registerOperation(app, 'getRequest', async (request) => {
    const { id } = request.params as { id: string };
    return getRequestDetail(deps, actorOf(request), id);
  });

  registerOperation(app, 'editRequestInTriage', async (request) => {
    const actor = actorOf(request);
    const { id } = request.params as { id: string };
    await editRequestInTriage(deps, actor, id, request.body as TriageEditInput);
    return getRequestDetail(deps, actor, id);
  });

  registerOperation(app, 'acceptRequest', async (request) => {
    const actor = actorOf(request);
    const { id } = request.params as { id: string };
    await acceptRequest(deps, actor, id, request.body as AcceptInput);
    return getRequestDetail(deps, actor, id);
  });

  registerOperation(app, 'rejectRequest', async (request) => {
    const actor = actorOf(request);
    const { id } = request.params as { id: string };
    await rejectRequest(deps, actor, id, request.body as RejectInput);
    return getRequestDetail(deps, actor, id);
  });

  registerOperation(app, 'reassignRequest', async (request) => {
    const actor = actorOf(request);
    const { id } = request.params as { id: string };
    await reassignRequest(deps, actor, id, request.body as ReassignInput);
    return getRequestDetail(deps, actor, id);
  });

  registerOperation(app, 'changeRequester', async (request) => {
    const actor = actorOf(request);
    const { id } = request.params as { id: string };
    await changeRequester(deps, actor, id, request.body as ChangeRequesterInput);
    return getRequestDetail(deps, actor, id);
  });

  registerOperation(app, 'moveRequestStage', async (request) => {
    const actor = actorOf(request);
    const { id } = request.params as { id: string };
    await moveRequestStage(deps, actor, id, request.body as MoveStageInput);
    return getRequestDetail(deps, actor, id);
  });

  registerOperation(app, 'closeRequest', async (request) => {
    const actor = actorOf(request);
    const { id } = request.params as { id: string };
    await closeRequest(deps, actor, id, request.body as CloseInput);
    return getRequestDetail(deps, actor, id);
  });

  registerOperation(app, 'approveRequest', async (request) => {
    const actor = actorOf(request);
    const { id } = request.params as { id: string };
    await approveRequest(deps, actor, id);
    return getRequestDetail(deps, actor, id);
  });

  registerOperation(app, 'sendBackRequest', async (request) => {
    const actor = actorOf(request);
    const { id } = request.params as { id: string };
    await sendBackRequest(deps, actor, id, request.body as SendBackInput);
    return getRequestDetail(deps, actor, id);
  });

  registerOperation(app, 'withdrawRequest', async (request) => {
    const actor = actorOf(request);
    const { id } = request.params as { id: string };
    await withdrawRequest(deps, actor, id);
    return getRequestDetail(deps, actor, id);
  });

  registerOperation(app, 'startCourtWait', async (request) => {
    const actor = actorOf(request);
    const { id } = request.params as { id: string };
    await startCourtWait(deps, actor, id, request.body as CourtWaitInput);
    return getRequestDetail(deps, actor, id);
  });

  registerOperation(app, 'endCourtWait', async (request) => {
    const actor = actorOf(request);
    const { id } = request.params as { id: string };
    await endCourtWait(deps, actor, id);
    return getRequestDetail(deps, actor, id);
  });

  registerOperation(app, 'deleteRequest', async (request, reply) => {
    const { id } = request.params as { id: string };
    await deleteRequest(deps, actorOf(request), id);
    return reply.code(204).send();
  });

  registerOperation(app, 'listMessages', async (request) => {
    const { id } = request.params as { id: string };
    return listMessages(deps, actorOf(request), id, request.query as ListMessagesQuery);
  });

  registerOperation(app, 'getRequestHistory', async (request) => {
    const { id } = request.params as { id: string };
    return getRequestHistory(deps, actorOf(request), id, request.query as RequestHistoryQuery);
  });

  registerOperation(app, 'postMessage', async (request, reply) => {
    const actor = actorOf(request);
    const { id } = request.params as { id: string };
    const messageId = await postMessage(deps, actor, id, request.body as PostMessageInput);
    return reply.code(201).send(await getMessage(deps, actor, id, messageId));
  });
}
