export const IDLE_MS = 30 * 60_000;
export const ABSOLUTE_MS = 12 * 60 * 60_000;

export function isSessionAlive(s: { createdAt: Date; lastSeenAt: Date }, now: Date): boolean {
  return (
    now.getTime() - s.lastSeenAt.getTime() < IDLE_MS &&
    now.getTime() - s.createdAt.getTime() < ABSOLUTE_MS
  );
}
