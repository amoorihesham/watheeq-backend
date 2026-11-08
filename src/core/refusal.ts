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
  | [kind: Exclude<RefusalKind, 'invalid' | 'rate_limited'>, code: string]
  | [kind: 'invalid', code: string, details?: { errors: FieldError[] }]
  | [kind: 'rate_limited', code: string, details: { retryAfterSeconds: number }];

/**
 * An expected failure: the system correctly saying no. Thrown by commands and core rules;
 * thrown inside a transaction, it rolls the whole action back.
 * `code` is a stable code from the contract, written at the throw site so it can be searched for.
 */
export class Refusal extends Error {
  readonly kind: RefusalKind;
  readonly code: string;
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
