import type { StoredPause } from './request-clock.ts';
import type { RequestState } from './request-state.ts';

/** The question a request's requester is being asked now (the contract's `openQuestion`). */
export type OpenQuestion = { messageId: string; askedAt: Date };

/**
 * The question waiting on the requester: the open pause, when a question opened it.
 * The one rule behind `openQuestion` on both `RequestSummary` and `RequestDetail`, so the list and
 * the detail can never disagree about whether legal is waiting on the requester.
 *
 * Null unless the request is open, even if its pause row is still open: closing ends the pause,
 * but a closed or rejected request must never ask for an answer (contract). A court pause has no
 * question, so it is null too. It does not depend on the caller: the requester and legal see the
 * same value.
 */
export function openQuestionOf(
  state: RequestState,
  pauses: readonly StoredPause[],
): OpenQuestion | null {
  if (state !== 'open') return null;
  const open = pauses.find((p) => p.endedAt === null);
  return open?.questionMessageId
    ? { messageId: open.questionMessageId, askedAt: open.startedAt }
    : null;
}
