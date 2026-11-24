import type { Actor } from '../../core/actor.ts';
import type { Permission } from '../../core/permissions.ts';
import type { RequestState } from './request-state.ts';

/** Everything a caller may do to a request, in the order of the contract's `RequestAction`. */
export const REQUEST_ACTIONS = [
  'accept',
  'reject',
  'edit',
  'reassign',
  'move',
  'approve',
  'send_back',
  'close',
  'withdraw',
  'court_wait',
  'court_resume',
  'change_requester',
  'ask_question',
  'answer',
  'post_message',
  'post_internal_note',
  'delete',
] as const;

export type RequestAction = (typeof REQUEST_ACTIONS)[number];

/** What a policy may look at: the caller's relationship to the request and where it stands. */
export type PolicyRequest = {
  requesterId: string;
  handlerId: string | null;
  state: RequestState;
  stageKey: string;
};

/** May this actor do this action to this request? Checks a permission, then the relationship (ADR 0008). */
export type RequestPolicy = (actor: Actor, request: PolicyRequest) => boolean;

/**
 * Triage (FR-4.5 to FR-4.10): only a holder of `request.triage` (the GC), and only while the
 * request waits for triage. The relationship plays no part: the GC triages a request they
 * submitted themselves like any other.
 *
 * The state is part of the policy so `allowedActions` offers no triage button on an open
 * request. A command must still check the state on its own, first, after its row lock: a GC
 * whose second accept lost the race is refused 409 `not_in_triage`, not 403, because what
 * changed is the request, not their right to triage.
 */
function canTriage(actor: Actor, request: PolicyRequest): boolean {
  return actor.permissions.includes('request.triage') && request.state === 'waiting_triage';
}

/** Accept with a handler; the handler's eligibility is the command's check, not the policy's. */
export const canAccept: RequestPolicy = canTriage;

/** Reject with a reason. */
export const canReject: RequestPolicy = canTriage;

/** Confirm or correct the type, priority, and text before accepting. */
export const canEdit: RequestPolicy = canTriage;

/**
 * One policy per action whose endpoint is live. Each command calls its policy before acting,
 * and `allowedActionsFor` asks the same functions, so a button the frontend shows is one the
 * server then accepts.
 * A policy enters this map only with its route: an action listed without one would be a
 * button the server refuses (phase 1 decisions). A test checks each entry has a route.
 */
export const ACTION_POLICIES: Partial<Record<RequestAction, RequestPolicy>> = {
  edit: canEdit,
  accept: canAccept,
  reject: canReject,
};

/** The actions this actor may take on this request, in the contract's order. */
export function allowedActionsFor(actor: Actor, request: PolicyRequest): RequestAction[] {
  return REQUEST_ACTIONS.filter((action) => ACTION_POLICIES[action]?.(actor, request) ?? false);
}

/**
 * Does this caller see deadlines? Legal users do: those who work requests or read them all.
 * A requester never does (FR-2.9), so they cannot press legal with a clock they were not meant
 * to watch. Decided by permission, like every access rule (FR-R1).
 */
export function seesDeadlines(permissions: readonly Permission[]): boolean {
  return permissions.includes('request.work') || permissions.includes('request.read_all');
}
