/** How many times an email is tried before it is given up on (design.md section 5). */
export const MAX_ATTEMPTS = 8;

/**
 * The wait after each failed attempt, in minutes: the first retry comes at the next pass, and the
 * waits grow so a mail server that is down for an hour is asked 7 times, not 60.
 * Seven waits sit between eight attempts; the whole schedule spans 22 hours 21 minutes.
 */
const RETRY_DELAY_MINUTES = [1, 5, 15, 60, 180, 360, 720] as const;

/** What to do after the `attempts`-th attempt failed: try again at an instant, or give up. */
export function afterFailure(
  attempts: number,
  failedAt: Date,
): { kind: 'retry'; at: Date } | { kind: 'give_up' } {
  const delay = RETRY_DELAY_MINUTES[attempts - 1];
  if (attempts >= MAX_ATTEMPTS || delay === undefined) return { kind: 'give_up' };
  return { kind: 'retry', at: new Date(failedAt.getTime() + delay * 60_000) };
}
