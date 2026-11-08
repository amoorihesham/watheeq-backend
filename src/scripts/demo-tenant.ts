import type { ProvisionTenantInput } from '../organization/commands/provision-tenant.ts';

/**
 * The roster of a seeded tenant (roadmap phase 1): a Tenant-Admin, a GC, and two handlers,
 * all on the tenant's domain. `pnpm seed:demo` uses it for Acme, and `makeTenant()` in tests
 * for any other tenant, so both are built the same way.
 */
export function demoTenant(name: string, domain: string) {
  const roster = {
    tenantAdmin: { email: `admin@${domain}`, name: `${name} Admin`, roles: ['tenant_admin'] },
    gc: { email: `gc@${domain}`, name: `${name} GC`, roles: ['gc'] },
    handlerOne: { email: `handler1@${domain}`, name: `${name} Handler 1`, roles: ['handler'] },
    handlerTwo: { email: `handler2@${domain}`, name: `${name} Handler 2`, roles: ['handler'] },
  } as const satisfies Record<string, ProvisionTenantInput['users'][number]>;
  const input: ProvisionTenantInput = { name, domain, users: Object.values(roster) };
  return { roster, input };
}

export const ACME = demoTenant('Acme', 'acme.sa');
