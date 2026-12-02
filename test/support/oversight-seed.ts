import type { Actor } from '../../src/core/actor.ts';
import { permissionsOf, type Role } from '../../src/core/permissions.ts';
import type { Deps } from '../../src/deps.ts';
import { acceptRequest } from '../../src/requests/commands/accept-request.ts';
import { approveRequest } from '../../src/requests/commands/approve-request.ts';
import { closeRequest } from '../../src/requests/commands/close-request.ts';
import {
  type CreateRequestInput,
  createRequest,
} from '../../src/requests/commands/create-request.ts';
import { moveRequestStage } from '../../src/requests/commands/move-request-stage.ts';
import { postMessage } from '../../src/requests/commands/post-message.ts';
import { startCourtWait } from '../../src/requests/commands/start-court-wait.ts';
import { withdrawRequest } from '../../src/requests/commands/withdraw-request.ts';
import { addRequester, makeTenant } from './tenant.ts';

/*
 * The oversight seed (phase 6, T12): 20 requests built through the real commands with the clock
 * moved between steps, whose every figure on `GET /oversight` and every queue of `GET /requests`
 * was worked out by hand from the design below BEFORE the test was written. The code never
 * computes an expectation; `EXPECTED_OVERSIGHT` is the table typed in.
 *
 * It is a fixture only: the e2e test profile stays empty at start (Q3), so changing this file
 * never needs a handoff.
 *
 * The world. Tenant "Seed Co" (the GC's): the default calendar (Sunday to Thursday, 08:00 to
 * 17:00 Riyadh, so a working day is 540 minutes) and the default SLA table. Instants are written
 * in Riyadh time. Reading instant NOW = Sun 2026-11-29 12:00, which is 240 working minutes into
 * that Sunday. No holiday falls in November 2026. Periods are Sunday weeks.
 * Durations in working minutes: notice normal 480; SLA legal_opinion normal 5400, urgent 2160;
 * draft_contract urgent 1620; litigation_case normal 8100.
 *
 * The 15 requests of Seed Co (submitted -> accepted, by whom, and what NOW makes of them):
 *
 *   key                   type / priority      submitted        accepted         at NOW
 *   triageFresh           legal_opinion normal Sun 11-29 09:00  - (logged for a new address)
 *                                                                              triage, 180 of 480: on track
 *   triageOverdue         legal_opinion normal Mon 11-23 09:00  -                triage, notice ended 11-23 17:00: overdue
 *   onTrack               legal_opinion normal Wed 11-25 08:00  Wed 11-25 09:00  handler 1; 1260 of 5400: on track
 *   atRisk                draft_contract urgent Tue 11-24 16:00 Wed 11-25 09:00  handler 1; 1260 of 1620 = 0.78: at risk
 *   overdue               legal_opinion urgent Thu 11-12 15:00  Sun 11-15 09:00  handler 2; 2160 reached Thu 11-19 09:00: overdue
 *   pausedRequester       legal_opinion normal Mon 11-09 15:00  Tue 11-10 09:00  handler 2; question Wed 11-11 10:00; 0.1 at the pause: on track, paused on the requester
 *   pausedCourt           litigation_case normal Wed 11-11 09:00 Wed 11-11 13:00 handler 1; court wait Thu 11-12 10:00; on track, paused on the court
 *   overduePaused         legal_opinion urgent Sun 11-08 08:00  Sun 11-08 09:00  handler 2; 2160 reached Thu 11-12 09:00, question Mon 11-16 10:00: overdue AND paused on the requester
 *   loggedAccepted        legal_opinion normal Wed 11-25 11:00  same instant     handler 2; GC logged for a new address and accepted at once; on track
 *   loggedThenAccepted    legal_opinion normal Tue 11-24 09:00  Tue 11-24 15:00  handler 1; GC logged for Hana, an active account; 1440 of 5400: on track
 *   completedA            legal_opinion normal Mon 11-02 09:00  Mon 11-02 11:00  handler 1; approved by the GC Thu 11-05 10:00 (closed, completed)
 *   completedB            legal_opinion normal Tue 11-03 10:30  Wed 11-04 10:30  handler 2; approved Mon 11-09 10:00 (closed, completed)
 *   withdrawnTriage       legal_opinion normal Mon 11-09 09:00  never            the requester withdrew in triage Mon 11-09 12:00
 *   withdrawnByRequester  legal_opinion normal Sun 11-01 10:00  Sun 11-01 15:00  handler 1; the requester withdrew Tue 11-10 11:00
 *   withdrawnByHandler    legal_opinion normal Thu 11-05 09:00  Thu 11-05 10:30  handler 2; the handler closed it withdrawn Sun 11-15 10:00
 *
 * The 5 requests of "Other Co", a second tenant that must appear in nothing: triage overdue
 * (Mon 11-23 09:30), open overdue (urgent, accepted Sun 11-15 09:00), open paused on the court
 * (accepted Wed 11-11 13:30), closed completed (approved Mon 11-02 12:00), and one the GC logged
 * for an active account (Tue 11-24 10:00, left in triage). Each would move a figure if it leaked.
 *
 * Expected figures at NOW, over the period 2026-11-01 to 2026-11-29:
 *
 *   waitingTriage      2   triageFresh, triageOverdue
 *   triageOverdue      1   triageOverdue
 *   open               8   onTrack, atRisk, overdue, pausedRequester, pausedCourt, overduePaused,
 *                          loggedAccepted, loggedThenAccepted
 *   atRisk             1   atRisk
 *   overdue            2   overdue, overduePaused (a paused request that was late stays late)
 *   pausedOnRequester  2   pausedRequester, overduePaused
 *   pausedOnCourt      1   pausedCourt
 *   closedCompleted    2   completedA, completedB
 *   closedWithdrawn    3   withdrawnTriage, withdrawnByRequester, withdrawnByHandler
 *   loggedOnBehalf     total 3 (triageFresh, loggedAccepted, loggedThenAccepted),
 *                      fromActiveAccounts 1 (loggedThenAccepted)
 *
 * Time to accept, wall-clock minutes from submit to accept, by the Sunday week of the acceptance.
 * Left out: withdrawnTriage (never accepted) and loggedAccepted (accepted at its own submit).
 *
 *   week of 11-01 (4, even): withdrawnByHandler 90, completedA 120, withdrawnByRequester 300,
 *                  completedB 1440 -> the median is the mean of 120 and 300 = 210
 *   week of 11-08 (3): overduePaused 60, pausedCourt 240, pausedRequester 1080 -> 240
 *   week of 11-15 (1): overdue, Thu 15:00 to Sun 09:00 = 66 h = 3960 -> 3960
 *   week of 11-22 (3): onTrack 60, loggedThenAccepted 360, atRisk 17 h = 1020 -> 360
 *   week of 11-29 (0): empty, median null
 *   by month (November): the 11 values 60 60 90 120 240 300 360 1020 1080 1440 3960 -> the 6th, 300
 *
 * Workload at NOW (one row per handler with something open, ordered by name):
 *
 *   handler 1  open normal 3 (onTrack, pausedCourt, loggedThenAccepted), urgent 1 (atRisk),
 *              at risk 1, overdue 0
 *   handler 2  open normal 2 (pausedRequester, loggedAccepted), urgent 2 (overdue, overduePaused),
 *              at risk 0, overdue 2
 *
 * Queues of `GET /requests` for the GC: triage 2, open 8, at_risk 1, overdue 2,
 * paused_requester 2, paused_court 1, closed 5, rejected 0, each with the keys above.
 */

