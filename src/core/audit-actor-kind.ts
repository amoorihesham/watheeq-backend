export const AUDIT_ACTOR_KINDS = ['user', 'system', 'watheeq'] as const;
export type AuditActorKind = (typeof AUDIT_ACTOR_KINDS)[number];

/**
 * A stored `actor_kind` as an `AuditActorKind`. The column is read as text, so a value outside the
 * three kinds is a defect in what was stored, not something to cast.
 */
export function toAuditActorKind(value: string): AuditActorKind {
  const kind = AUDIT_ACTOR_KINDS.find((known) => known === value);
  if (!kind) throw new Error(`Not an audit actor kind: ${value}`);
  return kind;
}
