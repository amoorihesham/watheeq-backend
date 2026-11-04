import Fastify, {
  type FastifyInstance,
  type FastifyRequest,
  type FastifyServerOptions,
} from 'fastify';
import type { Now } from './clock.ts';
import { type Contract, loadContract } from './contract/contract.ts';
import { type SchemaError, toFieldErrors } from './contract/field-errors.ts';
import { HttpProblem, type Problem, problem } from './problem.ts';

declare module 'fastify' {
  interface FastifyInstance {
    /** The injected clock; routes read time only through this. */
    now: Now;
    /** The loaded `contracts/openapi.yaml`; routes take their input schemas from it by operationId. */
    contract: Contract;
  }
}

export type AppOptions = {
  now: Now;
  logger?: FastifyServerOptions['logger'];
};

/** The request as logged: no caller IP or port, because logs carry IDs only (design.md, Logging). */
export function serializeRequest(request: FastifyRequest) {
  return { method: request.method, url: request.url };
}

type LoggerOption = NonNullable<FastifyServerOptions['logger']>;

function withLogRules(logger: FastifyServerOptions['logger']): LoggerOption {
  if (logger === undefined || logger === false) return false;
  const options = logger === true ? {} : logger;
  return { ...options, serializers: { ...options.serializers, req: serializeRequest } };
}

type ValidationError = { validation: SchemaError[]; validationContext?: unknown };

function isValidationError(error: unknown): error is ValidationError {
  return (
    typeof error === 'object' &&
    error !== null &&
    'validation' in error &&
    Array.isArray(error.validation)
  );
}

export function buildApp({ now, logger = false }: AppOptions): FastifyInstance {
  const app = Fastify({
    logger: withLogRules(logger),
    ajv: {
      customOptions: {
        // Report every bad field at once, as the contract's `errors` list promises.
        allErrors: true,
        // Never fix up input silently: a wrong type is `invalid_type`, an extra key is `unknown_field`.
        coerceTypes: false,
        removeAdditional: false,
        allowUnionTypes: true,
        // OpenAPI's `example` is documentation, not a validation rule.
        keywords: ['example'],
      },
    },
  });

  app.decorate('now', now);
  app.decorate('contract', loadContract());

  app.setNotFoundHandler((_request, reply) => {
    reply.code(404).type('application/problem+json').send(problem(404, 'not_found'));
  });

  app.setErrorHandler((error, request, reply) => {
    let answer: Problem;
    if (error instanceof HttpProblem) {
      answer = problem(error.status, error.code, error.errors);
    } else if (isValidationError(error) && error.validationContext === 'params') {
      // A malformed path parameter names nothing that exists, so it reads as any unseen resource.
      answer = problem(404, 'not_found');
    } else if (isValidationError(error)) {
      try {
        answer = problem(422, 'validation_failed', toFieldErrors(error.validation));
      } catch (mapError) {
        // An Ajv error with no contract code: a bug to fix, never a code to invent.
        request.log.error({ err: mapError }, 'unmapped validation error');
        answer = problem(500, 'internal_error');
      }
    } else {
      // Fastify's own client errors (malformed JSON, body too large) keep their status.
      const status =
        typeof error === 'object' &&
        error !== null &&
        'statusCode' in error &&
        typeof error.statusCode === 'number' &&
        error.statusCode >= 400 &&
        error.statusCode < 500
          ? error.statusCode
          : 500;
      if (status === 500) request.log.error({ err: error }, 'unhandled error');
      answer = problem(status, status === 500 ? 'internal_error' : 'bad_request');
    }
    reply.code(answer.status).type('application/problem+json').send(answer);
  });

  return app;
}
