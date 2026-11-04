import { describe, expect, it } from 'vitest';
import { loadContract } from './contract.ts';
import { assertMappable, KEYWORD_CODES, toFieldErrors } from './field-errors.ts';

describe('Ajv keyword to contract code table', () => {
  it('maps only to codes listed in the contract FieldErrorCode', () => {
    const codes = loadContract().fieldErrorCodes;
    for (const code of Object.values(KEYWORD_CODES)) expect(codes).toContain(code);
  });

  it('throws on an Ajv error with no contract code instead of inventing one', () => {
    const minItems = { keyword: 'minItems', instancePath: '/ids', schemaPath: '#/x', params: {} };

    expect(() => toFieldErrors([minItems])).toThrow(/No FieldErrorCode for Ajv keyword "minItems"/);
  });

  it('refuses an input schema that could fail with an unmapped keyword', () => {
    const schema = { type: 'object', properties: { ids: { type: 'array', minItems: 1 } } };

    expect(() => assertMappable(schema, 'op body')).toThrow('op body.ids: keyword "minItems"');
  });

  it('refuses a oneOf that is not "null or one typed shape"', () => {
    const schema = { oneOf: [{ type: 'string' }, { type: 'integer' }] };

    expect(() => assertMappable(schema, 'op body')).toThrow(/only "oneOf: \[null/);
  });
});