/** The reading instant of the seed: Sunday 2026-11-29 12:00 in Riyadh. */
export const OVERSIGHT_NOW = new Date('2026-11-29T12:00:00+03:00');

/** The period the expected figures are for: calendar dates in Riyadh, both inclusive. */
export const OVERSIGHT_PERIOD = { from: '2026-11-01', to: '2026-11-29' } as const;

/** Who is in each queue, by seed key; the order inside a list means nothing. */
export type SeedKey =
  | 'triageFresh'
  | 'triageOverdue'
  | 'onTrack'
  | 'atRisk'
  | 'overdue'
  | 'pausedRequester'
  | 'pausedCourt'
  | 'overduePaused'
  | 'loggedAccepted'
  | 'loggedThenAccepted'
  | 'completedA'
  | 'completedB'
  | 'withdrawnTriage'
  | 'withdrawnByRequester'
  | 'withdrawnByHandler';

/** The table above, typed in by hand. The seed never computes any of it. */
export const EXPECTED_OVERSIGHT = {
  counts: {
    waitingTriage: 2,
    triageOverdue: 1,
    open: 8,
    atRisk: 1,
    overdue: 2,
    pausedOnRequester: 2,
    pausedOnCourt: 1,
    closedCompleted: 2,
    closedWithdrawn: 3,
  },
  loggedOnBehalf: { total: 3, fromActiveAccounts: 1 },
  timeToAcceptByWeek: [
    { periodStart: '2026-11-01', medianMinutes: 210, count: 4 },
    { periodStart: '2026-11-08', medianMinutes: 240, count: 3 },
    { periodStart: '2026-11-15', medianMinutes: 3960, count: 1 },
    { periodStart: '2026-11-22', medianMinutes: 360, count: 3 },
    { periodStart: '2026-11-29', medianMinutes: null, count: 0 },
  ],
  timeToAcceptByMonth: [{ periodStart: '2026-11-01', medianMinutes: 300, count: 11 }],
  workload: [
    { handler: 'one', openNormal: 3, openUrgent: 1, atRisk: 1, overdue: 0 },
    { handler: 'two', openNormal: 2, openUrgent: 2, atRisk: 0, overdue: 2 },
  ],
  queues: {
    triage: ['triageFresh', 'triageOverdue'],
    open: [
      'onTrack',
      'atRisk',
      'overdue',
      'pausedRequester',
      'pausedCourt',
      'overduePaused',
      'loggedAccepted',
      'loggedThenAccepted',
    ],
    at_risk: ['atRisk'],
    overdue: ['overdue', 'overduePaused'],
    paused_requester: ['pausedRequester', 'overduePaused'],
    paused_court: ['pausedCourt'],
    closed: [
      'completedA',
      'completedB',
      'withdrawnTriage',
      'withdrawnByRequester',
      'withdrawnByHandler',
    ],
    rejected: [],
  },
} as const satisfies {
  queues: Record<string, readonly SeedKey[]>;
  [key: string]: unknown;
};

