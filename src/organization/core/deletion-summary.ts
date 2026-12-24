/** The columns of a tenant row that tell how its deletion goes. */
export type DeletionFacts = {
  deletion_attempts: number;
  deletion_failed_at: Date | null;
  deletion_next_at: Date | null;
  deletion_stopped_at: Date | null;
  deleted_at: Date | null;
};

/**
 * `Tenant.deletion` of `operator.yaml`: null until a counted run has ended and been recorded. A
 * run still working is counted in `attempts` while `lastRunAt` is the one before it. A stopped or
 * deleted tenant has no next run, whatever retry time its row still holds.
 */
export function summarizeDeletion(facts: DeletionFacts) {
  const deleted = facts.deleted_at !== null;
  const stopped = facts.deletion_stopped_at !== null;
  const lastRunAt = facts.deleted_at ?? facts.deletion_failed_at;
  if (facts.deletion_attempts === 0 || lastRunAt === null) return null;
  return {
    result: deleted ? ('succeeded' as const) : ('failed' as const),
    attempts: facts.deletion_attempts,
    lastRunAt: lastRunAt.toISOString(),
    nextRunAt: deleted || stopped ? null : (facts.deletion_next_at?.toISOString() ?? null),
    stopped,
  };
}
