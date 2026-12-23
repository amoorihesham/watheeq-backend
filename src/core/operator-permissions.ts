import type { OperatorActor, OperatorRole } from './operator-actor.ts';
import { Refusal } from './refusal.ts';

/**
 * The fixed role-to-permission map of the operator API (FR-O1.6). Access is checked by permission,
 * never by role name, so this file is the one place that knows what an operator role may do. An
 * operation open to every signed-in operator, or to no one, needs no entry here.
 */

export const OPERATOR_PERMISSIONS = [
  'manage_operators',
  'read_operator_events',
  'manage_tenants',
  'manage_tenant_account',
  'manage_tenant_end',
] as const;

export type OperatorPermission = (typeof OPERATOR_PERMISSIONS)[number];

export const OPERATOR_ROLE_PERMISSIONS: Readonly<
  Record<OperatorRole, readonly OperatorPermission[]>
> = {
  owner: [
    'manage_operators',
    'read_operator_events',
    'manage_tenants',
    'manage_tenant_account',
    'manage_tenant_end',
  ],
  support: ['manage_tenants'],
  billing: ['manage_tenant_account'],
};

export function roleCan(role: OperatorRole, permission: OperatorPermission): boolean {
  return OPERATOR_ROLE_PERMISSIONS[role].includes(permission);
}

export function operatorCan(actor: OperatorActor, permission: OperatorPermission): boolean {
  return roleCan(actor.role, permission);
}

/** Throws the 403 `forbidden` refusal when the operator's role lacks the permission. */
export function requireOperatorPermission(
  actor: OperatorActor,
  permission: OperatorPermission,
): void {
  if (!operatorCan(actor, permission)) throw new Refusal('forbidden', 'forbidden');
}
