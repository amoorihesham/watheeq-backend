import type { Actor } from '../../core/actor.ts';
import type { Permission } from '../../core/permissions.ts';
import type { RequestState } from './request-state.ts';
import {
  currentDefinition,
  SERVICE_TYPES,
  type ServiceTypeDefinition,
  type ServiceTypeKey,
} from './service-types.ts';
import { canCloseCompleted, checkMove } from './stage-rules.ts';
import { mayEditTypeTo } from './submission.ts';

/** The one open pause of a request, as far as a policy cares: which kind (Q1: at most one at a time). */
export type PolicyPause = { kind: 'requester' | 'court' };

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

/** What most policies look at: the caller's relationship to the request and where it stands. */
export type RequestFacts = {
  requesterId: string;
  handlerId: string | null;
  /**
   * The current manager of the request's stored section; null when the request has no stamp or
   * its section has no manager. Loaded with the request row (phase 8).
   */
  sectionManagerId: string | null;
  state: RequestState;
  stageKey: string;
};

/**
 * What the pause policies and `allowedActionsFor` need on top of the facts. Both extras are
 * required, so a caller that forgets to load them does not compile; a caller that has no use for
 * them passes `RequestFacts` to a policy that only reads those.
 */
export type PolicyRequest = RequestFacts & {
  /** The service type key; court waits exist only on `litigation_case`. */
  serviceType: string;
  /** The request's open pause, or `null` for none. */
  openPause: PolicyPause | null;
};

/** May this actor do this action to this request? Checks a permission, then the relationship (ADR 0008). */
export type RequestPolicy = (actor: Actor, request: PolicyRequest) => boolean;

/** A policy that reads only the facts, so a command can call it without loading the pauses. */
export type FactsPolicy = (actor: Actor, request: RequestFacts) => boolean;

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
function canTriage(actor: Actor, request: RequestFacts): boolean {
  return actor.permissions.includes('request.triage') && request.state === 'waiting_triage';
}

/** Accept with a handler; the handler's eligibility is the command's check, not the policy's. */
export const canAccept: FactsPolicy = canTriage;

/** Reject with a reason. */
export const canReject: FactsPolicy = canTriage;

/**
 * Reassign an open request to another handler (FR-4.11): only a holder of `request.triage` (the
 * GC), and only while the request is open. Unlike accept it does not need a request waiting for
 * triage, and the relationship plays no part. The command checks the state first, as the 409
 * `invalid_transition`; whether the new handler is eligible is its check too, not the policy's.
 */
export const canReassign: FactsPolicy = (actor, request) =>
  actor.permissions.includes('request.triage') && request.state === 'open';

/**
 * Move a request to another requester (FR-8.8): only a holder of `request.triage` (the GC), on a
 * request waiting for triage or open. The old requester need not be deactivated. Whether the new
 * person may be the requester is the command's check, not the policy's.
 */
export const canChangeRequester: FactsPolicy = (actor, request) =>
  actor.permissions.includes('request.triage') &&
  (request.state === 'waiting_triage' || request.state === 'open');

/**
 * Delete a request (FR-8.12a): `request.delete` (the GC) on a closed or rejected request, never
 * on one still in work.
 */
export const canDelete: FactsPolicy = (actor, request) =>
  actor.permissions.includes('request.delete') &&
  (request.state === 'closed' || request.state === 'rejected');

/** Confirm or correct the type, priority, and text before accepting. */
export const canEdit: FactsPolicy = canTriage;

/**
 * Work on a request (FR-5.1): `request.work` (the permission) and being its assigned handler
 * (the relationship), on an open request. The GC is no exception: they work only requests
 * assigned to them. Someone who merely sees the request is refused.
 */
function canWork(actor: Actor, request: RequestFacts): boolean {
  return isAssignedHandler(actor, request) && request.state === 'open';
}

/** The relationship behind work: `request.work` (the permission) and being the assigned handler. */
function isAssignedHandler(actor: Actor, request: RequestFacts): boolean {
  return actor.permissions.includes('request.work') && request.handlerId === actor.userId;
}

/**
 * The section manager's relationship (Q2 (a)): `oversight.section` (the permission) and being the
 * current manager of the section stored on this request. It grants reading the internal record and
 * writing internal notes, never work: moving, thread messages, and pauses stay with the handler.
 * A request the manager filed is read as its requester, so the requester rule wins where it is asked.
 */
function isSectionManagerOf(actor: Actor, request: RequestFacts): boolean {
  return (
    actor.permissions.includes('oversight.section') && request.sectionManagerId === actor.userId
  );
}

/** The GC's part in a request: triaging holds for every request, whoever handles it. */
function isTriager(actor: Actor): boolean {
  return actor.permissions.includes('request.triage');
}

/** The requester of this request, whatever their role: a handler who filed it is its requester too. */
function isRequesterOf(actor: Actor, request: RequestFacts): boolean {
  return request.requesterId === actor.userId;
}

