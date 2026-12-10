import type { Permission } from '../../core/permissions.ts';

/**
 * Who may read and change the tenant's setup (`org.manage`): email domains now, the working
 * calendar later. The IT-Admin and the Tenant-Admin hold it; the GC and handlers do not (ADR 0008).
 */
export function canManageOrg(permissions: readonly Permission[]): boolean {
  return permissions.includes('org.manage');
}
