import { STATUS_CODES } from 'node:http';
import type { FieldError } from '../../core/refusal.ts';

/** RFC 9457 problem details, shaped as the contract's `Problem` schema: every key present. */
export type Problem = {
  type: string;
  title: string;
  status: number;
  detail: string | null;
  code: string;
  errors: FieldError[];
};

export function problem(status: number, code: string, errors: readonly FieldError[] = []): Problem {
  return {
    type: 'about:blank',
    title: STATUS_CODES[status] ?? 'Error',
    status,
    detail: null,
    code,
    errors: [...errors],
  };
}
