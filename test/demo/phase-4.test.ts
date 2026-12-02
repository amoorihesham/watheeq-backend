import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { loadContract } from '../../src/platform/contract/contract.ts';
import { fixedNow } from '../../src/platform/time/now.ts';
import { DEMO_PASSWORD } from '../../src/scripts/demo-tenant.ts';
import { createSweep } from '../../src/sweep/sweep.ts';
import {
  browser as browserOn,
  DEMO_TEST_TIMEOUT,
  type DemoServer,
  startDemoServer,
} from '../support/demo-server.ts';
import { localEnv, useTestDeps } from '../support/deps.ts';
import { clearMailTo, mailTo } from '../support/mailpit.ts';
import { NOT_BUILT } from '../support/operations.ts';

/**
 * The phase 4 exit demos (phase-4.md T12), against a seeded server with the clock pinned
 * (`test/support/demo-server.ts`). Everyone acts over HTTP after logging in.
 *
 * A pinned server never moves, so "day 2" and "day 5" are separate servers on the same database:
 * the file stops one and starts the next with a later pin, as an owner would restart the server
 * with another `WATHEEQ_NOW`. A request is always filed and accepted on day 1 (Sunday 10:00).
 * Only the email send is driven from here, by running the sweep's pass once.
 */
const DAY_1 = '2026-11-08T10:00:00+03:00'; // Sunday, 10:00 Riyadh
const DAY_2 = '2026-11-09T10:00:00+03:00'; // Monday
const DAY_5 = '2026-11-12T10:00:00+03:00'; // Thursday
const t = useTestDeps();
let server: DemoServer | undefined;

async function serverAt(pinned: string) {
  await server?.stop();
  server = await startDemoServer(t.url, pinned, { sweep: false });
}

afterAll(() => server?.stop());

type Person = ReturnType<typeof browserOn>;
/**
 * Runs the sweep's pass once. The demo servers start without their own sweep, so nothing else
 * holds the pass lock and the pass always runs, with this file's pinned clock.
 */
async function sendEmails(at: string) {
  const sweep = createSweep(
    { ...t.deps, now: fixedNow(new Date(at)) },
    { log: { info: () => {}, warn: () => {}, error: () => {} } },
  );
  if (!(await sweep.tick()).ran) throw new Error('The sweep lock was taken');
}

async function loggedIn(email: string, password = DEMO_PASSWORD) {
  if (!server) throw new Error('No server');
  const person = browserOn(server.base);
  const res = await person.call('login', '/auth/login', person.json('POST', { email, password }));
  expect(res.status).toBe(200);
  return person;
}

/** A new requester on acme.sa who signed up and verified through the emailed link (day 1 server). */
async function newRequester() {
  if (!server) throw new Error('No server');
  const person = browserOn(server.base);
  const email = `requester-${randomUUID()}@acme.sa`;
  const password = 'correct-horse-battery';
  await clearMailTo(email);
  await person.call(
    'signup',
    '/auth/signup',
    person.json('POST', { email, name: 'Sara Al-Qahtani', locale: 'en' }),
  );
  await sendEmails(DAY_1);
  const [verify] = await mailTo(email);
  const link = new URL(verify?.text.match(/https?:\/\/\S+/)?.[0] ?? '');
  await person.call(
    'verifyEmail',
    '/auth/verify-email',
    person.json('POST', { token: link.searchParams.get('token'), password }),
  );
  return { email, password };
}

/** On the day 1 server: the requester files a request of `serviceType`, the GC accepts it for handler1. */
async function filedAndAccepted(serviceType: string) {
  const { email, password } = await newRequester();
  const requester = await loggedIn(email, password);
  const gc = await loggedIn('gc@acme.sa');
  const submitted = await requester.call(
    'createRequest',
    '/requests',
    requester.json('POST', {
      serviceType,
      priority: 'normal',
      urgentReason: null,
      subject: `Demo ${serviceType}`,
      description: 'Created by the phase 4 demo.',
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    }),
  );
  expect(submitted.status).toBe(201);
  const id: string = submitted.json().id;
  const picker = await gc.call('listUsers', '/users?assignable=true');
  const handler = picker
    .json()
    .items.find((u: { email: string }) => u.email === 'handler1@acme.sa');
  const accepted = await gc.call(
    'acceptRequest',
    `/requests/${id}/accept`,
    gc.json('POST', { handlerId: handler.id }),
  );
  expect(accepted.status).toBe(200);
  return { id, email, password, reference: accepted.json().reference as string };
}

