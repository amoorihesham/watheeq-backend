import type { FastifyInstance } from 'fastify';
import type { Deps } from '../deps.ts';
import { registerOperation } from '../platform/contract/register-operation.ts';
import {
  type FinishEnrolmentInput,
  finishOperatorEnrolment,
} from './commands/finish-operator-enrolment.ts';
import { startOperatorEnrolment } from './commands/start-operator-enrolment.ts';
import { OPERATOR_SESSION_COOKIE, operatorSessionCookieOptions } from './session-cookie.ts';

/**
 * The operator operations of this feature, registered in the operator host's scope (see
 * `registerOperatorScope`). Fastify has already checked each body against `contracts/operator.yaml`.
 */
export function registerOperatorRoutes(scope: FastifyInstance, deps: Deps) {
  const contract = scope.operatorContract;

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
}
