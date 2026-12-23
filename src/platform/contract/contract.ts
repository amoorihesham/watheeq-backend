import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { assertMappable } from './field-errors.ts';

type Schema = Record<string, unknown>;

export type HttpPart = 'body' | 'params' | 'querystring';

export type Operation = {
  operationId: string;
  method: string;
  /** The contract path, `/requests/{id}`. */
  path: string;
  /** The same path in Fastify's form, `/requests/:id`. */
  url: string;
  /** Strict input schemas, ready for Fastify's validator; a part with no inputs is absent. */
  input: Partial<Record<HttpPart, Schema>>;
  /** Response per status code; `content` maps a media type to its strict schema, empty for no body. */
  responses: Record<string, { content: Record<string, Schema> }>;
  /**
   * True only when the operation says `security: []`, so it runs without a session (sign-up,
   * login). An operation that says nothing inherits the document's session requirement, so a
   * forgotten declaration leaves a route protected, never open.
   */
  public: boolean;
  /**
   * True when the operation says `x-status: planned`: specified, not built yet. Building it means
   * removing that line; the coverage tests fail until the routes and this flag agree.
   */
  planned: boolean;
  /**
   * True when the operation says `x-when-read-only: allowed`: it still answers while the tenant
   * is suspended or read-only. Every `GET` answers too; any other operation is refused (ADR 0017).
   */
  allowedWhenReadOnly: boolean;
};

export type Contract = {
  fieldErrorCodes: ReadonlySet<string>;
  /** Every operation's ID, in the document's order; the coverage tests walk this list. */
  operationIds: readonly string[];
  operation(operationId: string): Operation;
};

const METHODS = ['get', 'put', 'post', 'delete', 'patch'] as const;
/** The two contract files: the tenant API and the operator API (ADR 0014). */
const CONTRACT_URLS = {
  tenant: new URL('../../../contracts/openapi.yaml', import.meta.url),
  operator: new URL('../../../contracts/operator.yaml', import.meta.url),
} as const;

export type ContractName = keyof typeof CONTRACT_URLS;

function isObject(value: unknown): value is Schema {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pointer(doc: Schema, ref: string): unknown {
  if (!ref.startsWith('#/')) throw new Error(`Only local $refs are supported, got ${ref}`);
  let node: unknown = doc;
  for (const raw of ref.slice(2).split('/')) {
    const key = raw.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!isObject(node) || !(key in node)) throw new Error(`Unresolved $ref ${ref}`);
    node = node[key];
  }
  return node;
}

/** Inlines every `$ref`, so each schema stands alone; siblings of a `$ref` (a description) are kept. */
function inline(node: unknown, doc: Schema, seen: readonly string[] = []): unknown {
  if (Array.isArray(node)) return node.map((item) => inline(item, doc, seen));
  if (!isObject(node)) return node;
  const { $ref, ...rest } = node;
  const own = Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, inline(v, doc, seen)]));
  if (typeof $ref !== 'string') return own;
  if (seen.includes($ref)) throw new Error(`Recursive $ref ${$ref} is not supported`);
  const target = inline(pointer(doc, $ref), doc, [...seen, $ref]);
  if (!isObject(target)) throw new Error(`$ref ${$ref} is not an object`);
  for (const key of Object.keys(own)) {
    if (key in target && key !== 'description') {
      throw new Error(`$ref ${$ref} has a sibling "${key}" that its target also defines`);
    }
  }
  return { ...target, ...own };
}

const MERGEABLE = new Set(['type', 'required', 'properties', 'description']);

/**
 * Turns `allOf: [object, object]` into one object schema, so `additionalProperties: false` can apply.
 * Only plain object parts merge; anything else in an `allOf`, or a property defined twice, throws.
 */
function flattenAllOf(node: Schema): Schema {
  const { allOf, ...rest } = node;
  if (!Array.isArray(allOf)) return node;
  const properties: Schema = {};
  const required = new Set<string>();
  for (const part of allOf.map((p) => flattenAllOf(p as Schema))) {
    for (const key of Object.keys(part)) {
      if (!MERGEABLE.has(key)) throw new Error(`allOf part with "${key}" cannot be merged`);
    }
    if (part.type !== undefined && part.type !== 'object') {
      throw new Error('allOf parts must be objects');
    }
    for (const [name, sub] of Object.entries((part.properties as Schema) ?? {})) {
      if (name in properties) throw new Error(`allOf parts both define "${name}"`);
      properties[name] = sub;
    }
    for (const name of (part.required as string[]) ?? []) required.add(name);
  }
  return { ...rest, type: 'object', required: [...required], properties };
}

/**
 * Makes "a key the schema does not define" an error everywhere (the contract's `unknown_field`),
 * for inputs and for responses alike: every object schema with `properties` gets
 * `additionalProperties: false`, unless the contract already decided. `allOf` is merged first,
 * because `additionalProperties` on each part would reject the keys of the other parts.
 */
function strict(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(strict);
  if (!isObject(node)) return node;
  const flat = flattenAllOf(node);
  const out: Schema = {};
  for (const [key, value] of Object.entries(flat)) {
    if (key === 'properties' && isObject(value)) {
      out[key] = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, strict(v)]));
    } else if (['items', 'oneOf', 'anyOf', 'additionalProperties'].includes(key)) {
      out[key] = strict(value);
    } else {
      out[key] = value;
    }
  }
  if ('properties' in flat && !('additionalProperties' in flat)) out.additionalProperties = false;
  return out;
}

