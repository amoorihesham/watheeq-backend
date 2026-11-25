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

/** A legal user: holds `request.work` or `request.read_all` (the same test as `seesDeadlines`). */
function isLegal(actor: Actor): boolean {
  return seesDeadlines(actor.permissions);
}

/**
 * Work on a request (FR-5.1): `request.work` (the permission) and being its assigned handler
 * (the relationship), on an open request. The GC is no exception: they work only requests
 * assigned to them. Someone who merely sees the request is refused.
 */
function canWork(actor: Actor, request: PolicyRequest): boolean {
  return (
    actor.permissions.includes('request.work') &&
    request.handlerId === actor.userId &&
    request.state === 'open'
  );
}

/**
 * Move one stage, forward or back. Whether this particular target is allowed is `checkMove`'s
 * question, since it needs the definition; this only answers "may this person move this request".
 */
export const canMove: RequestPolicy = canWork;

/** Close as completed or withdrawn by the handler; which outcome fits the stage is `canCloseCompleted`'s. */
export const canClose: RequestPolicy = canWork;

/**
 * The requester closes their own request (FR-2.10), from triage or any open stage. The
 * relationship is what matters: a handler or the GC holds `request.withdraw_own` too, but only
 * for requests they submitted themselves.
 */
export const canWithdraw: RequestPolicy = (actor, request) =>
  actor.permissions.includes('request.withdraw_own') &&
  request.requesterId === actor.userId &&
  (request.state === 'waiting_triage' || request.state === 'open');

/**
 * Approve (GC only this phase, Q2): `request.approve_any`, and the request sits in Approval.
 * The handler relationship plays no part, so the GC may approve what they handle themselves.
 */
export const canApprove: RequestPolicy = (actor, request) =>
  actor.permissions.includes('request.approve_any') &&
  request.state === 'open' &&
  request.stageKey === 'approval';

/** Same audience and state as approve this phase. */
export const canSendBack: RequestPolicy = canApprove;

/** Messages are accepted while waiting for triage and while open, never after close or reject. */
function acceptsMessages(request: PolicyRequest): boolean {
  return request.state === 'waiting_triage' || request.state === 'open';
}

/**
 * A thread message: the requester on their own request, or a legal user. Whether a legal user
 * sees this request at all is the visibility builder's question, asked before the policy.
 */
export const canPostMessage: RequestPolicy = (actor, request) =>
  acceptsMessages(request) && (request.requesterId === actor.userId || isLegal(actor));

/** An internal note: legal users only, so a requester is refused even on their own request. */
export const canPostInternalNote: RequestPolicy = (actor, request) =>
  acceptsMessages(request) && isLegal(actor);

/** The record of changes is for legal users, in any state, including a closed request. */
export const canReadHistory: RequestPolicy = (actor) => isLegal(actor);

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
  move: canMove,
  close: canClose,
  withdraw: canWithdraw,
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
