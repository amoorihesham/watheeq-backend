export const OPERATOR_IDLE_MS = 15 * 60_000;
export const OPERATOR_ABSOLUTE_MS = 8 * 60 * 60_000;

export function isOperatorSessionAlive(
  s: { createdAt: Date; lastSeenAt: Date },
  now: Date,
): boolean {
  return (
    now.getTime() - s.lastSeenAt.getTime() < OPERATOR_IDLE_MS &&
    now.getTime() - s.createdAt.getTime() < OPERATOR_ABSOLUTE_MS
  );
}
