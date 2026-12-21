import { loadContract } from '../platform/contract/contract.ts';

// The same rules as the operator contract's `InviteOperatorInput`: the name's pattern and length
// are read from it, and the email follows the contract's `format: email` (a test keeps them equal).
const EMAIL_FORMAT =
  /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;
const EMAIL_MAX_LENGTH = 254;

type NameSchema = { pattern: string; minLength: number; maxLength: number };

function nameRules(): { pattern: RegExp; minLength: number; maxLength: number } {
  const body = loadContract('operator').operation('inviteOperator').input.body as {
    properties: { name: NameSchema };
  };
  const { pattern, minLength, maxLength } = body.properties.name;
  return { pattern: new RegExp(pattern, 'u'), minLength, maxLength };
}

export type OperatorInputResult =
  | { ok: true; email: string; name: string }
  | { ok: false; field: 'email' | 'name' };

/** Whether an address passes the contract's email rules. */
export function isOperatorEmail(email: string): boolean {
  return email.length <= EMAIL_MAX_LENGTH && EMAIL_FORMAT.test(email);
}

/** Checks an operator's email and name by the contract's rules; the email comes back lowercase. */
export function parseOperatorInput(input: { email: string; name: string }): OperatorInputResult {
  if (!isOperatorEmail(input.email)) return { ok: false, field: 'email' };
  const rules = nameRules();
  const length = [...input.name].length;
  if (
    length < rules.minLength ||
    length > rules.maxLength ||
    !rules.pattern.test(input.name) ||
    input.name.trim() === ''
  ) {
    return { ok: false, field: 'name' };
  }
  return { ok: true, email: input.email.toLowerCase(), name: input.name };
}
