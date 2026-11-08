import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { Deps } from './deps.ts';
import { type Contract, loadContract } from './platform/contract/contract.ts';
import { inputValidatorOptions } from './platform/contract/register-operation.ts';
import {
  clientErrorHandler,
  frameworkErrors,
  registerErrorHandler,
} from './platform/http/error-handler.ts';
import { withLogRules } from './platform/http/logging.ts';
import type { Now } from './platform/time/now.ts';

declare module 'fastify' {
  interface FastifyInstance {
    /** The injected clock; routes read time only through this. */
    now: Now;
    /** The loaded `contracts/openapi.yaml`; routes take their input schemas from it by operationId. */
    contract: Contract;
  }
}

/** How this app runs, as opposed to the parts it runs with; the sweep and scripts have no logger rule. */
export type AppOptions = {
  logger?: FastifyServerOptions['logger'];
};

/** Builds the Fastify app from the parts it is given; every behavior lives in the parts. */
export function buildApp({ now }: Deps, { logger = false }: AppOptions = {}): FastifyInstance {
  const app = Fastify({
    logger: withLogRules(logger),
    frameworkErrors,
    clientErrorHandler,
    ajv: inputValidatorOptions,
  });

  app.decorate('now', now);
  app.decorate('contract', loadContract());
  // Every JSON operation reads only application/json; a text body is unreadable, not a string to validate.
  app.removeContentTypeParser('text/plain');
  registerErrorHandler(app);

  return app;
}
