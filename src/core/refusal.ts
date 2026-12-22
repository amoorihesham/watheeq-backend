/**
 * Every code a problem response may carry, in the contract's `ProblemCode` order (issue #22).
 * Typing `Refusal.code` with it means an unlisted code fails the typecheck, not only a response test.
 */
export const PROBLEM_CODES = [
  'bad_request',
  'token_invalid',
  'unauthenticated',
  'invalid_credentials',
  'forbidden',
  'origin_not_allowed',
  'not_found',
  'invalid_transition',
  'not_in_triage',
  'not_in_approval',
  'self_approval',
  'question_already_open',
  'already_paused',
  'domain_taken',
  'email_taken',
  'handler_in_other_section',
  'section_name_taken',
  'is_active_gc',
  'is_last_tenant_admin',
  'user_active',
  'gc_already_appointed',
  'user_not_active',
  'tenant_not_ready',
  'tenant_suspended',
  'tenant_ended',
  'export_not_ready',
  'file_too_large',
  'validation_failed',
  'too_many_attempts',
  'internal_error',
  // Operator API only (contracts/operator.yaml).
  'is_last_owner',
  'invite_accepted',
  'no_customer_contact',
] as const;

export type ProblemCode = (typeof PROBLEM_CODES)[number];

/** One field error inside `validation_failed`; `code` is from the contract's `FieldErrorCode`. */
export type FieldError = { field: string; code: string };

/**
 * What kind of "no" a refusal is. Only `platform/http` turns a kind into a status code,
 * so commands and core rules say why they refuse without knowing HTTP.
 */
export type RefusalKind =
  | 'bad_request'
  | 'unauthenticated'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'too_large'
  | 'invalid'
  | 'rate_limited';

/**
 * Arguments per kind: field errors only make sense for `invalid`, and a `rate_limited` refusal
 * must say how long to wait, because the contract's 429 always carries `Retry-After`.
 */
type RefusalArgs =
  | [kind: Exclude<RefusalKind, 'invalid' | 'rate_limited'>, code: ProblemCode]
  | [kind: 'invalid', code: ProblemCode, details?: { errors: FieldError[] }]
  | [kind: 'rate_limited', code: ProblemCode, details: { retryAfterSeconds: number }];

/**
 * An expected failure: the system correctly saying no. Thrown by commands and core rules;
 * thrown inside a transaction, it rolls the whole action back.
 * `code` is a stable `ProblemCode` from the contract, written at the throw site so it can be searched for.
 */
export class Refusal extends Error {
  readonly kind: RefusalKind;
  readonly code: ProblemCode;
  readonly errors: readonly FieldError[];
  /** Whole seconds until a retry can succeed; set only for `rate_limited`. */
  readonly retryAfterSeconds: number | null;

  constructor(...args: RefusalArgs) {
    const [kind, code] = args;
    super(code);
    this.name = 'Refusal';
    this.kind = kind;
    this.code = code;
    this.errors = args[0] === 'invalid' ? (args[2]?.errors ?? []) : [];
    this.retryAfterSeconds = args[0] === 'rate_limited' ? args[2].retryAfterSeconds : null;
  }
}
