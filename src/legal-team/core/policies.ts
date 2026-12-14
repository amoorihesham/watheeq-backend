import type { Permission } from '../../core/permissions.ts';

/**
 * Who may change sections, and read all of them (`team.manage`): the GC and the Tenant-Admin.
 * FR-R6 says "the GC"; ADR 0008 and the phase 7 default chose the permission, flagged again in
 * phase 8, not reopened.
 */
export function canManageSections(permissions: readonly Permission[]): boolean {
  return permissions.includes('team.manage');
}

/**
 * Who may call `listSections`: whoever manages sections (every section), and a section manager
 * (`oversight.section`), who sees only their own section; the caller's scope is decided by the read.
 */
export function canListSections(permissions: readonly Permission[]): boolean {
  return canManageSections(permissions) || permissions.includes('oversight.section');
}
