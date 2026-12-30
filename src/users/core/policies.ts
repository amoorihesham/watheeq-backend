import { type Permission, ROLES, type Role } from '../../core/permissions.ts';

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

/**
 * The permission a role needs to be given or removed (the table on the contract's `users` tag):
 * `requester` takes `team.manage` or `org.manage`, `handler` and `section_manager` `team.manage`,
 * `it_admin` and `tenant_admin` `roles.manage_admin`. `gc` and `outgoing_gc` are never given this
 * way (`appointGc` does it), so no permission is enough.
 */
const ROLE_PERMISSIONS: Readonly<Record<Role, readonly Permission[]>> = {
  requester: ['team.manage', 'org.manage'],
  handler: ['team.manage'],
  section_manager: ['team.manage'],
  it_admin: ['roles.manage_admin'],
  tenant_admin: ['roles.manage_admin'],
  gc: [],
  outgoing_gc: [],
};

/** May the holder of these permissions give or remove this role? */
export function canGrantRole(permissions: readonly Permission[], role: Role): boolean {
  return ROLE_PERMISSIONS[role].some((permission) => permissions.includes(permission));
}

/** Where an invited address sits: on a domain this tenant registered, or on none it did. */
export type InviteDomain = 'registered' | 'unregistered';

/**
 * Who may invite this address with these roles (FR-2.2, FR-R6): every role given needs its own
 * permission, no roles at all is a requester invite and needs what `requester` needs
 * (`team.manage` or `org.manage`), and an address on no registered domain needs `org.manage` as
 * well.
 */
export function canInvite(
  permissions: readonly Permission[],
  roles: readonly Role[],
  domain: InviteDomain,
): boolean {
  const carried: readonly Role[] = roles.length === 0 ? ['requester'] : roles;
  const rolesAllowed = carried.every((role) => canGrantRole(permissions, role));
  return rolesAllowed && (domain === 'registered' || permissions.includes('org.manage'));
}

/** May the holder of these permissions invite anyone at all, that is, give some role? */
export function canInviteSomeone(permissions: readonly Permission[]): boolean {
  return ROLES.some((role) => canGrantRole(permissions, role));
}

/** The roles that do request work. An outgoing GC is given none of them (Q14, FR-8.9). */
export const WORKING_ROLES: readonly Role[] = ['handler', 'section_manager'];

/** Is this a working role (Q14)? Not `alertsGc`, which is about who the GC hears of (FR-R7). */
export function isWorkingRole(role: Role): boolean {
  return WORKING_ROLES.includes(role);
}

/** Does an invitation with these roles make the GC hear of it (FR-R7)? */
export function alertsGc(roles: readonly Role[]): boolean {
  return roles.includes('handler') || roles.includes('section_manager');
}

/** May the holder of these permissions appoint the GC (`appointGc`)? Only `roles.manage_admin`. */
export function canAppointGc(permissions: readonly Permission[]): boolean {
  return permissions.includes('roles.manage_admin');
}

/** May the holder of these permissions end the outgoing GC's access (`endOutgoingGc`)? Only `roles.manage_admin`. */
export function canEndOutgoingGc(permissions: readonly Permission[]): boolean {
  return permissions.includes('roles.manage_admin');
}

/**
 * May the holder of these permissions deactivate or reactivate a user? Only `users.status`
 * (IT-Admin, Tenant-Admin); it does not depend on which user, so it is judged before any read.
 */
export function canChangeUserStatus(permissions: readonly Permission[]): boolean {
  return permissions.includes('users.status');
}
