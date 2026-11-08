import type { FastifyRequest, FastifyServerOptions } from 'fastify';

/** The request as logged: no caller IP or port, because logs carry IDs only (design.md, Logging). */
export function serializeRequest(request: FastifyRequest) {
  return { method: request.method, url: request.url };
}

type LoggedError = { name: string; code?: unknown; stack?: string | undefined };

const serialized = new WeakSet<object>();

/**
 * An error as logged: name, code and stack only. A Postgres error's `detail` carries row values
 * (`Key (email)=(someone@acme.sa) already exists.`) and other own properties can too, so nothing
 * is copied by default (design.md, Logging). Safe to apply twice.
 */
export function serializeError(error: unknown): LoggedError {
  if (typeof error === 'object' && error !== null && serialized.has(error)) {
    return error as LoggedError;
  }
  const out: LoggedError =
    error instanceof Error
      ? { name: error.name, code: (error as { code?: unknown }).code, stack: error.stack }
      : { name: 'NonError' };
  serialized.add(out);
  return out;
}

type LoggerOption = NonNullable<FastifyServerOptions['logger']>;

/** Fastify's logger option with the log rules applied on top of whatever the caller passed. */
export function withLogRules(logger: FastifyServerOptions['logger']): LoggerOption {
  if (logger === undefined || logger === false) return false;
  // `as never`: Fastify types `err` as pino's standard shape (type, message, stack); ours is smaller on purpose.
  const options = logger === true ? {} : logger;
  return {
    ...options,
    serializers: { ...options.serializers, req: serializeRequest, err: serializeError as never },
  };
}
