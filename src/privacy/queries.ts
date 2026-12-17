import type { Db } from '../platform/db/db.ts';

/**
 * The person an erasure decision is about, with their row locked `FOR NO KEY UPDATE`: the lock
 * every command that starts from a user takes first (codebase.md section 7), so a decision waits
 * for a deactivation, an erasure, or an accept that holds the row, and sees what they committed.
 */
export function lockSubject(db: Db, tenantId: string, userId: string) {
  return db
    .selectFrom('users')
    .select(['status', 'erased_at', 'email'])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', userId)
    .forNoKeyUpdate()
    .executeTakeFirst();
}

export type NewErasureDecision = {
  tenantId: string;
  userId: string;
  decision: 'carry_out' | 'refuse';
  reason: string | null;
  decidedBy: string;
  decidedAt: Date;
};

/** Stores one decision and returns its ID. */
export async function insertErasureDecision(db: Db, decision: NewErasureDecision) {
  const row = await db
    .insertInto('erasure_decisions')
    .values({
      tenant_id: decision.tenantId,
      user_id: decision.userId,
      decision: decision.decision,
      reason: decision.reason,
      decided_by: decision.decidedBy,
      decided_at: decision.decidedAt,
    })
    .returning(['id'])
    .executeTakeFirstOrThrow();
  return row.id;
}

/** The tenant's decisions, newest first, with the subject and the decider (name, erased flag). */
export function findErasureDecisions(db: Db, tenantId: string) {
  return db
    .selectFrom('erasure_decisions as d')
    .innerJoin('users as subject', (join) =>
      join.onRef('subject.tenant_id', '=', 'd.tenant_id').onRef('subject.id', '=', 'd.user_id'),
    )
    .innerJoin('users as decider', (join) =>
      join.onRef('decider.tenant_id', '=', 'd.tenant_id').onRef('decider.id', '=', 'd.decided_by'),
    )
    .select([
      'd.id',
      'd.decision',
      'd.reason',
      'd.decided_at',
      'd.user_id as subject_id',
      'subject.name as subject_name',
      'subject.erased_at as subject_erased_at',
      'd.decided_by as decider_id',
      'decider.name as decider_name',
      'decider.erased_at as decider_erased_at',
    ])
    .where('d.tenant_id', '=', tenantId)
    .orderBy('d.decided_at', 'desc')
    .orderBy('d.id', 'desc')
    .execute();
}

export type ErasureDecisionRow = Awaited<ReturnType<typeof findErasureDecisions>>[number];
