import type { Actor } from '../../core/actor.ts';
import { secondsUntilFree } from '../../core/attempt-window.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { insertLookup, lockLookupsOf, recentLookupsOf } from '../queries.ts';

/** Contract: 60 calls per user per hour, one budget for `GET /requesters/lookup` and `POST /requests` with `onBehalfOf`. */
export const LOOKUP_LIMIT = 60;
export const LOOKUP_WINDOW_MS = 60 * 60 * 1000;

/**
 * Counts one call against the caller's hourly lookup budget, or refuses it with 429 and the wait.
 * The lookup and a create that carries `onBehalfOf` both come here, so they spend one budget under
 * one key: the create's 422 answers reveal what the lookup would, and must not be an unlimited
 * copy of it.
 *
 * It runs in its own transaction, committed before the caller's work, so the count stays even
 * when the call is then refused (the contract counts a 422 too); a refused call (429) is not
 * counted. The lock makes two calls at the same instant count one after the other, so they cannot
 * both take the last free slot.
 */
export async function takeLookupSlot(
  { db }: Pick<Deps, 'db'>,
  actor: Actor,
  at: Date,
): Promise<void> {
  await db.transaction().execute(async (tx) => {
    await lockLookupsOf(tx, actor.tenantId, actor.userId);
    const recent = await recentLookupsOf(
      tx,
      actor.tenantId,
      actor.userId,
      new Date(at.getTime() - LOOKUP_WINDOW_MS),
    );
    const retryAfterSeconds = secondsUntilFree(recent, LOOKUP_LIMIT, LOOKUP_WINDOW_MS, at);
    if (retryAfterSeconds !== null) {
      throw new Refusal('rate_limited', 'too_many_attempts', { retryAfterSeconds });
    }
    await insertLookup(tx, actor.tenantId, actor.userId, at);
  });
}
