import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { PROBLEM_CODES } from './refusal.ts';

describe('the problem code list', () => {
  it('equals the contract ProblemCode enum, so the code cannot throw a code the frontend has no text for', () => {
    const contract = parse(
      readFileSync(join(import.meta.dirname, '../../contracts/openapi.yaml'), 'utf8'),
    );
    expect([...PROBLEM_CODES]).toEqual(contract.components.schemas.ProblemCode.enum);
  });
});