const detail = async (person: Person, id: string) =>
  (await person.call('getRequest', `/requests/${id}`)).json();

const post = (
  person: Person,
  id: string,
  kind: string,
  body: string,
  answersMessageId: string | null = null,
) =>
  person.call(
    'postMessage',
    `/requests/${id}/messages`,
    person.json('POST', { kind, body, attachmentIds: [], answersMessageId }),
  );

/**
 * Working minutes between two instants, counted here and not by the engine: Sunday to Thursday,
 * 08:00 to 17:00 in Riyadh (UTC+3, no daylight saving), and no holiday falls in the dates used.
 */
function workingMinutes(from: string, to: string): number {
  const RIYADH = 3 * 3600_000;
  const DAY = 24 * 3600_000;
  let total = 0;
  const first = Math.floor((Date.parse(from) + RIYADH) / DAY);
  const last = Math.floor((Date.parse(to) + RIYADH) / DAY);
  for (let day = first; day <= last; day++) {
    const weekday = new Date(day * DAY).getUTCDay(); // 0 Sunday, 5 Friday, 6 Saturday
    if (weekday === 5 || weekday === 6) continue;
    const opens = day * DAY - RIYADH + 8 * 3600_000;
    const closes = day * DAY - RIYADH + 17 * 3600_000;
    const start = Math.max(opens, Date.parse(from));
    const end = Math.min(closes, Date.parse(to));
    if (end > start) total += (end - start) / 60_000;
  }
  return total;
}

