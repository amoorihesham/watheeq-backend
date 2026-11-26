import { STATUS_CODES } from 'node:http';
import type { FieldError, ProblemCode } from '../../core/refusal.ts';

/** RFC 9457 problem details, shaped as the contract's `Problem` schema: every key present. */
export type Problem = {
  type: string;
  title: string;
  status: number;
  detail: string | null;
  code: ProblemCode;
  errors: FieldError[];
};

export function problem(
  status: number,
  code: ProblemCode,
  errors: readonly FieldError[] = [],
): Problem {
  return {
    type: 'about:blank',
    title: STATUS_CODES[status] ?? 'Error',
    status,
    detail: null,
    code,
    errors: [...errors],
  };
}
