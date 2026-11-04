import type { Duplex } from 'node:stream';
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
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

/** Fastify's own 4xx errors (malformed JSON, body too large, unsupported or unreadable body). */
function isClientError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'statusCode' in error &&
    typeof error.statusCode === 'number' &&
    error.statusCode >= 400 &&
    error.statusCode < 500
  );
}

const URL_ERRORS = new Set(['FST_ERR_BAD_URL', 'FST_ERR_MAX_PARAM_LENGTH']);

/**
 * Errors Fastify raises before routing. A URL that cannot be decoded, or a path parameter past
 * the length cap, cannot be an address, so it reads as a resource that does not exist.
 */
function frameworkErrors(
  error: Error & { code?: string },
  request: FastifyRequest,
  reply: FastifyReply,
): void {
  const answer = URL_ERRORS.has(String(error.code))
    ? problem(404, 'not_found')
    : problem(500, 'internal_error');
  if (answer.status === 500) request.log.error({ err: error }, 'framework error');
  reply.code(answer.status).type('application/problem+json').send(answer);
}

/**
 * Bytes Node's HTTP parser cannot read as a request (a broken request line, oversized headers,
 * a read timeout) never reach Fastify's routing; the socket gets a raw 400 `bad_request` problem.
 */
function clientErrorHandler(error: Error & { code?: string }, socket: Duplex): void {
  if (error.code === 'ECONNRESET' || socket.destroyed) return;
  if (socket.writable) {
    const body = JSON.stringify(problem(400, 'bad_request'));
    socket.write(
      'HTTP/1.1 400 Bad Request\r\n' +
        'Content-Type: application/problem+json; charset=utf-8\r\n' +
        `Content-Length: ${Buffer.byteLength(body)}\r\n` +
        'Connection: close\r\n\r\n' +
        body,
    );
  }
  socket.destroy(error);
}

export function buildApp({ now, logger = false }: AppOptions): FastifyInstance {
  const app = Fastify({
    logger: withLogRules(logger),
    frameworkErrors,
    clientErrorHandler,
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
  // Every JSON operation reads only application/json; a text body is unreadable, not a string to validate.
  app.removeContentTypeParser('text/plain');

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
    } else if (isClientError(error)) {
      // The server cannot read the request; one answer whatever Fastify's own status was.
      // A route that owns a 4xx of its own (the upload's 413 `file_too_large`) throws HttpProblem.
      answer = problem(400, 'bad_request');
    } else {
      request.log.error({ err: error }, 'unhandled error');
      answer = problem(500, 'internal_error');
    }
    reply.code(answer.status).type('application/problem+json').send(answer);
  });

  return app;
}
