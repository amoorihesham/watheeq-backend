import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { Actor } from '../../core/actor.ts';
import type { OperatorActor } from '../../core/operator-actor.ts';
import type { TenantAccess } from '../../organization/core/tenant-lifecycle.ts';
import { type Contract, loadContract } from '../contract/contract.ts';
import { inputValidatorOptions } from '../contract/register-operation.ts';
import type { Now } from '../time/now.ts';
import { clientErrorHandler, frameworkErrors, registerErrorHandler } from './error-handler.ts';
import { HOST_CONSTRAINT, hostConstraintStrategy } from './hosts.ts';
import { withLogRules } from './logging.ts';

declare module 'fastify' {
  interface FastifyInstance {
    /** The injected clock; routes read time only through this. */
    now: Now;
    /** The loaded `contracts/openapi.yaml`; routes take their input schemas from it by operationId. */
    contract: Contract;
    /** The loaded `contracts/operator.yaml`, for the routes of the operator scope. */
    operatorContract: Contract;
  }
  interface FastifyContextConfig {
    public?: boolean;
    /** The contract's `x-when-read-only: allowed`: the operation still answers in a suspended or read-only tenant. */
    allowedWhenReadOnly?: boolean;
  }
  interface FastifyRequest {
    actor: Actor | null;
    /** What the actor's tenant allows right now, read with the session; null when there is no actor. */
    tenantAccess: TenantAccess | null;
    /** The signed-in operator on the operator host; null until that scope's session hook sets it. */
    operator: OperatorActor | null;
  }
}

/**
 * The Fastify app with every HTTP rule and no feature routes: the contract's validator settings,
 * the error handler, the log rules, and the clock. `app.ts` adds the features; platform tests use
 * this directly, so they register stand-in routes without colliding with real ones.
 */
export function createHttpApp({
  now,
  logger = false,
}: {
  now: Now;
  logger?: FastifyServerOptions['logger'];
}): FastifyInstance {
  const app = Fastify({
    logger: withLogRules(logger),
    frameworkErrors,
    clientErrorHandler,
    ajv: inputValidatorOptions,
    routerOptions: { constraints: { [HOST_CONSTRAINT]: hostConstraintStrategy } },
  });

  app.decorate('now', now);
  app.decorate('contract', loadContract());
  app.decorate('operatorContract', loadContract('operator'));
  // Every JSON operation reads only application/json; a text body is unreadable, not a string to validate.
  app.removeContentTypeParser('text/plain');
  registerErrorHandler(app);

  return app;
}
