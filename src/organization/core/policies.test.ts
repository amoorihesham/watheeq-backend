import { describe, expect, it } from 'vitest';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { canManageOrg } from './policies.ts';

describe('canManageOrg', () => {
  const allowed: Record<Role, boolean> = {
    requester: false,
    handler: false,
    section_manager: false,
    gc: false,
    it_admin: true,
    tenant_admin: true,
    outgoing_gc: false,
  };

  it.each(Object.entries(allowed))('%s may manage the organization: %s', (role, expected) => {
    expect(canManageOrg(permissionsOf([role as Role]))).toBe(expected);
  });

  it('is refused for a person with no role', () => {
    expect(canManageOrg([])).toBe(false);
  });
});