/**
 * The requester's side of a conversation: `request.submit` (the permission) and having filed this
 * request (the relationship). An outgoing GC or an IT admin who somehow filed one holds no
 * `request.submit`, so they write nothing (FR-8.9).
 */
function isWritingRequester(actor: Actor, request: RequestFacts): boolean {
  return actor.permissions.includes('request.submit') && isRequesterOf(actor, request);
}

/**
 * Move one stage, forward or back. Whether this particular target is allowed is `checkMove`'s
 * question, since it needs the definition; this only answers "may this person move this request".
 * Not offered in Approval: it is left only by approve or send-back, so a move button there
 * would be one the server always refuses.
 */
export const canMove: FactsPolicy = (actor, request) =>
  canWork(actor, request) && request.stageKey !== 'approval';

/** Close as completed or withdrawn by the handler; which outcome fits the stage is `canCloseCompleted`'s. */
export const canClose: FactsPolicy = canWork;

/**
 * The requester closes their own request (FR-2.10), from triage or any open stage. The
 * relationship is what matters: a handler or the GC holds `request.withdraw_own` too, but only
 * for requests they submitted themselves.
 */
export const canWithdraw: FactsPolicy = (actor, request) =>
  actor.permissions.includes('request.withdraw_own') &&
  request.requesterId === actor.userId &&
  (request.state === 'waiting_triage' || request.state === 'open');

/** The state rule behind approve and send-back; their commands check it as the 409, before the 403. */
export function inApproval(request: RequestFacts): boolean {
  return request.state === 'open' && request.stageKey === 'approval';
}

/**
 * The right to approve or send back, before the self-approval rule: `request.approve_any` (the GC,
 * on any request, an investigation included) or `request.approve` as the current manager of the
 * section stored on this request (FR-5.9, FR-5.10). The command checks it as the 403.
 */
export function hasApprovalRight(actor: Actor, request: RequestFacts): boolean {
  return (
    actor.permissions.includes('request.approve_any') ||
    (actor.permissions.includes('request.approve') && request.sectionManagerId === actor.userId)
  );
}

/**
 * A section manager approving or sending back a request they handle or filed (FR-5.11). The GC is
 * never one: `request.approve_any` may approve its own, and the audit event records `selfApproval`.
 * The command answers it 409 `self_approval`, after the 403.
 */
export function isSelfApproval(actor: Actor, request: RequestFacts): boolean {
  return (
    !actor.permissions.includes('request.approve_any') &&
    (request.handlerId === actor.userId || request.requesterId === actor.userId)
  );
}

/**
 * Who is told that a request moved into Approval (Q4): the manager of the stamped section, or the
 * GC when there is none, or when the manager's own approval would be `self_approval` (they handle
 * or filed it). An investigation, a section-less request, and a managerless section all arrive
 * here with no `sectionManagerId`. Null only when the tenant has no GC either.
 */
export function approverOf(
  request: Pick<RequestFacts, 'handlerId' | 'requesterId' | 'sectionManagerId'>,
  gcId: string | null,
): string | null {
  const manager = request.sectionManagerId;
  if (manager === null || manager === request.handlerId || manager === request.requesterId)
    return gcId;
  return manager;
}

/**
 * Approve: the request sits in Approval, the caller has the right, and it is not a section
 * manager's own handled or filed request, so a listed `approve` is one the server accepts.
 */
export const canApprove: FactsPolicy = (actor, request) =>
  inApproval(request) && hasApprovalRight(actor, request) && !isSelfApproval(actor, request);

/** Same audience and state as approve. */
export const canSendBack: FactsPolicy = canApprove;

/** Messages are accepted while waiting for triage and while open, never after close or reject. */
function acceptsMessages(request: RequestFacts): boolean {
  return request.state === 'waiting_triage' || request.state === 'open';
}

/**
 * A thread message: the requester of this request, its assigned handler, or the GC. Writing
 * takes a permission and then the relationship to this request, never `request.read_all`: the
 * outgoing GC reads everything and writes nothing (FR-8.9).
 */
export const canPostMessage: FactsPolicy = (actor, request) =>
  acceptsMessages(request) &&
  (isWritingRequester(actor, request) || isAssignedHandler(actor, request) || isTriager(actor));

/**
 * An internal note: the assigned handler, the GC, or the manager of the request's stored section,
 * never the requester of this request, even when their role would otherwise allow it (a handler
 * or section manager who filed the request is refused on it).
 */
export const canPostInternalNote: FactsPolicy = (actor, request) =>
  acceptsMessages(request) &&
  !isRequesterOf(actor, request) &&
  (isAssignedHandler(actor, request) || isTriager(actor) || isSectionManagerOf(actor, request));

/**
 * Reading internal notes, in any state: the assigned handler, the GC, the manager of the request's
 * stored section, or whoever reads every request (the outgoing GC, FR-8.9). The requester of this
 * request never does.
 */
export const canReadInternalNotes: FactsPolicy = (actor, request) =>
  !isRequesterOf(actor, request) &&
  (isAssignedHandler(actor, request) ||
    isTriager(actor) ||
    isSectionManagerOf(actor, request) ||
    actor.permissions.includes('request.read_all'));

