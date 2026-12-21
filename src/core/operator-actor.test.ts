import { describe, expect, it } from 'vitest';
import { toOperatorRole } from './operator-actor.ts';

describe('toOperatorRole', () => {
  it.each(['owner', 'support', 'billing'])('accepts %s', (role) => {
    expect(toOperatorRole(role)).toBe(role);
  });

  it.each(['', 'admin', 'Owner', 'handler'])('fails loudly on %j', (role) => {
    expect(() => toOperatorRole(role)).toThrow(`Not an operator role: ${role}`);
  });
});