const riyadh = (text: string) => new Date(`2026-${text.replace(' ', 'T')}:00+03:00`);

const actorOf = (tenantId: string, userId: string, role: Role): Actor => ({
  tenantId,
  userId,
  roles: [role],
  permissions: permissionsOf([role]),
});

type Fields = Pick<CreateRequestInput, 'serviceType' | 'priority'>;
const LEGAL = { serviceType: 'legal_opinion', priority: 'normal' } as const satisfies Fields;
const LEGAL_URGENT = { serviceType: 'legal_opinion', priority: 'urgent' } as const satisfies Fields;

/**
 * Builds the 20 requests on `db`, once per database (the two domains are fixed), and returns the
 * tenants, the request IDs by key, and `now`, the instant the expected figures are for. The clock
 * ends at `now`; read with `{ ...deps, now: fixedNow(now) }` or a server pinned there.
 */
export async function seedOversight({ db }: Pick<Deps, 'db'>) {
  let current = riyadh('10-30 09:00');
  const deps = { db, now: () => new Date(current) };
  /** Moves the clock forward to a Riyadh instant of 2026, `MM-DD HH:MM`; never backward. */
  const at = (text: string) => {
    const next = riyadh(text);
    if (next < current) throw new Error(`The seed's clock cannot go back to ${text}`);
    current = next;
  };

  const tenant = await makeTenant(deps, { name: 'Seed Co', domain: 'seed-co.sa' });
  const other = await makeTenant(deps, { name: 'Other Co', domain: 'other-co.sa' });
  const gc = actorOf(tenant.tenantId, tenant.gc.id, 'gc');
  const one = actorOf(tenant.tenantId, tenant.handlerOne.id, 'handler');
  const two = actorOf(tenant.tenantId, tenant.handlerTwo.id, 'handler');
  const otherGc = actorOf(other.tenantId, other.gc.id, 'gc');
  const otherOne = actorOf(other.tenantId, other.handlerOne.id, 'handler');

  const input = (fields: Fields, extra: Partial<CreateRequestInput> = {}): CreateRequestInput => ({
    ...fields,
    urgentReason: fields.priority === 'urgent' ? 'Hearing next week' : null,
    subject: 'Overtime policy for Ramadan',
    description: 'Does the new overtime policy comply with the labour law?',
    attachmentIds: [],
    onBehalfOf: null,
    acceptNow: null,
    ...extra,
  });

  /** A new requester of the tenant submits for themselves; returns the request and the requester's actor. */
  async function submit(
    who: typeof tenant,
    name: string,
    fields: Fields,
  ): Promise<{ id: string; requester: Actor }> {
    const user = await addRequester(deps, who, name);
    const requester = actorOf(who.tenantId, user.id, 'requester');
    const { id } = await createRequest(deps, requester, input(fields));
    return { id, requester };
  }

  /** The GC logs a request for an address, with `acceptNow` to accept it at once. */
  async function log(
    actor: Actor,
    email: string,
    name: string | null,
    acceptNow: { handlerId: string } | null = null,
  ) {
    const { id } = await createRequest(
      deps,
      actor,
      input(LEGAL, { onBehalfOf: { email, name, channel: 'call' }, acceptNow }),
    );
    return id;
  }

  const ask = (actor: Actor, id: string) =>
    postMessage(deps, actor, id, {
      kind: 'question',
      body: 'Which contract is this about?',
      attachmentIds: [],
      answersMessageId: null,
    });
  const move = (actor: Actor, id: string, toStageKey: string) =>
    moveRequestStage(deps, actor, id, { toStageKey });
  const accept = (actor: Actor, id: string, handlerId: string) =>
    acceptRequest(deps, actor, id, { handlerId });

  // Everything below is in time order, the two tenants interleaved.
  const hana = await addRequester(deps, tenant, 'Hana'); // an active account, before anyone logs for it
  const otherHana = await addRequester(deps, other, 'OtherHana');

  at('11-01 10:00');
  const withdrawnByRequester = await submit(tenant, 'withdrawn-by-requester', LEGAL);
  at('11-01 15:00');
  await accept(gc, withdrawnByRequester.id, tenant.handlerOne.id);

  at('11-02 09:00');
  const completedA = await submit(tenant, 'completed-a', LEGAL);
  at('11-02 09:30');
  const otherClosed = await submit(other, 'other-closed', LEGAL);
  at('11-02 10:00');
  await accept(otherGc, otherClosed.id, other.handlerOne.id);
  at('11-02 10:30');
  await move(otherOne, otherClosed.id, 'research');
  at('11-02 11:00');
  await accept(gc, completedA.id, tenant.handlerOne.id);
  await move(otherOne, otherClosed.id, 'drafting');
  at('11-02 11:30');
  await move(otherOne, otherClosed.id, 'approval');
  at('11-02 12:00');
  await approveRequest(deps, otherGc, otherClosed.id);
  at('11-02 14:00');
  await move(one, completedA.id, 'research');

  at('11-03 10:00');
  await move(one, completedA.id, 'drafting');
  at('11-03 10:30');
  const completedB = await submit(tenant, 'completed-b', LEGAL);

  at('11-04 10:30');
  await accept(gc, completedB.id, tenant.handlerTwo.id);
  at('11-04 11:00');
  await move(one, completedA.id, 'approval');
  at('11-04 12:00');
  await move(two, completedB.id, 'research');

  at('11-05 09:00');
  const withdrawnByHandler = await submit(tenant, 'withdrawn-by-handler', LEGAL);
  at('11-05 10:00');
  await approveRequest(deps, gc, completedA.id);
  at('11-05 10:30');
  await accept(gc, withdrawnByHandler.id, tenant.handlerTwo.id);
  at('11-05 11:00');
  await move(two, completedB.id, 'drafting');

  at('11-08 08:00');
  const overduePaused = await submit(tenant, 'overdue-paused', LEGAL_URGENT);
  at('11-08 09:00');
  await accept(gc, overduePaused.id, tenant.handlerTwo.id);
  at('11-08 09:30');
  await move(two, completedB.id, 'approval');

  at('11-09 09:00');
  const withdrawnTriage = await submit(tenant, 'withdrawn-triage', LEGAL);
  at('11-09 10:00');
  await approveRequest(deps, gc, completedB.id);
  at('11-09 12:00');
  await withdrawRequest(deps, withdrawnTriage.requester, withdrawnTriage.id);
  at('11-09 15:00');
  const pausedRequester = await submit(tenant, 'paused-requester', LEGAL);

  at('11-10 09:00');
  await accept(gc, pausedRequester.id, tenant.handlerTwo.id);
  at('11-10 11:00');
  await withdrawRequest(deps, withdrawnByRequester.requester, withdrawnByRequester.id);

  at('11-11 09:00');
  const pausedCourt = await submit(tenant, 'paused-court', {
    serviceType: 'litigation_case',
    priority: 'normal',
  });
  at('11-11 09:30');
  const otherPausedCourt = await submit(other, 'other-paused-court', {
    serviceType: 'litigation_case',
    priority: 'normal',
  });
  at('11-11 10:00');
  await ask(two, pausedRequester.id);
  at('11-11 13:00');
  await accept(gc, pausedCourt.id, tenant.handlerOne.id);
  at('11-11 13:30');
  await accept(otherGc, otherPausedCourt.id, other.handlerOne.id);

  at('11-12 10:00');
  await startCourtWait(deps, one, pausedCourt.id, { nextHearingDate: '2026-12-10' });
  at('11-12 10:30');
  await startCourtWait(deps, otherOne, otherPausedCourt.id, { nextHearingDate: '2026-12-10' });
  at('11-12 15:00');
  const overdue = await submit(tenant, 'overdue', LEGAL_URGENT);

  at('11-15 08:30');
  const otherOverdue = await submit(other, 'other-overdue', LEGAL_URGENT);
  at('11-15 09:00');
  await accept(gc, overdue.id, tenant.handlerTwo.id);
  await accept(otherGc, otherOverdue.id, other.handlerOne.id);
  at('11-15 10:00');
  await closeRequest(deps, two, withdrawnByHandler.id, { outcome: 'withdrawn' });

  at('11-16 10:00');
  await ask(two, overduePaused.id);

  at('11-23 09:00');
  const triageOverdue = await submit(tenant, 'triage-overdue', LEGAL);
  at('11-23 09:30');
  const otherTriageOverdue = await submit(other, 'other-triage-overdue', LEGAL);

  at('11-24 09:00');
  const loggedThenAccepted = await log(gc, hana.email, null);
  at('11-24 10:00');
  const otherLogged = await log(otherGc, otherHana.email, null);
  at('11-24 15:00');
  await accept(gc, loggedThenAccepted, tenant.handlerOne.id);
  at('11-24 16:00');
  const atRisk = await submit(tenant, 'at-risk', {
    serviceType: 'draft_contract',
    priority: 'urgent',
  });

  at('11-25 08:00');
  const onTrack = await submit(tenant, 'on-track', LEGAL);
  at('11-25 09:00');
  await accept(gc, onTrack.id, tenant.handlerOne.id);
  await accept(gc, atRisk.id, tenant.handlerOne.id);
  at('11-25 11:00');
  const loggedAccepted = await log(gc, `newcomer-accepted@${tenant.domain}`, 'Nora', {
    handlerId: tenant.handlerTwo.id,
  });

  at('11-29 09:00');
  const triageFresh = await log(gc, `newcomer-triage@${tenant.domain}`, 'Salma');

  at('11-29 12:00');
  if (current.getTime() !== OVERSIGHT_NOW.getTime()) throw new Error('The seed ends off NOW');

  const ids: Record<SeedKey, string> = {
    triageFresh,
    triageOverdue: triageOverdue.id,
    onTrack: onTrack.id,
    atRisk: atRisk.id,
    overdue: overdue.id,
    pausedRequester: pausedRequester.id,
    pausedCourt: pausedCourt.id,
    overduePaused: overduePaused.id,
    loggedAccepted,
    loggedThenAccepted,
    completedA: completedA.id,
    completedB: completedB.id,
    withdrawnTriage: withdrawnTriage.id,
    withdrawnByRequester: withdrawnByRequester.id,
    withdrawnByHandler: withdrawnByHandler.id,
  };
  return {
    tenant,
    other,
    ids,
    /** The other tenant's five requests, which no figure or queue of `tenant` may hold. */
    otherIds: [
      otherTriageOverdue.id,
      otherOverdue.id,
      otherPausedCourt.id,
      otherClosed.id,
      otherLogged,
    ],
    now: OVERSIGHT_NOW,
  };
}
