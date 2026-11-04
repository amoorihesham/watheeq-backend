import { STATUS_CODES } from 'node:http';

/** One field error inside `validation_failed`; `code` is from the contract's `FieldErrorCode`. */
export type FieldError = { field: string; code: string };

/** RFC 9457 problem details, shaped as the contract's `Problem` schema: every key present. */
export type Problem = {
  type: string;
  title: string;
  status: number;
  detail: string | null;
  code: string;
  errors: FieldError[];
};

/** Throw this from any route to answer with a problem; anything else thrown becomes a 500. */
export class HttpProblem extends Error {
  readonly status: number;
  readonly code: string;
  readonly errors: FieldError[];

  constructor(status: number, code: string, errors: FieldError[] = []) {
    super(code);
    this.name = 'HttpProblem';
    this.status = status;
    this.code = code;
    this.errors = errors;
  }
}

export function problem(status: number, code: string, errors: FieldError[] = []): Problem {
  return {
    type: 'about:blank',
    title: STATUS_CODES[status] ?? 'Error',
    status,
    detail: null,
    code,
    errors,
  };
}
