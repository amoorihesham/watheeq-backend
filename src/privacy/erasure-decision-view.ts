import type { ErasureDecisionRow } from './queries.ts';

/** The contract's `ErasureDecision`; an erased person keeps their ID and loses their name. */
export function toErasureDecision(row: ErasureDecisionRow) {
  const person = (id: string, name: string | null, erasedAt: Date | null) => ({
    id,
    name: erasedAt === null ? name : null,
    erased: erasedAt !== null,
  });
  return {
    id: row.id,
    subject: person(row.subject_id, row.subject_name, row.subject_erased_at),
    decision: row.decision,
    reason: row.reason,
    decidedBy: person(row.decider_id, row.decider_name, row.decider_erased_at),
    decidedAt: row.decided_at.toISOString(),
  };
}
