import { describe, expect, it } from 'vitest';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import {
  alertsGc,
  canAppointGc,
  canChangeUserStatus,
  canInvite,
  canInviteSomeone,
  canListUsers,
} from './policies.ts';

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

describe('canInvite', () => {
  // Hand-written: the contract's table on the `users` tag, by role carried and by domain case.
  // Roles that may invite: gc (team.manage), tenant_admin (all three), it_admin (org.manage).
  const none: Role[] = [];
  const table: [Role, Role[], 'registered' | 'unregistered', boolean][] = [
    ['gc', none, 'registered', true],
    ['gc', ['requester'], 'registered', true],
    ['gc', ['handler'], 'registered', true],
    ['gc', ['section_manager'], 'registered', true],
    ['gc', ['it_admin'], 'registered', false],
    ['gc', ['tenant_admin'], 'registered', false],
    ['gc', ['handler', 'it_admin'], 'registered', false],
    ['gc', none, 'unregistered', false],
    ['gc', ['handler'], 'unregistered', false],
    ['tenant_admin', none, 'registered', true],
    ['tenant_admin', ['handler', 'tenant_admin'], 'registered', true],
    ['tenant_admin', ['it_admin'], 'registered', true],
    ['tenant_admin', ['gc'], 'registered', false],
    ['tenant_admin', none, 'unregistered', true],
    ['tenant_admin', ['handler'], 'unregistered', true],
    ['it_admin', none, 'registered', true],
    ['it_admin', none, 'unregistered', true],
    ['it_admin', ['requester'], 'registered', true],
    ['it_admin', ['requester'], 'unregistered', true],
    ['it_admin', ['handler'], 'registered', false],
    ['it_admin', ['handler'], 'unregistered', false],
    ['it_admin', ['it_admin'], 'unregistered', false],
    ['handler', none, 'registered', false],
    ['handler', ['requester'], 'registered', false],
    ['section_manager', ['requester'], 'registered', false],
    ['requester', ['requester'], 'registered', false],
    ['outgoing_gc', none, 'registered', false],
  ];

  it.each(table)('%s inviting roles %j on a %s address: %s', (holder, roles, domain, expected) => {
    expect(canInvite(permissionsOf([holder]), roles, domain)).toBe(expected);
  });
});

describe('alertsGc', () => {
  it.each([
    [['handler'], true],
    [['section_manager'], true],
    [['requester', 'handler'], true],
    [['requester'], false],
    [['it_admin', 'tenant_admin'], false],
    [[], false],
  ] as [Role[], boolean][])('roles %j alert the GC: %s', (roles, expected) => {
    expect(alertsGc(roles)).toBe(expected);
  });
});

describe('canInviteSomeone', () => {
  const allowed: Record<Role, boolean> = {
    requester: false,
    handler: false,
    section_manager: false,
    gc: true,
    it_admin: true,
    tenant_admin: true,
    outgoing_gc: false,
  };

  it.each(Object.entries(allowed))('%s may invite someone: %s', (role, expected) => {
    expect(canInviteSomeone(permissionsOf([role as Role]))).toBe(expected);
  });
});

describe('canAppointGc', () => {
  it('lets only the Tenant-Admin appoint', () => {
    const roles: Role[] = [
      'requester',
      'handler',
      'section_manager',
      'gc',
      'it_admin',
      'tenant_admin',
      'outgoing_gc',
    ];
    const allowed = roles.filter((role) => canAppointGc(permissionsOf([role])));
    expect(allowed).toEqual(['tenant_admin']);
  });
});

describe('canChangeUserStatus', () => {
  it('lets the IT-Admin and the Tenant-Admin deactivate and reactivate, and no one else', () => {
    const roles: Role[] = [
      'requester',
      'handler',
      'section_manager',
      'gc',
      'it_admin',
      'tenant_admin',
      'outgoing_gc',
    ];
    const allowed = roles.filter((role) => canChangeUserStatus(permissionsOf([role])));
    expect(allowed).toEqual(['it_admin', 'tenant_admin']);
  });
});
