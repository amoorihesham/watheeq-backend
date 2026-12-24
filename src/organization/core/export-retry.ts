/**
 * Minutes to wait after the n-th failed build of a tenant export before the sweep tries again:
 * the first retry comes at the next pass, then the wait grows to an hour and stays there for the
 * rest of the read-only window, so a store that is down for a day is asked about 20 times, not
 * 1,400.
 */
const WAITS = [1, 5, 15, 60] as const;

export function exportRetryMinutes(attempts: number): number {
  return WAITS[Math.min(Math.max(attempts, 1), WAITS.length) - 1] ?? 60;
}
