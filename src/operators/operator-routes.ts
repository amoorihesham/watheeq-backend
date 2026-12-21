import type { FastifyInstance } from 'fastify';
import { Refusal } from '../core/refusal.ts';
import type { Deps } from '../deps.ts';
import { registerOperation } from '../platform/contract/register-operation.ts';
import {
  type FinishEnrolmentInput,
  finishOperatorEnrolment,
} from './commands/finish-operator-enrolment.ts';
import { type OperatorLoginInput, operatorLogin } from './commands/login.ts';
import { operatorLogout } from './commands/logout.ts';
import { startOperatorEnrolment } from './commands/start-operator-enrolment.ts';
import { type ListOperatorEventsQuery, listOperatorEvents } from './list-operator-events.ts';
import { findOperatorMe } from './queries.ts';
import { OPERATOR_SESSION_COOKIE, operatorSessionCookieOptions } from './session-cookie.ts';
import { operatorOf, registerOperatorSessionHook } from './session-hook.ts';

/**
 * The operator operations of this feature, registered in the operator host's scope (see
 * `registerOperatorScope`). Fastify has already checked each body against `contracts/operator.yaml`.
 */
export function registerOperatorRoutes(scope: FastifyInstance, deps: Deps) {
  const contract = scope.operatorContract;
  registerOperatorSessionHook(scope, deps);

  registerOperation(
    scope,
    'startOperatorEnrolment',
    async (request) => startOperatorEnrolment(deps, request.body as { token: string }),
    contract,
  );

  registerOperation(
    scope,
    'finishOperatorEnrolment',
    async (request, reply) => {
      const { sessionId, operator } = await finishOperatorEnrolment(deps, {
        ...(request.body as FinishEnrolmentInput),
        ip: request.ip,
      });
      return reply
        .setCookie(OPERATOR_SESSION_COOKIE, sessionId, operatorSessionCookieOptions)
        .send(operator);
    },
    contract,
  );

  registerOperation(
    scope,
    'operatorLogin',
    async (request, reply) => {
      const { sessionId, operator } = await operatorLogin(deps, {
        ...(request.body as OperatorLoginInput),
        ip: request.ip,
      });
      return reply
        .setCookie(OPERATOR_SESSION_COOKIE, sessionId, operatorSessionCookieOptions)
        .send(operator);
    },
    contract,
  );

  registerOperation(
    scope,
    'getOperatorMe',
    async (request) => {
      const operator = await findOperatorMe(deps.db, operatorOf(request).operatorId);
      if (!operator) throw new Refusal('unauthenticated', 'unauthenticated');
      return operator;
    },
    contract,
  );

  registerOperation(
    scope,
    'operatorLogout',
    async (request, reply) => {
      const sessionId = request.cookies[OPERATOR_SESSION_COOKIE];
      if (!sessionId) throw new Error('The session hook let a logout through with no cookie');
      await operatorLogout(deps, { sessionId });
      return reply
        .clearCookie(OPERATOR_SESSION_COOKIE, operatorSessionCookieOptions)
        .code(204)
        .send();
    },
    contract,
  );

  registerOperation(
    scope,
    'listOperatorEvents',
    async (request) =>
      listOperatorEvents(deps, operatorOf(request), request.query as ListOperatorEventsQuery),
    contract,
  );
}
