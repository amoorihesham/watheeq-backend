import { describe, expect, it } from 'vitest';
import { normaliseSectionInput } from './section-rules.ts';

const MANAGER = '0190a000-0000-7000-8000-0000000000a1';
const H1 = '0190a000-0000-7000-8000-0000000000b1';
const H2 = '0190a000-0000-7000-8000-0000000000b2';

describe('normaliseSectionInput', () => {
  it.each([
    ['Commercial', 'Commercial'],
    ['  Commercial  ', 'Commercial'],
    ['\tDisputes ', 'Disputes'],
    ['القسم التجاري', 'القسم التجاري'],
    ['a'.repeat(100), 'a'.repeat(100)],
    [`  ${'a'.repeat(100)}  `, 'a'.repeat(100)],
    ['😀'.repeat(100), '😀'.repeat(100)],
  ])('stores %j as %j', (name, stored) => {
    expect(normaliseSectionInput({ name, managerId: MANAGER, handlerIds: [H1, H2] })).toEqual({
      input: { name: stored, managerId: MANAGER, handlerIds: [H1, H2] },
      errors: [],
    });
  });

  it('keeps a section with no handlers and the handlers in the order given', () => {
    expect(normaliseSectionInput({ name: 'A', managerId: MANAGER, handlerIds: [] }).input).toEqual({
      name: 'A',
      managerId: MANAGER,
      handlerIds: [],
    });
    expect(
      normaliseSectionInput({ name: 'A', managerId: MANAGER, handlerIds: [H2, H1] }).input
        ?.handlerIds,
    ).toEqual([H2, H1]);
  });

  it.each([
    ['', 'too_short'],
    ['   ', 'too_short'],
    [' \t ', 'too_short'],
    ['a'.repeat(101), 'too_long'],
    ['😀'.repeat(101), 'too_long'],
  ])('refuses the name %j as %s', (name, code) => {
    expect(normaliseSectionInput({ name, managerId: MANAGER, handlerIds: [H1] })).toEqual({
      input: null,
      errors: [{ field: 'name', code }],
    });
  });

  it('refuses the manager among the handlers, at the handler index', () => {
    expect(
      normaliseSectionInput({ name: 'A', managerId: MANAGER, handlerIds: [H1, MANAGER] }),
    ).toEqual({ input: null, errors: [{ field: 'handlerIds.1', code: 'invalid_value' }] });
  });

  it('reports the name and the manager errors together', () => {
    expect(
      normaliseSectionInput({ name: ' ', managerId: MANAGER, handlerIds: [MANAGER] }).errors,
    ).toEqual([
      { field: 'name', code: 'too_short' },
      { field: 'handlerIds.0', code: 'invalid_value' },
    ]);
  });

  it('does not change its input', () => {
    const handlerIds = [H2, H1];
    normaliseSectionInput({ name: ' A ', managerId: MANAGER, handlerIds });
    expect(handlerIds).toEqual([H2, H1]);
  });
});
