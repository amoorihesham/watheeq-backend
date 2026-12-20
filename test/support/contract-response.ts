import { Ajv, type ValidateFunction } from 'ajv';
import { type Contract, loadContract } from '../../src/platform/contract/contract.ts';

type Schema = Record<string, unknown>;

/** The parts of an `app.inject()` response the check reads. */
export type InjectedResponse = {
  statusCode: number;
  headers: Record<string, unknown>;
  body: string;
};

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isCalendarDate(value: string): boolean {
  const match = DATE.exec(value);
  if (!match) return false;
  const [, y, m, d] = match.map(Number) as [number, number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

// Same settings as the app's validator, so the two read the contract alike; strict, so an unknown
// keyword or format in the contract is an error here rather than a silently skipped rule.
const ajv = new Ajv({
  allErrors: true,
  strict: true,
  allowUnionTypes: true,
  keywords: ['example'],
  formats: {
    uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
    uri: (value: string) => URL.canParse(value),
    date: isCalendarDate,
    'date-time': (value: string) =>
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i.test(value) &&
      isCalendarDate(value.slice(0, 10)),
  },
});

const compiled = new WeakMap<Schema, ValidateFunction>();

/**
 * Throws unless the response is one the contract declares for this operation:
 * the status is listed, the media type is listed, and the body matches its schema exactly,
 * with every required key present and no key the schema does not define.
 * Pass `loadContract('operator')` for an operator operation.
 */
export function assertMatchesContract(
  operationId: string,
  res: InjectedResponse,
  contract: Contract = loadContract(),
): void {
  const operation = contract.operation(operationId);
  const declared = operation.responses[String(res.statusCode)];
  if (!declared) {
    throw new Error(`${operationId}: status ${res.statusCode} is not in the contract`);
  }
  const mediaTypes = Object.keys(declared.content);
  if (mediaTypes.length === 0) {
    if (res.body !== '') throw new Error(`${operationId} ${res.statusCode}: expected no body`);
    return;
  }
  const mediaType =
    String(res.headers['content-type'] ?? '')
      .split(';')[0]
      ?.trim() ?? '';
  const schema = declared.content[mediaType];
  if (!schema) {
    throw new Error(
      `${operationId} ${res.statusCode}: content-type "${mediaType}" is not one of ${mediaTypes.join(', ')}`,
    );
  }
  let validate = compiled.get(schema);
  if (!validate) {
    validate = ajv.compile(schema);
    compiled.set(schema, validate);
  }
  if (!validate(JSON.parse(res.body))) {
    const details = (validate.errors ?? [])
      .map((e) => `body${e.instancePath} ${e.message} ${JSON.stringify(e.params)}`)
      .join('\n  ');
    throw new Error(`${operationId} ${res.statusCode} breaks the contract:\n  ${details}`);
  }
}
