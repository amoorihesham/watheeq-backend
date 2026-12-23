import { loadContract } from '../platform/contract/contract.ts';

// The same rules as the operator contract's inputs: the name's pattern and length are read from the
// operation that carries it, and the email follows the contract's `format: email` (a test keeps
// them equal).
const EMAIL_FORMAT =
  /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;
const EMAIL_MAX_LENGTH = 254;

type NameSchema = { pattern: string; minLength: number; maxLength: number };

/**
 * The operation whose body holds the name, and the name's property in it; `listField` names the
 * body's array property when the name sits in its items (`setTenantContacts`).
 */
export type OperatorInputSource = { operationId: string; nameField: string; listField?: string };

const INVITE_OPERATOR: OperatorInputSource = { operationId: 'inviteOperator', nameField: 'name' };

function nameRules({ operationId, nameField, listField }: OperatorInputSource): {
  pattern: RegExp;
  minLength: number;
  maxLength: number;
} {
  const body = loadContract('operator').operation(operationId).input.body as {
    properties: Record<string, NameSchema & { items?: { properties: Record<string, NameSchema> } }>;
  };
  const holder =
    listField === undefined ? body : (body.properties[listField]?.items as typeof body);
  const { pattern, minLength, maxLength } = holder.properties[nameField] as NameSchema;
  return { pattern: new RegExp(pattern, 'u'), minLength, maxLength };
}

export type OperatorInputResult =
  | { ok: true; email: string; name: string }
  | { ok: false; fields: ('email' | 'name')[] };

/** Whether an address passes the contract's email rules. */
export function isOperatorEmail(email: string): boolean {
  return email.length <= EMAIL_MAX_LENGTH && EMAIL_FORMAT.test(email);
}

/**
 * Checks an operator's email and name by the contract's rules, the name's from `source` (the
 * `inviteOperator` body unless the caller names another operation); the email comes back
 * lowercase. A refusal lists every invalid field, the email first.
 */
export function parseOperatorInput(
  input: { email: string; name: string },
  source: OperatorInputSource = INVITE_OPERATOR,
): OperatorInputResult {
  const fields: ('email' | 'name')[] = [];
  if (!isOperatorEmail(input.email)) fields.push('email');
  const rules = nameRules(source);
  const length = [...input.name].length;
  if (
    length < rules.minLength ||
    length > rules.maxLength ||
    !rules.pattern.test(input.name) ||
    input.name.trim() === ''
  ) {
    fields.push('name');
  }
  if (fields.length > 0) return { ok: false, fields };
  return { ok: true, email: input.email.toLowerCase(), name: input.name };
}
