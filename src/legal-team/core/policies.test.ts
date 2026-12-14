import { describe, expect, it } from 'vitest';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { canListSections, canManageSections } from './policies.ts';

describe('section permissions', () => {
  const table: Record<Role, { manage: boolean; list: boolean }> = {
    requester: { manage: false, list: false },
    handler: { manage: false, list: false },
    section_manager: { manage: false, list: true },
    gc: { manage: true, list: true },
    it_admin: { manage: false, list: false },
    tenant_admin: { manage: true, list: true },
    outgoing_gc: { manage: false, list: false },
  };

  it.each(Object.entries(table))('%s may change and list sections: %j', (role, expected) => {
    const permissions = permissionsOf([role as Role]);
    expect(canManageSections(permissions)).toBe(expected.manage);
    expect(canListSections(permissions)).toBe(expected.list);
  });

  it('is refused for a person with no role', () => {
    expect(canManageSections([])).toBe(false);
    expect(canListSections([])).toBe(false);
  });

  it('lets oversight.section alone list but not change', () => {
    expect(canListSections(['oversight.section'])).toBe(true);
    expect(canManageSections(['oversight.section'])).toBe(false);
  });
});
