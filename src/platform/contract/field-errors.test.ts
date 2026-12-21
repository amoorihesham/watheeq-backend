import { describe, expect, it } from 'vitest';
import { loadContract } from './contract.ts';
import { assertMappable, KEYWORD_CODES, toFieldErrors } from './field-errors.ts';

const allCodes = new Set<string>(Object.values(KEYWORD_CODES));

describe('Ajv keyword to contract code table', () => {
  it('maps only to codes listed in the contract FieldErrorCode', () => {
    const codes = loadContract().fieldErrorCodes;
    for (const code of Object.values(KEYWORD_CODES)) expect(codes).toContain(code);
  });

  it('refuses an input keyword whose code the contract does not list', () => {
    const schema = { type: 'array', items: { type: 'string' }, minItems: 1 };

    expect(() => assertMappable(schema, 'op body', new Set(['invalid_type']))).toThrow(
      'op body: keyword "minItems" answers "too_few", which the contract does not list',
    );
  });

  it.each([
    ['minItems', 'too_few'],
    ['maxItems', 'too_many'],
  ])('maps %s to %s, a list size code of its own', (keyword, code) => {
    const error = { keyword, instancePath: '/ids', schemaPath: '#/x', params: {} };

    expect(toFieldErrors([error])).toEqual([{ field: 'ids', code }]);
  });

  it('throws on an Ajv error with no contract code instead of inventing one', () => {
    const multipleOf = { keyword: 'multipleOf', instancePath: '/n', schemaPath: '#/x', params: {} };

    expect(() => toFieldErrors([multipleOf])).toThrow(
      /No FieldErrorCode for Ajv keyword "multipleOf"/,
    );
  });

  it('refuses an input schema that could fail with an unmapped keyword', () => {
    const schema = { type: 'object', properties: { n: { type: 'integer', multipleOf: 2 } } };

    expect(() => assertMappable(schema, 'op body', allCodes)).toThrow(
      'op body.n: keyword "multipleOf"',
    );
  });

  it('refuses a oneOf that is not "null or one typed shape"', () => {
    const schema = { oneOf: [{ type: 'string' }, { type: 'integer' }] };

    expect(() => assertMappable(schema, 'op body', allCodes)).toThrow(/only "oneOf: \[null/);
  });
});
