import type { Permission } from '../../core/permissions.ts';

/**
 * Who may list the tenant's users (`GET /users`): whoever manages people in some way, the GC and
 * Tenant-Admin through `team.manage`, the IT-Admin through `users.status`, and the Tenant-Admin
 * through `roles.manage_admin`. Everyone else sees people only as names on requests.
 */
export function canListUsers(permissions: readonly Permission[]): boolean {
  return LIST_USERS_PERMISSIONS.some((permission) => permissions.includes(permission));
}

const LIST_USERS_PERMISSIONS: readonly Permission[] = [
  'team.manage',
  'users.status',
  'roles.manage_admin',
];
