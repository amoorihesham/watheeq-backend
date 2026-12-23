import { describe, expect, it } from 'vitest';
import { OPERATOR_PERMISSIONS, operatorCan } from './operator-permissions.ts';

describe('operatorCan', () => {
  // FR-O1.6, written by hand: only an Owner manages operators and reads the operator record; Owner and Support manage tenants; Owner and Billing suspend and resume them; only an Owner ends or cancels the end.
  const table = [
    ['owner', 'manage_operators', true],
    ['support', 'manage_operators', false],
    ['billing', 'manage_operators', false],
    ['owner', 'read_operator_events', true],
    ['support', 'read_operator_events', false],
    ['billing', 'read_operator_events', false],
    ['owner', 'manage_tenants', true],
    ['support', 'manage_tenants', true],
    ['billing', 'manage_tenants', false],
    ['owner', 'manage_tenant_account', true],
    ['support', 'manage_tenant_account', false],
    ['billing', 'manage_tenant_account', true],
    ['owner', 'manage_tenant_end', true],
    ['support', 'manage_tenant_end', false],
    ['billing', 'manage_tenant_end', false],
  ] as const;

  it.each(table)('%s and %s is %s', (role, permission, allowed) => {
    expect(operatorCan({ operatorId: 'x', role }, permission)).toBe(allowed);
  });

  it('has a cell for every permission', () => {
    expect(new Set(table.map(([, permission]) => permission))).toEqual(
      new Set(OPERATOR_PERMISSIONS),
    );
  });
});
