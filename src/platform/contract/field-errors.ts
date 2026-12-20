import type { FieldError } from '../../core/refusal.ts';

/** The parts of an Ajv error this module reads; Fastify hands these over as `error.validation`. */
export type SchemaError = {
  keyword: string;
  instancePath: string;
  schemaPath: string;
  params: Record<string, unknown>;
};

/**
 * Every Ajv keyword that can fail on an input, and the contract `FieldErrorCode` it becomes.
 * A keyword missing here has no contract code: the contract loader refuses any input schema that uses it,
 * and `toFieldErrors` throws rather than invent a code.
 */
export const KEYWORD_CODES: Readonly<Record<string, string>> = {
  required: 'required',
  additionalProperties: 'unknown_field',
  type: 'invalid_type',
  minLength: 'too_short',
  maxLength: 'too_long',
  minItems: 'too_few',
  maxItems: 'too_many',
  minimum: 'too_small',
  exclusiveMinimum: 'too_small',
  maximum: 'too_large',
  exclusiveMaximum: 'too_large',
  format: 'invalid_format',
  pattern: 'invalid_format',
  enum: 'invalid_value',
  uniqueItems: 'invalid_value',
  const: 'invalid_value',
};

/**
 * Keywords that only shape or describe a schema and never fail on their own.
 * `allOf` is absent: the contract loader merges it away before validation.
 */
const STRUCTURAL = new Set(['properties', 'items', 'oneOf', 'default']);
const ANNOTATIONS = new Set([
  'description',
  'example',
  'examples',
  'title',
  'deprecated',
  'readOnly',
  'writeOnly',
  '$comment',
]);

type Schema = Record<string, unknown>;

function isNullBranch(branch: unknown): boolean {
  return (
    typeof branch === 'object' &&
    branch !== null &&
    Object.keys(branch).length === 1 &&
    (branch as Schema).type === 'null'
  );
}

function allowsNull(schema: Schema): boolean {
  const type = schema.type;
  return type === undefined || type === 'null' || (Array.isArray(type) && type.includes('null'));
}

/**
 * Throws if an input schema could produce an Ajv error with no contract code.
 * The only `oneOf` allowed is "null or one other typed shape", because its errors map cleanly:
 * the null branch's failure is noise, and the other branch's errors are the real ones.
 */
export function assertMappable(schema: unknown, at: string, codes?: ReadonlySet<string>): void {
  if (typeof schema !== 'object' || schema === null) return;
  const node = schema as Schema;
  for (const keyword of Object.keys(node)) {
    if (!(keyword in KEYWORD_CODES) && !STRUCTURAL.has(keyword) && !ANNOTATIONS.has(keyword)) {
      throw new Error(`${at}: keyword "${keyword}" has no FieldErrorCode`);
    }
    const code = KEYWORD_CODES[keyword];
    if (codes && code !== undefined && !codes.has(code)) {
      throw new Error(
        `${at}: keyword "${keyword}" answers "${code}", which the contract does not list`,
      );
    }
  }
  if (node.oneOf !== undefined) {
    const branches = node.oneOf as Schema[];
    const others = branches.filter((b) => !isNullBranch(b));
    const other = others[0];
    if (branches.length !== 2 || others.length !== 1 || other === undefined || allowsNull(other)) {
      throw new Error(
        `${at}: only "oneOf: [null, <typed non-null schema>]" is supported in inputs`,
      );
    }
  }
  if (typeof node.properties === 'object' && node.properties !== null) {
    for (const [name, sub] of Object.entries(node.properties)) {
      assertMappable(sub, `${at}.${name}`, codes);
    }
  }
  if (typeof node.additionalProperties === 'object') {
    assertMappable(node.additionalProperties, `${at}[*]`, codes);
  }
  assertMappable(node.items, `${at}[]`, codes);
  if (Array.isArray(node.oneOf)) {
    for (const [i, branch] of node.oneOf.entries())
      assertMappable(branch, `${at}/oneOf/${i}`, codes);
  }
}

function fieldName(instancePath: string, child?: unknown): string {
  const segments = instancePath
    .split('/')
    .slice(1)
    .map((s) => s.replaceAll('~1', '/').replaceAll('~0', '~'));
  if (typeof child === 'string') segments.push(child);
  return segments.join('.');
}

/**
 * Turns Ajv errors into the contract's field errors: one `{field, code}` per field and code,
 * where `field` is the dotted path to the value (`onBehalfOf.email`, `attachmentIds.0`).
 * A field with the wrong type reports only `invalid_type`, since its other rules are moot.
 */
export function toFieldErrors(errors: readonly SchemaError[]): FieldError[] {
  // The `oneOf` itself and its null branch's "must be null" are noise for "null or X" (see assertMappable).
  const oneOfPaths = errors.filter((e) => e.keyword === 'oneOf').map((e) => `${e.schemaPath}/`);
  const isNullBranchNoise = (e: SchemaError) =>
    e.keyword === 'type' &&
    e.params.type === 'null' &&
    oneOfPaths.some((p) => e.schemaPath.startsWith(p));

  const byField = new Map<string, string[]>();
  for (const error of errors) {
    if (error.keyword === 'oneOf' || isNullBranchNoise(error)) continue;
    const code = KEYWORD_CODES[error.keyword];
    if (code === undefined) {
      throw new Error(
        `No FieldErrorCode for Ajv keyword "${error.keyword}" at ${error.schemaPath}`,
      );
    }
    const child = error.params.missingProperty ?? error.params.additionalProperty;
    const field = fieldName(error.instancePath, child);
    const codes = byField.get(field) ?? [];
    if (!codes.includes(code)) codes.push(code);
    byField.set(field, codes);
  }

  const result: FieldError[] = [];
  for (const [field, codes] of byField) {
    const kept = codes.includes('invalid_type') ? ['invalid_type'] : codes;
    for (const code of kept) result.push({ field, code });
  }
  return result;
}
