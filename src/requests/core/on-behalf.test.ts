import { describe, expect, it } from 'vitest';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import {
  canAcceptNow,
  canBeLoggedFor,
  canLogInvestigation,
  canLogOnBehalf,
  onBehalfErrors,
} from './on-behalf.ts';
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

describe('onBehalfErrors', () => {
  const email = (code: string) => ({ field: 'onBehalfOf.email', code });
  const name = { field: 'onBehalfOf.name', code: 'required' };
  const requester = {
    kind: 'account' as const,
    deactivated: false,
    permissions: permissionsOf(['requester']),
  };

  it.each([
    ['an active account', requester, 'Khalid', []],
    ['an active account, whatever name was typed', requester, null, []],
    [
      'a deactivated account',
      { ...requester, deactivated: true },
      'Khalid',
      [email('requester_not_eligible')],
    ],
    [
      'an account that cannot submit',
      { ...requester, permissions: permissionsOf(['it_admin']) },
      'Khalid',
      [email('requester_not_eligible')],
    ],
    [
      'an address another tenant holds',
      { kind: 'held_elsewhere' as const },
      'Khalid',
      [email('domain_not_registered')],
    ],
    [
      'an unregistered domain',
      { kind: 'none' as const, domainRegistered: false },
      'Khalid',
      [email('domain_not_registered')],
    ],
    [
      'an unregistered domain, no name',
      { kind: 'none' as const, domainRegistered: false },
      null,
      [email('domain_not_registered')],
    ],
    ['a new address with a name', { kind: 'none' as const, domainRegistered: true }, 'Khalid', []],
    [
      'a new address without a name',
      { kind: 'none' as const, domainRegistered: true },
      null,
      [name],
    ],
    [
      'a new address with a name of only spaces',
      { kind: 'none' as const, domainRegistered: true },
      '   ',
      [name],
    ],
  ])('%s: %j', (_label, address, typedName, expected) => {
    expect(onBehalfErrors(address, typedName)).toEqual(expected);
  });
});

describe('onBehalfErrors against canBeLoggedFor', () => {
  it('refuses exactly where the lookup says canBeLogged is false, given a name', () => {
    const addresses = [
      { kind: 'account' as const, deactivated: false, permissions: permissionsOf(['handler']) },
      { kind: 'account' as const, deactivated: true, permissions: permissionsOf(['handler']) },
      { kind: 'account' as const, deactivated: false, permissions: permissionsOf(['it_admin']) },
      { kind: 'held_elsewhere' as const },
      { kind: 'none' as const, domainRegistered: true },
      { kind: 'none' as const, domainRegistered: false },
    ];
    for (const address of addresses) {
      expect(onBehalfErrors(address, 'Khalid').length === 0).toBe(canBeLoggedFor(address));
    }
  });
});
