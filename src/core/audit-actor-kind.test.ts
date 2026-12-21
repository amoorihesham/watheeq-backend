import { describe, expect, it } from 'vitest';
import { toAuditActorKind } from './audit-actor-kind.ts';

describe('toAuditActorKind', () => {
  it('returns each known kind', () => {
    expect(['user', 'system', 'watheeq'].map(toAuditActorKind)).toEqual([
      'user',
      'system',
      'watheeq',
    ]);
  });

  it('throws on any other text', () => {
    expect(() => toAuditActorKind('operator')).toThrow('Not an audit actor kind: operator');
  });
});
