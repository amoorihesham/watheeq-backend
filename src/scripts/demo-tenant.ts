import type { ProvisionTenantInput } from '../organization/commands/provision-tenant.ts';

/**
 * The one password of every seeded demo user, development only: `pnpm seed:demo` refuses to run
 * unless NODE_ENV is development or test (phase 1 decisions).
 */
export const DEMO_PASSWORD = '16734950TestUser!';

/**
 * The roster of a seeded tenant (roadmap phase 1): a Tenant-Admin, an IT-Admin, a GC, and two handlers,
 * all on the tenant's domain. `pnpm seed:demo` uses it for Acme, and `makeTenant()` in tests
 * for any other tenant, so both are built the same way.
 * Every user gets `passwordHash`, already hashed by the caller: hashing is auth's job, and a
 * caller that builds many tenants hashes once instead of once per user.
 */
export function demoTenant(name: string, domain: string, passwordHash: string | null) {
  const user = (
    email: string,
    userName: string,
    role: ProvisionTenantInput['users'][number]['roles'][number],
  ) => ({ email, name: userName, roles: [role], passwordHash }) as const;
  const roster = {
    tenantAdmin: user(`admin@${domain}`, `${name} Admin`, 'tenant_admin'),
    itAdmin: user(`it@${domain}`, `${name} IT`, 'it_admin'),
    gc: user(`gc@${domain}`, `${name} GC`, 'gc'),
    handlerOne: user(`handler1@${domain}`, `${name} Handler 1`, 'handler'),
    handlerTwo: user(`handler2@${domain}`, `${name} Handler 2`, 'handler'),
    sectionManager: user(`manager@${domain}`, `${name} Manager`, 'section_manager'),
    commercialHandler: user(`commercial@${domain}`, `${name} Commercial`, 'handler'),
  } satisfies Record<string, ProvisionTenantInput['users'][number]>;
  const input: ProvisionTenantInput & { domain: string } = {
    name,
    domain,
    users: Object.values(roster),
    sections: [
      {
        name: 'Commercial',
        managerEmail: roster.sectionManager.email,
        handlerEmails: [roster.commercialHandler.email],
      },
    ],
  };
  return { roster, input };
}

/** The demo tenant `pnpm seed:demo` creates. */
export const acme = (passwordHash: string | null) => demoTenant('Acme', 'acme.sa', passwordHash);
