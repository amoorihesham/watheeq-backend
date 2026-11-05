import type { Duplex } from 'node:stream';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Refusal, type RefusalKind } from '../../core/refusal.ts';
import { type SchemaError, toFieldErrors } from '../contract/field-errors.ts';
import { type Problem, problem } from './problem.ts';

/** The one place a refusal's kind becomes an HTTP status (codebase.md section 5). */
export const STATUS_BY_KIND: Readonly<Record<RefusalKind, number>> = {
  bad_request: 400,
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  too_large: 413,
  invalid: 422,
  rate_limited: 429,
};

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

function send(reply: FastifyReply, answer: Problem): void {
  reply.code(answer.status).type('application/problem+json').send(answer);
}

/**
 * Turns anything a route or hook throws into a contract problem.
 * A `Refusal` is the system saying no and is logged at `info`; anything unrecognised is a defect,
 * answered `500 internal_error` with no detail and logged at `error` with its stack.
 */
function handleError(error: FastifyError, request: FastifyRequest, reply: FastifyReply): void {
  if (error instanceof Refusal) {
    request.log.info({ kind: error.kind, code: error.code }, 'refused');
    if (error.retryAfterSeconds !== null) reply.header('retry-after', error.retryAfterSeconds);
    send(reply, problem(STATUS_BY_KIND[error.kind], error.code, error.errors));
  } else if (isValidationError(error) && error.validationContext === 'params') {
    // A malformed path parameter names nothing that exists, so it reads as any unseen resource.
    send(reply, problem(404, 'not_found'));
  } else if (isValidationError(error)) {
    let fieldErrors: ReturnType<typeof toFieldErrors>;
    try {
      fieldErrors = toFieldErrors(error.validation);
    } catch (mapError) {
      // An Ajv error with no contract code: a bug to fix, never a code to invent.
      request.log.error({ err: mapError }, 'unmapped validation error');
      send(reply, problem(500, 'internal_error'));
      return;
    }
    send(reply, problem(422, 'validation_failed', fieldErrors));
  } else if (isClientError(error)) {
    // The server cannot read the request; one answer whatever Fastify's own status was.
    // A route that owns a 4xx of its own (the upload's 413 `file_too_large`) throws a Refusal.
    send(reply, problem(STATUS_BY_KIND.bad_request, 'bad_request'));
  } else {
    request.log.error({ err: error }, 'unhandled error');
    send(reply, problem(500, 'internal_error'));
  }
}

const URL_ERRORS = new Set(['FST_ERR_BAD_URL', 'FST_ERR_MAX_PARAM_LENGTH']);

/**
 * Errors Fastify raises before routing. A URL that cannot be decoded, or a path parameter past
 * the length cap, cannot be an address, so it reads as a resource that does not exist.
 * Passed to Fastify's constructor as `frameworkErrors`.
 */
export function frameworkErrors(
  error: Error & { code?: string },
  request: FastifyRequest,
  reply: FastifyReply,
): void {
  const answer = URL_ERRORS.has(String(error.code))
    ? problem(404, 'not_found')
    : problem(500, 'internal_error');
  if (answer.status === 500) request.log.error({ err: error }, 'framework error');
  send(reply, answer);
}

/**
 * Bytes Node's HTTP parser cannot read as a request (a broken request line, oversized headers,
 * a read timeout) never reach Fastify's routing; the socket gets a raw 400 `bad_request` problem.
 * Passed to Fastify's constructor as `clientErrorHandler`.
 */
export function clientErrorHandler(error: Error & { code?: string }, socket: Duplex): void {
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

/** Answers unknown routes and every thrown error with a contract problem. */
export function registerErrorHandler(app: FastifyInstance): void {
  app.setNotFoundHandler((_request, reply) => send(reply, problem(404, 'not_found')));
  app.setErrorHandler(handleError);
}
