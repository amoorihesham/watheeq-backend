import type { Deps } from '../../deps.ts';
import type { Role } from '../../platform/db/schema.ts';
import { defaultCalendar } from '../core/default-calendar.ts';
import { DEFAULT_SLA_POLICIES } from '../core/default-sla-policies.ts';
import {
  findTenantIdByDomain,
  insertActiveUser,
  insertCalendar,
  insertEmailDomain,
  insertSlaPolicies,
  insertTenant,
} from '../queries.ts';

export type ProvisionTenantInput = {
  name: string;
  domain: string;
  users: readonly {
    email: string;
    name: string;
    roles: readonly Role[];
    passwordHash: string | null;
  }[];
};

export type ProvisionTenantResult =
  | { created: true; tenantId: string; users: { id: string; email: string }[] }
  | { created: false; tenantId: string };

/**
 * The operator's setup of a new tenant (roadmap phase 1, J1 as a seed): the tenant, its email
 * domain, the FR-1.2 calendar, the FR-1.4 SLA table, and active users with their roles.
 * There is no tenant endpoint; operator scripts and test builders call this.
 *
 * One transaction, so a tenant is never half set up. A tenant already holding the domain is
 * left untouched and reported with `created: false`, which makes running a seed twice safe.
 * It writes `users` and `role_grants` itself because setup must be atomic, and no feature owns
 * those tables yet (codebase.md section 4): later, `auth` writes a new account and what is made
 * with it, and `users` writes every later role change; this setup is the one other writer.
 */
export async function provisionTenant(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  input: ProvisionTenantInput,
): Promise<ProvisionTenantResult> {
  const domain = input.domain.toLowerCase();
  return db.transaction().execute(async (tx) => {
    const existing = await findTenantIdByDomain(tx, domain);
    if (existing) return { created: false, tenantId: existing };

    const at = now();
    const tenantId = await insertTenant(tx, input.name, at);
    await insertEmailDomain(tx, tenantId, domain, at);
    await insertCalendar(tx, tenantId, defaultCalendar(at), at);
    await insertSlaPolicies(tx, tenantId, DEFAULT_SLA_POLICIES, at);

    const users: { id: string; email: string }[] = [];
    for (const user of input.users) {
      const email = user.email.toLowerCase();
      users.push({ id: await insertActiveUser(tx, tenantId, { ...user, email }, at), email });
    }
    return { created: true, tenantId, users };
  });
}
