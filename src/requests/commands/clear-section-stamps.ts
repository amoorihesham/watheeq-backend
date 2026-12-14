import type { Transaction } from 'kysely';
import type { DB } from '../../platform/db/schema.ts';
import { clearSectionStampsOf, clearStampsOfOpenRequestsOf } from '../queries.ts';

/**
 * The two places a request's section is removed without a new handler (Q3). `requests` owns the
 * table, so `legal-team` and `users` call these instead of updating requests themselves. Both run
 * in the caller's transaction (the type refuses the pool) and lock the request rows they change.
 */

/**
 * `deleteSection`: every request that carries the section, open and closed, loses it, so it goes
 * to the GC for approval and breaches and leaves every section figure. Call it before locking the
 * section row: every request command locks the request and then reads the section, so requests
 * first, then sections, is the one order that cannot deadlock.
 */
export async function clearStampsOfSection(
  db: Transaction<DB>,
  input: { tenantId: string; sectionId: string },
): Promise<void> {
  await clearSectionStampsOf(db, input.tenantId, input.sectionId);
}

/**
 * `appointGc`: the appointee becomes the GC, who is never in a section, so their open requests
 * carry no stamp, like any request the GC handles. The caller holds the user's row.
 */
export async function clearStampsOfOpenWork(
  db: Transaction<DB>,
  input: { tenantId: string; userId: string },
): Promise<void> {
  await clearStampsOfOpenRequestsOf(db, input.tenantId, input.userId);
}