/**
 * The record of changes is for legal users (`request.work` or `request.read_all`, so the outgoing
 * GC may read it), in any state, and never the requester of this request, even a handler who
 * filed it. Which requests a legal user sees at all is the visibility builder's question, asked before.
 */
export const canReadHistory: FactsPolicy = (actor, request) =>
  !isRequesterOf(actor, request) && seesDeadlines(actor.permissions);

/**
 * Ask the requester a question (FR-5.5): the assigned handler of an open request with no pause
 * open. One open pause per request (Q1), so a court wait blocks a question too. The state and the
 * open pause are the command's 409s, checked before this 403.
 */
export const canAskQuestion: RequestPolicy = (actor, request) =>
  canWork(actor, request) && request.openPause === null;

/**
 * Answer the open question: `request.submit` and having filed this request, whatever the role,
 * while a requester pause is open. Only an answer ends it, and no one else may answer for them.
 */
export const canAnswer: RequestPolicy = (actor, request) =>
  isWritingRequester(actor, request) &&
  request.state === 'open' &&
  request.openPause?.kind === 'requester';

/**
 * Wait on the court (FR-5.7): the assigned handler of an open litigation case with no question
 * open. Allowed while already waiting on the court, since the call then moves the hearing date (Q4).
 */
export const canStartCourtWait: RequestPolicy = (actor, request) =>
  canWork(actor, request) &&
  request.serviceType === 'litigation_case' &&
  (request.openPause === null || request.openPause.kind === 'court');

/** Resume after the court: the assigned handler, while the request waits on the court. */
export const canEndCourtWait: RequestPolicy = (actor, request) =>
  canWork(actor, request) && request.openPause?.kind === 'court';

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
  reassign: canReassign,
  change_requester: canChangeRequester,
  move: canMove,
  approve: canApprove,
  send_back: canSendBack,
  close: canClose,
  withdraw: canWithdraw,
  court_wait: canStartCourtWait,
  court_resume: canEndCourtWait,
  ask_question: canAskQuestion,
  answer: canAnswer,
  post_message: canPostMessage,
  post_internal_note: canPostInternalNote,
  delete: canDelete,
};

/** The actions this actor may take on this request, in the contract's order. */
export function allowedActionsFor(actor: Actor, request: PolicyRequest): RequestAction[] {
  return REQUEST_ACTIONS.filter((action) => ACTION_POLICIES[action]?.(actor, request) ?? false);
}

/**
 * The stages `move` accepts now from this caller, in definition order (FR-5.1, FR-5.2).
 * Built by asking `canMove` and then `checkMove` about every stage of the request's definition,
 * the same two checks the command makes, so a listed target is one the server accepts and no
 * stage rule is written twice. Empty whenever `move` is not in `allowedActions`.
 */
export function allowedMoveTargetsFor(
  actor: Actor,
  request: RequestFacts,
  def: ServiceTypeDefinition,
): string[] {
  if (!canMove(actor, request)) return [];
  return def.stages
    .map((stage) => stage.key)
    .filter((key) => checkMove(def, request.stageKey, key).ok);
}

/** The outcomes the handler may close with (the contract's `CloseInput.outcome`). */
export type CloseOutcome = 'completed' | 'withdrawn';

/**
 * The outcomes `close` accepts now from this caller (FR-5.12), in the order `completed`,
 * `withdrawn`. Asks `canClose` and then `canCloseCompleted`, like the command, so a listed outcome
 * is accepted. Empty whenever `close` is not in `allowedActions`.
 */
export function allowedCloseOutcomesFor(
  actor: Actor,
  request: RequestFacts,
  def: ServiceTypeDefinition,
): CloseOutcome[] {
  if (!canClose(actor, request)) return [];
  return canCloseCompleted(def, request.stageKey) ? ['completed', 'withdrawn'] : ['withdrawn'];
}

/**
 * The service types `edit` accepts now from this caller (FR-4.3), in the order of
 * `GET /service-types`. Asks `canEdit` and then `mayEditTypeTo` against the type's current
 * definition, like the command, so a listed type is accepted. Holds the current type, even an
 * investigation, which keeps its type. Empty whenever `edit` is not in `allowedActions`.
 */
export function allowedEditServiceTypesFor(
  actor: Actor,
  request: RequestFacts,
  currentType: ServiceTypeKey,
): ServiceTypeKey[] {
  if (!canEdit(actor, request)) return [];
  const from = currentDefinition(currentType);
  return SERVICE_TYPES.filter((to) => mayEditTypeTo(from, to)).map((to) => to.key);
}

/**
 * Does this caller see deadlines? Legal users do: those who work requests or read them all.
 * A requester never does (FR-2.9), so they cannot press legal with a clock they were not meant
 * to watch. Decided by permission, like every access rule (FR-R1).
 */
export function seesDeadlines(permissions: readonly Permission[]): boolean {
  return permissions.includes('request.work') || permissions.includes('request.read_all');
}
