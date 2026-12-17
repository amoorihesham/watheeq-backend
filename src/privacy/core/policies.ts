import type { Permission } from '../../core/permissions.ts';

/** May the holder of these permissions list and decide erasure requests? Only `privacy.erasure`. */
export function canDecideErasure(permissions: readonly Permission[]): boolean {
  return permissions.includes('privacy.erasure');
}
