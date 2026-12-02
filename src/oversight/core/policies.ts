import type { Permission } from '../../core/permissions.ts';

/**
 * Who may read the tenant-wide oversight view (`GET /oversight`): the holder of `oversight.tenant`,
 * the GC. A section manager holds `oversight.section` and is refused until the section view is
 * built (phase 8); a handler and a requester hold neither.
 */
export function canViewTenantOversight(permissions: readonly Permission[]): boolean {
  return permissions.includes('oversight.tenant');
}