function schemaFor(node: unknown, doc: Schema): Schema {
  return strict(inline(node, doc)) as Schema;
}

function paramsSchema(params: Schema[], where: 'path' | 'query', doc: Schema): Schema | undefined {
  const own = params.filter((p) => p.in === where);
  if (own.length === 0) return undefined;
  const properties: Schema = {};
  const required: string[] = [];
  for (const p of own) {
    properties[p.name as string] = p.schema;
    if (p.required === true || where === 'path') required.push(p.name as string);
  }
  return schemaFor({ type: 'object', required, properties }, doc);
}

function buildOperation(
  doc: Schema,
  path: string,
  method: string,
  pathItem: Schema,
  op: Schema,
  fieldErrorCodes: ReadonlySet<string>,
): Operation {
  const operationId = op.operationId as string;
  const status = op['x-status'];
  if (status !== undefined && status !== 'planned') {
    throw new Error(`${operationId} has x-status "${String(status)}"; the only value is "planned"`);
  }
  const readOnly = op['x-when-read-only'];
  if (readOnly !== undefined && readOnly !== 'allowed') {
    throw new Error(
      `${operationId} has x-when-read-only "${String(readOnly)}"; the only value is "allowed"`,
    );
  }
  const resolve = (value: unknown) =>
    isObject(value) && typeof value.$ref === 'string' ? pointer(doc, value.$ref) : value;

  // Operation parameters override path-level ones with the same name and location.
  const byKey = new Map<string, Schema>();
  for (const raw of [
    ...((pathItem.parameters as unknown[]) ?? []),
    ...((op.parameters as unknown[]) ?? []),
  ]) {
    const p = resolve(raw) as Schema;
    byKey.set(`${p.in}:${p.name}`, p);
  }
  const params = [...byKey.values()];

  const input: Operation['input'] = {};
  const pathParams = paramsSchema(params, 'path', doc);
  if (pathParams) input.params = pathParams;
  const query = paramsSchema(params, 'query', doc);
  if (query) input.querystring = query;
  const body = resolve(op.requestBody);
  // Only JSON bodies go through Ajv; a multipart upload is a stream its own route checks.
  const json = isObject(body) && isObject(body.content) ? body.content['application/json'] : null;
  if (isObject(json)) input.body = schemaFor(json.schema, doc);
  for (const [part, schema] of Object.entries(input)) {
    assertMappable(schema, `${operationId} ${part}`, fieldErrorCodes);
  }

  const responses: Operation['responses'] = {};
  for (const [status, raw] of Object.entries((op.responses as Schema) ?? {})) {
    const response = resolve(raw) as Schema;
    const content: Record<string, Schema> = {};
    for (const [type, media] of Object.entries((response.content as Schema) ?? {})) {
      content[type] = schemaFor((media as Schema).schema, doc);
    }
    responses[status] = { content };
  }

  return {
    operationId,
    method: method.toUpperCase(),
    path,
    url: path.replaceAll(/\{([^}]+)\}/g, ':$1'),
    input,
    responses,
    public: Array.isArray(op.security) && op.security.length === 0,
    planned: status === 'planned',
    allowedWhenReadOnly: readOnly === 'allowed',
  };
}

/** Builds the contract from a parsed OpenAPI document; throws if any input could fail without a contract code. */
export function contractFrom(doc: Schema): Contract {
  const fieldErrorCodes = new Set(
    (pointer(doc, '#/components/schemas/FieldErrorCode') as Schema).enum as string[],
  );
  // `public` treats a missing `security` as "needs a session", which is true only while the
  // document requires one by default; without that default, every such operation would be open.
  if (!Array.isArray(doc.security) || doc.security.length === 0) {
    throw new Error('The contract must require a session by default (top-level `security`)');
  }

  const operations = new Map<string, Operation>();
  for (const [path, pathItem] of Object.entries(doc.paths as Schema)) {
    if (!isObject(pathItem)) continue;
    for (const method of METHODS) {
      const op = pathItem[method];
      if (!isObject(op)) continue;
      const operation = buildOperation(doc, path, method, pathItem, op, fieldErrorCodes);
      if (operations.has(operation.operationId)) {
        throw new Error(`operationId "${operation.operationId}" appears twice in the contract`);
      }
      operations.set(operation.operationId, operation);
    }
  }

  return {
    fieldErrorCodes,
    operationIds: [...operations.keys()],
    operation(operationId) {
      const operation = operations.get(operationId);
      if (!operation) throw new Error(`No operation "${operationId}" in the contract`);
      return operation;
    },
  };
}

const loaded = new Map<ContractName, Contract>();

/** The tenant contract (`contracts/openapi.yaml`) or the operator contract (`contracts/operator.yaml`), each parsed once per process. */
export function loadContract(name: ContractName = 'tenant'): Contract {
  let contract = loaded.get(name);
  if (!contract) {
    contract = contractFrom(parse(readFileSync(CONTRACT_URLS[name], 'utf8')) as Schema);
    loaded.set(name, contract);
  }
  return contract;
}
