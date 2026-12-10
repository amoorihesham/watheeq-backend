import type { Permission } from '../../core/permissions.ts';

/**
 * Who may read and change the tenant's setup (`org.manage`): email domains now, the working
 * calendar later. The IT-Admin and the Tenant-Admin hold it; the GC and handlers do not (ADR 0008).
 */
export function canManageOrg(permissions: readonly Permission[]): boolean {
  return permissions.includes('org.manage');
}

/**
 * Who may change the SLA table (`team.manage`): the GC and the Tenant-Admin (ADR 0008; FR-1.4 says
 * "only the GC", and FR-R5 gives the Tenant-Admin every management permission).
 */
export function canManageSla(permissions: readonly Permission[]): boolean {
  return permissions.includes('team.manage');
}

/** Who may read the SLA table: whoever may change it, and `request.triage` (the GC's triage screen). */
export function canReadSla(permissions: readonly Permission[]): boolean {
  return canManageSla(permissions) || permissions.includes('request.triage');
}
