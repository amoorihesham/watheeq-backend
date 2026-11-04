import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { Now } from './clock.ts';
import { HttpProblem, problem } from './problem.ts';

declare module 'fastify' {
  interface FastifyInstance {
    /** The injected clock; routes read time only through this. */
    now: Now;
  }
}

export type AppOptions = {
  now: Now;
  logger?: FastifyServerOptions['logger'];
};

export function buildApp({ now, logger = false }: AppOptions): FastifyInstance {
  const app = Fastify({ logger });

  app.decorate('now', now);

  app.setNotFoundHandler((_request, reply) => {
    reply.code(404).type('application/problem+json').send(problem(404, 'not_found'));
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HttpProblem) {
      reply
        .code(error.status)
        .type('application/problem+json')
        .send(problem(error.status, error.code, error.errors));
      return;
    }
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
    const code = status === 500 ? 'internal_error' : 'bad_request';
    reply.code(status).type('application/problem+json').send(problem(status, code));
  });

  return app;
}
