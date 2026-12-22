/**
 * The fixed role-to-permission map of ADR 0008. Access is checked by permission, never by role
 * name (FR-R1, FR-R2), so this file is the one place that knows what a role may do.
 */

export const ROLES = [
  'requester',
  'handler',
  'section_manager',
  'gc',
  'it_admin',
  'tenant_admin',
  'outgoing_gc',
] as const;

export type Role = (typeof ROLES)[number];

/** In the order of the ADR 0008 catalogue; every list of permissions is returned in this order. */
export const PERMISSIONS = [
  'request.submit',
  'request.withdraw_own',
  'request.log_on_behalf',
  'request.work',
  'request.approve',
  'request.approve_any',
  'request.triage',
  'request.read_all',
  'request.delete',
  'oversight.section',
  'oversight.tenant',
  'team.manage',
  'org.manage',
  'users.status',
  'roles.manage_admin',
  'privacy.erasure',
  'audit.read',
  'tenant.export',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

const ROLE_PERMISSIONS: Readonly<Record<Role, readonly Permission[]>> = {
  requester: ['request.submit', 'request.withdraw_own'],
  handler: ['request.submit', 'request.withdraw_own', 'request.log_on_behalf', 'request.work'],
  section_manager: [
    'request.submit',
    'request.withdraw_own',
    'request.log_on_behalf',
    'request.work',
    'request.approve',
    'oversight.section',
  ],
  gc: [
    'request.submit',
    'request.withdraw_own',
    'request.log_on_behalf',
    'request.work',
    'request.approve',
    'request.approve_any',
    'request.triage',
    'request.read_all',
    'request.delete',
    'oversight.tenant',
    'team.manage',
    'privacy.erasure',
    'audit.read',
    'tenant.export',
  ],
  it_admin: ['org.manage', 'users.status'],
  tenant_admin: ['team.manage', 'org.manage', 'users.status', 'roles.manage_admin', 'audit.read'],
  outgoing_gc: ['request.read_all'],
};

/** The union of the permissions of the given roles, each once, in catalogue order. */
export function permissionsOf(roles: readonly Role[]): Permission[] {
  const held = new Set(roles.flatMap((role) => ROLE_PERMISSIONS[role]));
  return PERMISSIONS.filter((permission) => held.has(permission));
}

/** The roles that grant this permission, in role order; for queries that select users by permission. */
export function rolesWith(permission: Permission): Role[] {
  return ROLES.filter((role) => ROLE_PERMISSIONS[role].includes(permission));
}
