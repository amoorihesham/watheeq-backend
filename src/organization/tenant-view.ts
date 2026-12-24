import type { Deps } from '../deps.ts';
import { type DeletionFacts, summarizeDeletion } from './core/deletion-summary.ts';
import { DAY_MS, deriveTenantLifecycle, riyadhDate } from './core/tenant-lifecycle.ts';
import {
  countUsersByStatusOf,
  findCustomerContactsOf,
  findEmailDomainsOf,
  findOpenSuspensionsOf,
  findTenantIdsWithGc,
  findTenantRow,
  findWatheeqAdminsOf,
} from './queries.ts';

type TenantRow = DeletionFacts & {
  id: string;
  name: string;
  created_at: Date;
  ends_on: string | null;
  backups_expire_on: string | null;
};

/**
 * Tenants as the operator API shows them (`Tenant` in `operator.yaml`): name, derived state,
 * domains, customer contacts, and counts, with no request content and no tenant user's name
 * (FR-O0.2). The state is not
 * stored: `deriveTenantLifecycle` reads the end date, the deletion, an open suspension, and
 * whether the tenant has a domain and a live GC (FR-O2.4, ADR 0017); the dates are Riyadh dates.
 * `adminInvite` follows the account `createTenant` invited (`tenants.watheeq_admin_id`), not the
 * oldest Tenant-Admin: null for a tenant made without an operator, and null once that account is
 * erased (no address left) or deactivated (no invite left to fix).
 * Six queries however many tenants, each reading only the given tenants' rows.
 */
export async function buildTenantViews({ db, now }: Pick<Deps, 'db' | 'now'>, rows: TenantRow[]) {
  const ids = rows.map((row) => row.id);
  const at = now();
  const [domains, counts, withGc, admins, suspensions, contacts] = await Promise.all([
    findEmailDomainsOf(db, ids),
    countUsersByStatusOf(db, ids),
    findTenantIdsWithGc(db, ids, at),
    findWatheeqAdminsOf(db, ids),
    findOpenSuspensionsOf(db, ids),
    findCustomerContactsOf(db, ids),
  ]);
  return rows.map((tenant) => {
    const own = domains.filter((d) => d.tenant_id === tenant.id).map((d) => d.domain);
    const countOf = (status: string) =>
      Number(counts.find((c) => c.tenant_id === tenant.id && c.status === status)?.n ?? 0);
    const admin = admins.find((a) => a.tenant_id === tenant.id);
    const suspendedSince = suspensions.find((s) => s.tenant_id === tenant.id)?.started_at ?? null;
    const { state, readOnlyUntil, deletesOn } = deriveTenantLifecycle(
      {
        ready: own.length > 0 && withGc.includes(tenant.id),
        suspended: suspendedSince !== null,
        endsOn: tenant.ends_on,
        deletedAt: tenant.deleted_at,
      },
      at,
    );
    return {
      id: tenant.id,
      name: tenant.name,
      state,
      setupDays:
        state !== 'setting_up'
          ? null
          : Math.floor((at.getTime() - tenant.created_at.getTime()) / DAY_MS),
      createdAt: tenant.created_at.toISOString(),
      suspendedSince: suspendedSince?.toISOString() ?? null,
      endsOn: tenant.ends_on,
      readOnlyUntil,
      deletesOn,
      deletedOn: tenant.deleted_at === null ? null : riyadhDate(tenant.deleted_at),
      backupsExpireOn: tenant.backups_expire_on,
      domains: own,
      contacts: contacts
        .filter((c) => c.tenant_id === tenant.id)
        .map(({ name, email, locale }) => ({ name, email, locale })),
      userCounts: {
        prepared: countOf('prepared'),
        invited: countOf('invited'),
        pendingVerification: countOf('pending_verification'),
        active: countOf('active'),
        deactivated: countOf('deactivated'),
      },
      adminInvite:
        admin?.email != null && admin.status !== 'deactivated'
          ? {
              email: admin.email,
              state: admin.status === 'invited' ? ('pending' as const) : ('accepted' as const),
            }
          : null,
      deletion: summarizeDeletion(tenant),
    };
  });
}

/** One tenant's view, or null when no such tenant exists. */
export async function getTenantView(deps: Pick<Deps, 'db' | 'now'>, tenantId: string) {
  const tenant = await findTenantRow(deps.db, tenantId);
  if (!tenant) return null;
  const [view] = await buildTenantViews(deps, [tenant]);
  return view ?? null;
}
