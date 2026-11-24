import { describe, expect, it } from 'vitest';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { canListUsers } from './policies.ts';

describe('canListUsers', () => {
  const allowed: Record<Role, boolean> = {
    requester: false,
    handler: false,
    section_manager: false,
    gc: true,
    it_admin: true,
    tenant_admin: true,
    outgoing_gc: false,
  };

  it.each(Object.entries(allowed))('%s may list users: %s', (role, expected) => {
    expect(canListUsers(permissionsOf([role as Role]))).toBe(expected);
  });
});
