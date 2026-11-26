/**
 * The sliding-window limit behind every 429 `too_many_attempts`: login failures, account emails,
 * and requester lookups each count calls over a window and allow at most `limit` of them.
 * Each counter keeps its own table and lock; this is the one place that decides the wait.
 *
 * `recent` holds the times of the calls still inside the window, oldest first.
 * Returns null when one more call fits, or the whole seconds to wait until one does (at least 1,
 * since `Retry-After: 0` would invite an immediate retry that is refused again).
 */
export function secondsUntilFree(
  recent: readonly Date[],
  limit: number,
  windowMs: number,
  at: Date,
): number | null {
  if (recent.length < limit) return null;
  // The call that must leave the window for one more to fit; with exactly `limit` calls it is the
  // oldest, and refused calls add no row, so a counter never holds more.
  const leaving = recent[recent.length - limit];
  if (!leaving) return null;
  const waitMs = leaving.getTime() + windowMs - at.getTime();
  return Math.max(1, Math.ceil(waitMs / 1000));
}
