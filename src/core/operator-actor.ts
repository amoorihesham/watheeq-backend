export const OPERATOR_ROLES = ['owner', 'support', 'billing'] as const;
export type OperatorRole = (typeof OPERATOR_ROLES)[number];

/**
 * A stored role as an `OperatorRole`. The column is read as text, so a value outside the three
 * roles is a defect in what was stored, not something to cast or treat as no access.
 */
export function toOperatorRole(value: string): OperatorRole {
  const role = OPERATOR_ROLES.find((known) => known === value);
  if (!role) throw new Error(`Not an operator role: ${value}`);
  return role;
}

/** Who is calling on the operator host: set by the operator session hook, never by a tenant one. */
export type OperatorActor = {
  operatorId: string;
  role: OperatorRole;
};
