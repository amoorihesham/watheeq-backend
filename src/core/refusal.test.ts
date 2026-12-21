import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { PROBLEM_CODES } from './refusal.ts';

function enumOf(file: string): string[] {
  const contract = parse(readFileSync(join(import.meta.dirname, '../../contracts', file), 'utf8'));
  return contract.components.schemas.ProblemCode.enum;
}

describe('the problem code list', () => {
  it('is the tenant contract ProblemCode enum plus the operator-only codes, so the code cannot throw a code the frontend has no text for', () => {
    expect([...PROBLEM_CODES]).toEqual([...enumOf('openapi.yaml'), 'is_last_owner']);
  });

  it('holds every code of the operator contract except those no operation throws yet', () => {
    const notThrownYet = ['invite_accepted'];
    const missing = enumOf('operator.yaml').filter(
      (code) =>
        !(PROBLEM_CODES as readonly string[]).includes(code) && !notThrownYet.includes(code),
    );
    expect(missing).toEqual([]);
  });
});
