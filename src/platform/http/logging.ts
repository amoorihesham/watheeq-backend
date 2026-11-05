import type { FastifyRequest, FastifyServerOptions } from 'fastify';

/** The request as logged: no caller IP or port, because logs carry IDs only (design.md, Logging). */
export function serializeRequest(request: FastifyRequest) {
  return { method: request.method, url: request.url };
}

type LoggerOption = NonNullable<FastifyServerOptions['logger']>;

/** Fastify's logger option with the log rules applied on top of whatever the caller passed. */
export function withLogRules(logger: FastifyServerOptions['logger']): LoggerOption {
  if (logger === undefined || logger === false) return false;
  const options = logger === true ? {} : logger;
  return { ...options, serializers: { ...options.serializers, req: serializeRequest } };
}
