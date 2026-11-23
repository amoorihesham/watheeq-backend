import type { Permission } from '../../core/permissions.ts';

/** The lists a caller can ask for (contract `RequestQueue`). */
export const REQUEST_QUEUES = [
  'mine',
  'triage',
  'open',
  'at_risk',
  'overdue',
  'paused_requester',
  'paused_court',
  'assigned_to_me',
  'closed',
  'rejected',
] as const;

export type RequestQueue = (typeof REQUEST_QUEUES)[number];

/**
 * May this caller ask for this queue? Everyone may list their own requests (`mine`); every other
 * queue is a legal work list, open to those who work requests or read them all.
 * A requester asking for `triage` is refused rather than shown an empty list, so the frontend
 * learns the screen is not theirs instead of showing a queue that is always empty.
 */
export function mayUseQueue(permissions: readonly Permission[], queue: RequestQueue): boolean {
  if (queue === 'mine') return true;
  return permissions.includes('request.work') || permissions.includes('request.read_all');
}

/**
 * The queue used when the caller names none: a requester gets their own list, a legal user gets
 * everything they may see.
 */
export function defaultQueue(permissions: readonly Permission[]): RequestQueue | null {
  return mayUseQueue(permissions, 'triage') ? null : 'mine';
}
