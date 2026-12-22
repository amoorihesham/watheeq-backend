import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  PERMISSIONS,
  type Permission,
  permissionsOf,
  ROLES,
  type Role,
  rolesWith,
} from './permissions.ts';

// The ADR 0008 catalogue copied as written there, permission to roles, the other way round from
// the map in permissions.ts, so a slip in one does not hide in the other.
const ADR_0008: Record<Permission, Role[]> = {
  'request.submit': ['requester', 'handler', 'section_manager', 'gc'],
  'request.withdraw_own': ['requester', 'handler', 'section_manager', 'gc'],
  'request.log_on_behalf': ['handler', 'section_manager', 'gc'],
  'request.work': ['handler', 'section_manager', 'gc'],
  'request.approve': ['section_manager', 'gc'],
  'request.approve_any': ['gc'],
  'request.triage': ['gc'],
  'request.read_all': ['gc', 'outgoing_gc'],
  'request.delete': ['gc'],
  'oversight.section': ['section_manager'],
  'oversight.tenant': ['gc'],
  'team.manage': ['gc', 'tenant_admin'],
  'org.manage': ['it_admin', 'tenant_admin'],
  'users.status': ['it_admin', 'tenant_admin'],
  'roles.manage_admin': ['tenant_admin'],
  'privacy.erasure': ['gc'],
  'audit.read': ['gc', 'tenant_admin'],
  'tenant.export': ['gc'],
};

describe('permissionsOf', () => {
  it.each(ROLES)('gives %s exactly its ADR 0008 permissions', (role) => {
    const expected = PERMISSIONS.filter((permission) => ADR_0008[permission].includes(role));
    expect(permissionsOf([role])).toEqual(expected);
  });

  it('lists each permission once, in catalogue order, for several roles', () => {
    expect(permissionsOf(['tenant_admin', 'it_admin', 'requester'])).toEqual([
      'request.submit',
      'request.withdraw_own',
      'team.manage',
      'org.manage',
      'users.status',
      'roles.manage_admin',
      'audit.read',
    ]);
  });

  it('gives no roles no permissions', () => {
    expect(permissionsOf([])).toEqual([]);
  });
});

describe('rolesWith', () => {
  it.each(PERMISSIONS)('gives the roles ADR 0008 lists for %s', (permission) => {
    expect(rolesWith(permission)).toEqual(ROLES.filter((r) => ADR_0008[permission].includes(r)));
  });
});

describe('the role and permission lists', () => {
  const contract = parse(
    readFileSync(join(import.meta.dirname, '../../contracts/openapi.yaml'), 'utf8'),
  );
  const enumOf = (name: string): string[] => contract.components.schemas[name].enum;

  it('equal the contract enums', () => {
    expect([...ROLES]).toEqual(enumOf('Role'));
    expect([...PERMISSIONS]).toEqual(enumOf('Permission'));
  });
});
