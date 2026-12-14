import type { Deps } from '../../deps.ts';
import { buildSectionAtSetup } from '../../legal-team/commands/build-section-at-setup.ts';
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
  /** Optional: a tenant with no domain is the bare one, whose Tenant-Admin adds domains later. */
  domain?: string;
  users: readonly {
    email: string;
    name: string;
    roles: readonly Role[];
    passwordHash: string | null;
  }[];
  /** Sections built after the users exist; the manager and handlers are named by email, and must be in `users`. */
  sections?: readonly { name: string; managerEmail: string; handlerEmails: readonly string[] }[];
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
 * A call without a domain always builds a new tenant.
 * Optional `sections` are built last, from the users just made, by `legal-team`'s
 * `buildSectionAtSetup`, which owns those tables and checks who may sit in a section.
 * It writes `users` and `role_grants` itself because setup must be atomic (codebase.md section 4):
 * `auth` writes a new account and what is made with it, and `users` writes every later role
 * change; this setup is the one other writer of those two tables.
 */
export async function provisionTenant(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  input: ProvisionTenantInput,
): Promise<ProvisionTenantResult> {
  const domain = input.domain?.toLowerCase();
  return db.transaction().execute(async (tx) => {
    // Without a domain there is nothing to recognise a tenant by, so every call builds a new one.
    const existing = domain === undefined ? undefined : await findTenantIdByDomain(tx, domain);
    if (existing) return { created: false, tenantId: existing };

    const at = now();
    const tenantId = await insertTenant(tx, input.name, at);
    if (domain !== undefined) await insertEmailDomain(tx, tenantId, domain, at);
    await insertCalendar(tx, tenantId, defaultCalendar(at), at);
    await insertSlaPolicies(tx, tenantId, DEFAULT_SLA_POLICIES, at);

    const users: { id: string; email: string }[] = [];
    for (const user of input.users) {
      const email = user.email.toLowerCase();
      users.push({ id: await insertActiveUser(tx, tenantId, { ...user, email }, at), email });
    }

    const idOf = (email: string) => {
      const user = users.find((u) => u.email === email.toLowerCase());
      if (!user) throw new Error(`Section member ${email} is not in the users`);
      return user.id;
    };
    for (const section of input.sections ?? []) {
      await buildSectionAtSetup(
        tx,
        tenantId,
        {
          name: section.name,
          managerId: idOf(section.managerEmail),
          handlerIds: section.handlerEmails.map(idOf),
        },
        at,
      );
    }
    return { created: true, tenantId, users };
  });
}
