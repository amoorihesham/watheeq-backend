import type { Deps } from '../../src/deps.ts';
import { provisionTenant } from '../../src/organization/commands/provision-tenant.ts';
import { demoTenant } from '../../src/scripts/demo-tenant.ts';

let made = 0;

/**
 * A new tenant built exactly as `pnpm seed:demo` builds Acme: default calendar, default SLA
 * table, a Tenant-Admin, a GC, and two handlers. Each call gets its own domain, `tenant-N.sa`.
 */
export async function makeTenant(
  deps: Pick<Deps, 'db' | 'now'>,
  { name, domain }: { name?: string; domain?: string } = {},
) {
  made++;
  const { roster, input } = demoTenant(name ?? `Tenant ${made}`, domain ?? `tenant-${made}.sa`);
  const result = await provisionTenant(deps, input);
  if (!result.created) throw new Error(`${input.domain} already belongs to a tenant`);

  const userOf = ({ email }: { email: string }) => {
    const user = result.users.find((u) => u.email === email);
    if (!user) throw new Error(`No user ${email}`);
    return user;
  };
  return {
    tenantId: result.tenantId,
    domain: input.domain,
    tenantAdmin: userOf(roster.tenantAdmin),
    gc: userOf(roster.gc),
    handlerOne: userOf(roster.handlerOne),
    handlerTwo: userOf(roster.handlerTwo),
  };
}
