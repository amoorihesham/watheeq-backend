import { describe, expect, it } from 'vitest';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { canAcceptNow, canBeLoggedFor, canLogInvestigation, canLogOnBehalf } from './on-behalf.ts';
import { SERVICE_TYPE_KEYS } from './service-types.ts';

describe('canLogOnBehalf', () => {
  const allowed: Record<Role, boolean> = {
    requester: false,
    handler: true,
    section_manager: true,
    gc: true,
    it_admin: false,
    tenant_admin: false,
    outgoing_gc: false,
  };

  it.each(Object.entries(allowed))('%s may log on behalf: %s', (role, expected) => {
    expect(canLogOnBehalf(permissionsOf([role as Role]))).toBe(expected);
  });
});

describe('canBeLoggedFor', () => {
  const account = (roles: Role[], deactivated = false) => ({
    kind: 'account' as const,
    deactivated,
    permissions: permissionsOf(roles),
  });

  it.each([
    ['a requester', ['requester']],
    ['a handler', ['handler']],
    ['the GC', ['gc']],
    ['an IT-Admin who is also a requester', ['it_admin', 'requester']],
  ] as const)('accepts an account of the tenant that is %s', (_, roles) => {
    expect(canBeLoggedFor(account([...roles]))).toBe(true);
  });

  it('refuses a deactivated account, whatever its roles', () => {
    expect(canBeLoggedFor(account(['requester'], true))).toBe(false);
  });

  it.each([
    ['an IT-Admin', ['it_admin']],
    ['a Tenant-Admin', ['tenant_admin']],
    ['an outgoing GC', ['outgoing_gc']],
    ['nobody (no live role)', []],
  ] as const)('refuses an account that cannot submit requests: %s', (_, roles) => {
    expect(canBeLoggedFor(account([...roles]))).toBe(false);
  });

  it('accepts a new address on a registered domain, which gets a prepared account', () => {
    expect(canBeLoggedFor({ kind: 'none', domainRegistered: true })).toBe(true);
  });

  it('refuses a new address on a domain the tenant has not registered', () => {
    expect(canBeLoggedFor({ kind: 'none', domainRegistered: false })).toBe(false);
  });

  it("refuses an address another tenant holds, like an unregistered domain's", () => {
    expect(canBeLoggedFor({ kind: 'held_elsewhere' })).toBe(false);
  });
});

describe('canLogInvestigation', () => {
  const triages: Record<Role, boolean> = {
    requester: false,
    handler: false,
    section_manager: false,
    gc: true,
    it_admin: false,
    tenant_admin: false,
    outgoing_gc: false,
  };

  const cases = Object.entries(triages).flatMap(([role, triage]) =>
    SERVICE_TYPE_KEYS.map((serviceType) => ({
      role: role as Role,
      serviceType,
      expected: serviceType === 'investigation' ? triage : true,
    })),
  );

  it.each(cases)('$role logging $serviceType: $expected', ({ role, serviceType, expected }) => {
    expect(canLogInvestigation(permissionsOf([role]), serviceType)).toBe(expected);
  });
});

describe('canAcceptNow', () => {
  const allowed: Record<Role, boolean> = {
    requester: false,
    handler: false,
    section_manager: false,
    gc: true,
    it_admin: false,
    tenant_admin: false,
    outgoing_gc: false,
  };

  it.each(Object.entries(allowed))('%s may log and accept in one step: %s', (role, expected) => {
    expect(canAcceptNow(permissionsOf([role as Role]))).toBe(expected);
  });
});