describe('phase 4 exit demos, against a running server with the clock pinned', {
  timeout: DEMO_TEST_TIMEOUT,
}, () => {
  it('counts working minutes the way the demo expects: a Monday 10:00 to Thursday 10:00 pause is three working days', () => {
    // Monday 420 (10:00 to 17:00), Tuesday 540, Wednesday 540, Thursday 120 (08:00 to 10:00).
    expect(workingMinutes(new Date(DAY_2).toISOString(), new Date(DAY_5).toISOString())).toBe(
      420 + 540 + 540 + 120,
    );
  });

  it('a question on day 2 and its answer on day 5 move the deadline by exactly the paused working time', async () => {
    await serverAt(DAY_1);
    const { id, email, password, reference } = await filedAndAccepted('legal_opinion');
    await clearMailTo(email);

    // Day 2: the handler reads the deadline, then asks.
    await serverAt(DAY_2);
    const handler = await loggedIn('handler1@acme.sa');
    const before = (await detail(handler, id)).clock;
    // Accepted Sunday 10:00 with 10 working days (the legal_opinion policy): Sunday 22 November.
    expect(before).toMatchObject({ kind: 'sla', pause: null, status: 'on_track' });
    expect(before.deadlineAt).toBe('2026-11-22T07:00:00.000Z');

    const asked = await post(handler, id, 'question', 'Which entity signed the policy?');
    expect(asked.status).toBe(201);
    const questionId: string = asked.json().id;
    const paused = (await detail(handler, id)).clock;
    expect(paused).toMatchObject({
      deadlineAt: null,
      pause: { kind: 'requester', since: '2026-11-09T07:00:00.000Z', nextHearingDate: null },
    });

    // The question_asked email: the reference and the event, a link, nothing about the work.
    await sendEmails(DAY_2);
    const asks = (await mailTo(email)).filter((m) => m.subject.includes('has a question'));
    expect(asks).toHaveLength(1);
    expect(asks[0]?.subject).toBe(`Legal has a question on request ${reference} - Watheeq`);
    expect(asks[0]?.text.replaceAll('\r\n', '\n').trimEnd()).toBe(
      `Legal asked a question on your request ${reference}. Answer it here:\n${localEnv.APP_BASE_URL}/requests/${id}`,
    );
    expect(asks[0]?.text).not.toContain('Which entity');

    // Day 5: the requester sees the question, answers, and the clock runs again.
    await serverAt(DAY_5);
    const requester = await loggedIn(email, password);
    const theirs = await detail(requester, id);
    expect(theirs.clock).toBeNull();
    expect(theirs.openQuestion).toMatchObject({ messageId: questionId });
    const answered = await post(requester, id, 'answer', 'Acme Holding signed it.', questionId);
    expect(answered.status).toBe(201);
    expect((await detail(requester, id)).openQuestion).toBeNull();

    const after = (await detail(await loggedIn('handler1@acme.sa'), id)).clock;
    expect(after.pause).toBeNull();
    // Paused from Monday 10:00 to Thursday 10:00 is three working days, so Sunday 22 November 10:00 becomes
    // Wednesday 25 November 10:00.
    expect(after.deadlineAt).toBe('2026-11-25T07:00:00.000Z');
    const paused_minutes = workingMinutes(paused.pause.since, new Date(DAY_5).toISOString());
    expect(paused_minutes).toBe(1620);
    expect(workingMinutes(before.deadlineAt, after.deadlineAt)).toBe(paused_minutes);
  }, 60_000);

  it('court_wait is offered on a litigation_case and not on a legal_opinion, and a court wait and resume move the deadline by the waited working time', async () => {
    await serverAt(DAY_1);
    const litigation = await filedAndAccepted('litigation_case');
    const opinion = await filedAndAccepted('legal_opinion');

    await serverAt(DAY_2);
    const handler = await loggedIn('handler1@acme.sa');
    const litigationView = await detail(handler, litigation.id);
    expect(litigationView.allowedActions).toContain('court_wait');
    expect(litigationView.allowedActions).not.toContain('court_resume');
    const opinionView = await detail(handler, opinion.id);
    expect(opinionView.allowedActions).not.toContain('court_wait');
    expect(opinionView.allowedActions).not.toContain('court_resume');

    // The refusal behind the missing action: the clock of a legal_opinion keeps running.
    const refused = await handler.call(
      'startCourtWait',
      `/requests/${opinion.id}/court-wait`,
      handler.json('POST', { nextHearingDate: '2026-12-14' }),
    );
    expect(refused.status).toBe(409);
    expect(refused.json().code).toBe('invalid_transition');
    expect((await detail(handler, opinion.id)).clock.pause).toBeNull();

    // Day 2: the handler waits on the court, with a hearing on 14 December.
    const before = litigationView.clock;
    const started = await handler.call(
      'startCourtWait',
      `/requests/${litigation.id}/court-wait`,
      handler.json('POST', { nextHearingDate: '2026-12-14' }),
    );
    expect(started.status).toBe(200);
    expect(started.json().clock).toMatchObject({
      deadlineAt: null,
      pause: { kind: 'court', since: '2026-11-09T07:00:00.000Z', nextHearingDate: '2026-12-14' },
    });
    expect(started.json().allowedActions).toEqual(
      expect.arrayContaining(['court_wait', 'court_resume']),
    );

    // Day 5: the court moves the hearing; the pause and its start stay, the date changes.
    await serverAt(DAY_5);
    const sameHandler = await loggedIn('handler1@acme.sa');
    const moved = await sameHandler.call(
      'startCourtWait',
      `/requests/${litigation.id}/court-wait`,
      sameHandler.json('POST', { nextHearingDate: '2026-12-21' }),
    );
    expect(moved.status).toBe(200);
    expect(moved.json().clock).toMatchObject({
      deadlineAt: null,
      pause: { kind: 'court', since: '2026-11-09T07:00:00.000Z', nextHearingDate: '2026-12-21' },
    });
    const events = (
      await sameHandler.call('getRequestHistory', `/requests/${litigation.id}/history`)
    ).json().items;
    const actions = events.map((e: { action: string }) => e.action);
    expect(actions.filter((a: string) => a === 'request.court_wait_started')).toHaveLength(1);
    expect(actions.filter((a: string) => a === 'request.court_wait_updated')).toHaveLength(1);

    // Resume on day 5: the clock runs again, later by the three working days waited.
    const resumed = await sameHandler.call(
      'endCourtWait',
      `/requests/${litigation.id}/court-resume`,
      { method: 'POST' },
    );
    expect(resumed.status).toBe(200);
    const after = resumed.json().clock;
    expect(after.pause).toBeNull();
    expect(after.deadlineAt).not.toBeNull();
    expect(workingMinutes(before.deadlineAt, after.deadlineAt)).toBe(
      workingMinutes(new Date(DAY_2).toISOString(), new Date(DAY_5).toISOString()),
    );
    expect(resumed.json().allowedActions).toContain('court_wait');
    expect(resumed.json().allowedActions).not.toContain('court_resume');
  }, 60_000);

  it('pausing without a question is impossible: the contract has no other pause, and the requester can neither pause nor resume', async () => {
    // The only operations that pause or resume are the two court ones; a requester pause comes
    // only from a question posted with postMessage.
    const contract = loadContract();
    const pausing = contract.operationIds.filter((id) => {
      const { path } = contract.operation(id);
      return /pause|resume|hold|suspend|wait/i.test(path);
    });
    expect(pausing.sort()).toEqual(['endCourtWait', 'startCourtWait']);

    await serverAt(DAY_1);
    const filed = await filedAndAccepted('legal_opinion');
    await serverAt(DAY_2);
    const requester = await loggedIn(filed.email, filed.password);
    const handler = await loggedIn('handler1@acme.sa');
    const running = (await detail(handler, filed.id)).clock;
    expect(running.pause).toBeNull();

    // The requester cannot ask, wait on a court, or resume.
    expect((await post(requester, filed.id, 'question', 'Are you there?')).status).toBe(403);
    const waited = await requester.call(
      'startCourtWait',
      `/requests/${filed.id}/court-wait`,
      requester.json('POST', { nextHearingDate: '2026-12-14' }),
    );
    // The request is a legal_opinion, so a court wait is impossible whoever asks: 409 comes first.
    expect(waited.status).toBe(409);
    expect(waited.json().code).toBe('invalid_transition');
    const resumedByRequester = await requester.call(
      'endCourtWait',
      `/requests/${filed.id}/court-resume`,
      { method: 'POST' },
    );
    // An open request, so the state is fine; the policy refuses before the pause is looked at.
    expect(resumedByRequester.status).toBe(403);
    expect(resumedByRequester.json().code).toBe('forbidden');

    // A thread message from the requester does not pause a running clock.
    expect((await post(requester, filed.id, 'thread', 'Any news?')).status).toBe(201);
    expect((await detail(handler, filed.id)).clock).toEqual(running);

    // With a question open, a thread message does not resume it, and the handler cannot resume it.
    const asked = await post(handler, filed.id, 'question', 'Which entity signed the policy?');
    const questionId: string = asked.json().id;
    const paused = (await detail(handler, filed.id)).clock;
    expect(paused.pause).toMatchObject({ kind: 'requester' });

    await serverAt(DAY_5);
    const lateRequester = await loggedIn(filed.email, filed.password);
    const lateHandler = await loggedIn('handler1@acme.sa');
    expect((await post(lateRequester, filed.id, 'thread', 'I am looking into it.')).status).toBe(
      201,
    );
    expect((await detail(lateHandler, filed.id)).clock).toEqual(paused);
    expect((await detail(lateRequester, filed.id)).openQuestion).toMatchObject({
      messageId: questionId,
    });
    const handlerResume = await lateHandler.call(
      'endCourtWait',
      `/requests/${filed.id}/court-resume`,
      { method: 'POST' },
    );
    expect(handlerResume.status).toBe(409);
    expect((await detail(lateHandler, filed.id)).clock).toEqual(paused);

    // Only the answer resumes it.
    const answered = await post(lateRequester, filed.id, 'answer', 'Acme Holding.', questionId);
    expect(answered.status).toBe(201);
    expect((await detail(lateHandler, filed.id)).clock.pause).toBeNull();
  }, 60_000);

  it('NOT_BUILT holds no phase 4 operation', () => {
    for (const operation of ['postMessage', 'listMessages', 'startCourtWait', 'endCourtWait']) {
      expect(loadContract().operationIds).toContain(operation);
      expect(NOT_BUILT.has(operation), operation).toBe(false);
    }
  });
});
