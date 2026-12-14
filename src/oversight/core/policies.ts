import type { Permission } from '../../core/permissions.ts';

/**
 * Who may read the oversight view (`GET /oversight`): the holder of `oversight.tenant` (the GC)
 * sees the tenant, and a caller whose oversight covers a section (`sectionId`, from
 * `findSectionScope`: a section manager who manages one now) sees that section. A section manager
 * of no section, a handler, and a requester are refused.
 */
export function canViewOversight(
  permissions: readonly Permission[],
  sectionId: string | null,
): boolean {
  return permissions.includes('oversight.tenant') || sectionId !== null;
}
