import type {
  FastifyInstance,
  FastifyServerOptions,
  preValidationHookHandler,
  RouteHandlerMethod,
} from 'fastify';
import type { Contract } from './contract.ts';

/** Fastify's validator settings, so input is checked exactly as the contract states it. */
export const inputValidatorOptions: NonNullable<FastifyServerOptions['ajv']> = {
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
};

/**
 * Registers a route whose method, URL, and input schemas all come from the contract's `operationId`.
 * Fastify validates params, querystring, and body against those schemas before the handler runs,
 * and the app's error handler turns a body or query failure into `validation_failed`
 * and a malformed path parameter into `not_found`.
 * Routes of the operator scope pass `app.operatorContract`; the default is the tenant contract.
 */
export function registerOperation(
  app: FastifyInstance,
  operationId: string,
  handler: RouteHandlerMethod,
  contract: Contract = app.contract,
): void {
  const operation = contract.operation(operationId);
  const coerce = queryCoercion(operation.input.querystring);
  app.route({
    method: operation.method,
    url: operation.url,
    schema: operation.input,
    config: { public: operation.public, allowedWhenReadOnly: operation.allowedWhenReadOnly },
    ...(coerce ? { preValidation: coerce } : {}),
    handler,
  });
}

type Schema = Record<string, unknown>;

const PARSERS: Record<string, (raw: string) => unknown> = {
  integer: (raw) => (/^-?\d+$/.test(raw) ? Number(raw) : raw),
  number: (raw) => (/^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw),
  boolean: (raw) => (raw === 'true' ? true : raw === 'false' ? false : raw),
};

/**
 * A query string carries only text, so `?limit=25` must become the number 25 before validation.
 * Ajv's own coercion is off because it would also turn a JSON body's `"25"` into 25 and hide an
 * `invalid_type`; this converts only declared non-text query values, and leaves anything
 * unparseable as text so Ajv reports it.
 */
function queryCoercion(schema: Schema | undefined): preValidationHookHandler | undefined {
  const properties = (schema?.properties ?? {}) as Record<string, Schema>;
  const typed = Object.entries(properties).flatMap(([name, prop]) => {
    const parse = typeof prop.type === 'string' ? PARSERS[prop.type] : undefined;
    return parse ? [[name, parse] as const] : [];
  });
  if (typed.length === 0) return undefined;
  return (request, _reply, done) => {
    const query = request.query as Record<string, unknown>;
    for (const [name, parse] of typed) {
      const raw = query[name];
      if (typeof raw === 'string') query[name] = parse(raw);
    }
    done();
  };
}
