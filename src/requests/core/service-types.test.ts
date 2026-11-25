import { describe, expect, it } from 'vitest';
import { permissionsOf } from '../../core/permissions.ts';
import { definitionOf, SERVICE_TYPES, serviceTypesFor } from './service-types.ts';

const stageKeysOf = (key: string) =>
  SERVICE_TYPES.find((type) => type.key === key)?.stages.map((stage) => stage.key);

describe('service type definitions, version 1 (FR-4.12)', () => {
  it.each([
    ['contract_review', ['new', 'assigned', 'in_review', 'negotiation', 'approval', 'closed']],
    ['draft_contract', ['new', 'assigned', 'drafting', 'requester_review', 'approval', 'closed']],
    ['legal_opinion', ['new', 'assigned', 'research', 'drafting', 'approval', 'closed']],
    [
      'investigation',
      ['new', 'assigned', 'fact_gathering', 'analysis', 'report', 'approval', 'closed'],
    ],
    [
      'litigation_case',
      [
        'new',
        'assigned',
        'case_preparation',
        'filed',
        'hearings',
        'judgment',
        'appeal',
        'enforcement',
        'closed',
      ],
    ],
  ])('%s has its stages in order', (key, expected) => {
    expect(stageKeysOf(key)).toEqual(expected);
  });

  it('makes only Appeal optional', () => {
    const optional = SERVICE_TYPES.flatMap((type) =>
      type.stages.filter((stage) => stage.optional).map((stage) => `${type.key}.${stage.key}`),
    );
    expect(optional).toEqual(['litigation_case.appeal']);
  });

  it('requires an attachment only for contract_review', () => {
    const required = SERVICE_TYPES.filter((type) => type.attachmentRequired).map((t) => t.key);
    expect(required).toEqual(['contract_review']);
  });

  it('is all version 1', () => {
    expect(SERVICE_TYPES.every((type) => type.version === 1)).toBe(true);
  });
});

describe('serviceTypesFor', () => {
  it('gives a requester four types, without investigation', () => {
    const keys = serviceTypesFor(permissionsOf(['requester'])).map((type) => type.key);
    expect(keys).toHaveLength(4);
    expect(keys).not.toContain('investigation');
  });

  it('gives the GC all five', () => {
    expect(serviceTypesFor(permissionsOf(['gc']))).toHaveLength(5);
  });
});

describe('definitionOf', () => {
  it('returns the definition of that type and version', () => {
    expect(definitionOf('contract_review', 1)).toBe(
      SERVICE_TYPES.find((type) => type.key === 'contract_review'),
    );
  });

  it('throws a plain Error for a version that does not exist', () => {
    expect(() => definitionOf('contract_review', 2)).toThrow(Error);
    expect(() => definitionOf('contract_review', 2)).toThrow(
      'No definition for contract_review version 2',
    );
  });
});
