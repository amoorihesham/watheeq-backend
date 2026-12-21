import type { Deps } from '../deps.ts';
import { findTenantGcId } from '../users/tenant-gc.ts';
import {
  countUsersByStatus,
  findEmailDomains,
  findTenantRow,
  findWatheeqAdminInvite,
} from './queries.ts';

const DAY_MS = 24 * 3_600_000;

/**
 * One tenant as the operator API shows it (`Tenant` in `operator.yaml`): name, derived state,
 * domains, and counts, with no request content and no person's name (FR-O0.2). The state is not
 * stored: `setting_up` until the tenant has a domain and a live GC, then `ready` (FR-O2.4).
 * `adminInvite` follows the account `createTenant` invited (`tenants.watheeq_admin_id`), not the
 * oldest Tenant-Admin: null for a tenant made without an operator, and null once that account is
 * erased (no address left) or deactivated (no invite left to fix).
 * Null when no such tenant exists.
 */
export async function getTenantView({ db, now }: Pick<Deps, 'db' | 'now'>, tenantId: string) {
  const tenant = await findTenantRow(db, tenantId);
  if (!tenant) return null;
  const at = now();
  const [domains, counts, gcId, admin] = await Promise.all([
    findEmailDomains(db, tenantId),
    countUsersByStatus(db, tenantId),
    findTenantGcId(db, tenantId, at),
    findWatheeqAdminInvite(db, tenantId),
  ]);
  const countOf = (status: string) => Number(counts.find((c) => c.status === status)?.n ?? 0);
  const ready = domains.length > 0 && gcId !== null;
  return {
    id: tenant.id,
    name: tenant.name,
    state: ready ? ('ready' as const) : ('setting_up' as const),
    setupDays: ready ? null : Math.floor((at.getTime() - tenant.created_at.getTime()) / DAY_MS),
    createdAt: tenant.created_at.toISOString(),
    domains: domains.map((d) => d.domain),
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
  };
}
