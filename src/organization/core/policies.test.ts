import { describe, expect, it } from 'vitest';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { canManageOrg, canManageSla, canReadSla } from './policies.ts';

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

describe('SLA policy permissions', () => {
  const table: Record<Role, { manage: boolean; read: boolean }> = {
    requester: { manage: false, read: false },
    handler: { manage: false, read: false },
    section_manager: { manage: false, read: false },
    gc: { manage: true, read: true },
    it_admin: { manage: false, read: false },
    tenant_admin: { manage: true, read: true },
    outgoing_gc: { manage: false, read: false },
  };

  it.each(Object.entries(table))('%s may change and read the SLA table: %j', (role, expected) => {
    const permissions = permissionsOf([role as Role]);
    expect(canManageSla(permissions)).toBe(expected.manage);
    expect(canReadSla(permissions)).toBe(expected.read);
  });

  it('lets request.triage alone read but not change', () => {
    expect(canReadSla(['request.triage'])).toBe(true);
    expect(canManageSla(['request.triage'])).toBe(false);
  });

  it('is refused for a person with no role', () => {
    expect(canManageSla([])).toBe(false);
    expect(canReadSla([])).toBe(false);
  });
});
