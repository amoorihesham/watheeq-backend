import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSweep } from '../../src/sweep/sweep.ts';
import {
  browser as browserOn,
  DEMO_TEST_TIMEOUT,
  type DemoServer,
  startDemoServer,
} from '../support/demo-server.ts';
import { DEMO_INSTANT, localEnv, useTestDeps } from '../support/deps.ts';
import { clearMailTo, mailTo } from '../support/mailpit.ts';
import { makeTenantWithoutSection, TEST_PASSWORD } from '../support/tenant.ts';

/**
 * The phase 3 exit demos (phase-3.md), against a server holding Acme as phase 3 had it (five
 * people, no section: the FR-1.8 check) with the clock pinned (`test/support/demo-server.ts`). Everyone acts over HTTP after logging in; only the email send
 * is driven from here, as in phase 2, by running the sweep's pass once.
 */
const PINNED = '2026-11-08T10:00:00+03:00'; // Sunday, 10:00 Riyadh
const t = useTestDeps();
let server: DemoServer;

beforeAll(async () => {
  // FR-1.8: Acme as it was before phase 8, with no section, so every step below is the phase 3
  // behavior of a tenant without sections. The same five people at the same addresses.
  await makeTenantWithoutSection(t.deps, { name: 'Acme', domain: 'acme.sa' });
  server = await startDemoServer(t.url, PINNED, { seed: false });
}, 30_000);

afterAll(() => server?.stop());

type Person = ReturnType<typeof browserOn>;
const browser = () => browserOn(server.base);
const sendEmails = () =>
  createSweep(t.deps, { log: { info: () => {}, warn: () => {}, error: () => {} } }).tick();

async function loggedIn(email: string, password = TEST_PASSWORD) {
  const person = browser();
  const res = await person.call('login', '/auth/login', person.json('POST', { email, password }));
  expect(res.status).toBe(200);
  return person;
}

/** A new requester on acme.sa who signed up and verified through the emailed link, then logged in. */
async function newRequester() {
  const person = browser();
  const email = `requester-${randomUUID()}@acme.sa`;
  const password = 'correct-horse-battery';
  await clearMailTo(email);
  await person.call(
    'signup',
    '/auth/signup',
    person.json('POST', { email, name: 'Sara Al-Qahtani', locale: 'en' }),
  );
  await sendEmails();
  const [verify] = await mailTo(email);
  const link = new URL(verify?.text.match(/https?:\/\/\S+/)?.[0] ?? '');
  await person.call(
    'verifyEmail',
    '/auth/verify-email',
    person.json('POST', { token: link.searchParams.get('token'), password }),
  );
  await person.call('login', '/auth/login', person.json('POST', { email, password }));
  return { person, email };
}

/** The requester files a request of `serviceType`; the GC accepts it for handler1. Returns its ID. */
async function filedAndAccepted(
  requester: Person,
  gc: Person,
  serviceType: string,
  withFile = false,
) {
  // A contract_review needs the contract to review, so it is filed with a PDF.
  const attachmentIds: string[] = [];
  if (withFile) {
    const form = new FormData();
    form.append(
      'file',
      new Blob([`%PDF-1.7\n${'Contract text '.repeat(200)}\n%%EOF\n`], { type: 'application/pdf' }),
      'Contract.pdf',
    );
    const upload = await requester.call('uploadAttachment', '/attachments', {
      method: 'POST',
      body: form,
    });
    attachmentIds.push(upload.json().id);
  }
  const submitted = await requester.call(
    'createRequest',
    '/requests',
    requester.json('POST', {
      serviceType,
      priority: 'normal',
      urgentReason: null,
      subject: `Demo ${serviceType}`,
      description: 'Created by the phase 3 demo.',
      attachmentIds,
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
  expect(accepted.json()).toMatchObject({ state: 'open', stageKey: 'assigned' });
  return id;
}

const move = (person: Person, id: string, toStageKey: string) =>
  person.call('moveRequestStage', `/requests/${id}/move`, person.json('POST', { toStageKey }));

const CLOSED = { state: 'closed', stageKey: 'closed', clock: null };

describe('phase 3 exit demos, against a running server with the clock pinned', {
  timeout: DEMO_TEST_TIMEOUT,
}, () => {
  it('pins the server clock to Sunday 2026-11-08 10:00 Riyadh', () => {
    expect(new Date(PINNED)).toEqual(DEMO_INSTANT);
    expect(server.log()).toContain('clock pinned by WATHEEQ_NOW');
  });

  it('a litigation_case goes from Assigned to Closed, skipping the optional Appeal, and the requester is emailed only the reference and a link', async () => {
    const { person: requester, email } = await newRequester();
    const gc = await loggedIn('gc@acme.sa');
    const handler = await loggedIn('handler1@acme.sa');
    const id = await filedAndAccepted(requester, gc, 'litigation_case');

    for (const stage of ['case_preparation', 'filed', 'hearings', 'judgment', 'enforcement']) {
      const moved = await move(handler, id, stage);
      expect(moved.status).toBe(200);
      expect(moved.json()).toMatchObject({ state: 'open', stageKey: stage });
    }

    // Litigation has no Approval stage (Q1): the handler closes it as completed from Enforcement.
    const closed = await handler.call(
      'closeRequest',
      `/requests/${id}/close`,
      handler.json('POST', { outcome: 'completed' }),
    );
    expect(closed.status).toBe(200);
    expect(closed.json()).toMatchObject({
      ...CLOSED,
      outcome: 'completed',
      closedAt: DEMO_INSTANT.toISOString(),
    });
    const reference: string = closed.json().reference;

    // Appeal was skipped in the record: Judgment went straight to Enforcement.
    const history = await handler.call('getRequestHistory', `/requests/${id}/history`);
    const moves = history
      .json()
      .items.filter((e: { action: string }) => e.action === 'request.moved')
      .map((e: { data: { fromStageKey: string; toStageKey: string } }) => e.data);
    expect(moves).toContainEqual({ fromStageKey: 'judgment', toStageKey: 'enforcement' });
    expect(moves.map((m: { toStageKey: string }) => m.toStageKey)).not.toContain('appeal');

    await sendEmails();
    const closedMails = (await mailTo(email)).filter((m) => m.subject.includes('was closed'));
    expect(closedMails).toHaveLength(1);
    const [mail] = closedMails;
    // NFR-2: the reference and the event, a link to the request, and nothing about the work.
    expect(mail?.subject).toBe(`Request ${reference} was closed - Watheeq`);
    expect(mail?.text.replaceAll('\r\n', '\n').trimEnd()).toBe(
      `Your request ${reference} was closed. See it here:\n${localEnv.APP_BASE_URL}/requests/${id}`,
    );
    expect(mail?.text).not.toContain('Demo litigation_case');
    expect(mail?.text).not.toContain('completed');
  });

  it('a contract_review sent back from Approval returns to Negotiation with the reason as an internal note only legal sees, then the GC approves it on the second pass', async () => {
    const { person: requester } = await newRequester();
    const gc = await loggedIn('gc@acme.sa');
    const handler = await loggedIn('handler1@acme.sa');
    const id = await filedAndAccepted(requester, gc, 'contract_review', true);
    const reason = 'The liability clause still needs a cap.';

    for (const stage of ['in_review', 'negotiation', 'approval']) {
      expect((await move(handler, id, stage)).status).toBe(200);
    }

    const sentBack = await gc.call(
      'sendBackRequest',
      `/requests/${id}/send-back`,
      gc.json('POST', { reason }),
    );
    expect(sentBack.status).toBe(200);
    expect(sentBack.json()).toMatchObject({ state: 'open', stageKey: 'negotiation' });

    // The handler reads the reason as an internal note carrying the two stages.
    const notes = await handler.call('listMessages', `/requests/${id}/messages`);
    expect(notes.json().items).toEqual([
      expect.objectContaining({
        kind: 'internal_note',
        body: reason,
        author: expect.objectContaining({ name: 'Acme GC' }),
        sendBack: { fromStageKey: 'approval', toStageKey: 'negotiation' },
      }),
    ]);
    const alerts = await handler.call('listNotifications', '/notifications');
    const sentBackAlerts = alerts
      .json()
      .items.filter(
        (n: { kind: string; requestId: string }) =>
          n.kind === 'request_sent_back' && n.requestId === id,
      );
    expect(sentBackAlerts).toHaveLength(1);
    expect(sentBackAlerts[0]).toMatchObject({ requestId: id, readAt: null });

    // The requester sees none of it: no note, no reason anywhere, and no history.
    const theirs = await requester.call('listMessages', `/requests/${id}/messages`);
    expect(theirs.json().items).toEqual([]);
    const theirView = await requester.call('getRequest', `/requests/${id}`);
    expect(JSON.stringify(theirView.json())).not.toContain(reason);
    expect(theirView.json()).toMatchObject({ state: 'open', stageKey: 'negotiation' });
    const theirHistory = await requester.call('getRequestHistory', `/requests/${id}/history`);
    expect(theirHistory.status).toBe(403);

    // Second pass: the handler moves it back to Approval, and the GC approves.
    expect((await move(handler, id, 'approval')).status).toBe(200);
    const approved = await gc.call('approveRequest', `/requests/${id}/approve`, { method: 'POST' });
    expect(approved.status).toBe(200);
    expect(approved.json()).toMatchObject({ ...CLOSED, outcome: 'completed' });

    const history = await handler.call('getRequestHistory', `/requests/${id}/history`);
    expect(history.status).toBe(200);
    const events = history.json().items;
    const key = (e: { action: string; data: { toStageKey?: string } }) =>
      e.action === 'request.moved' ? `request.moved:${e.data.toStageKey}` : e.action;
    expect(events.map(key)).toEqual([
      'request.submitted',
      'request.accepted',
      'request.moved:in_review',
      'request.moved:negotiation',
      'request.moved:approval',
      'request.sent_back',
      'request.moved:approval',
      'request.approved',
    ]);
    const actorOf = (action: string) =>
      events.find((e: { action: string }) => e.action === action).actor.name;
    expect(actorOf('request.sent_back')).toBe('Acme GC');
    expect(actorOf('request.approved')).toBe('Acme GC');
    expect(actorOf('request.accepted')).toBe('Acme GC');
    expect(events.find((e: { action: string }) => e.action === 'request.approved').data).toEqual({
      selfApproval: false,
    });
  });

  it('the requester withdraws an accepted draft_contract, both sides see it closed, and no email goes out', async () => {
    const { person: requester, email } = await newRequester();
    const gc = await loggedIn('gc@acme.sa');
    const handler = await loggedIn('handler1@acme.sa');
    const id = await filedAndAccepted(requester, gc, 'draft_contract');

    const withdrawn = await requester.call('withdrawRequest', `/requests/${id}/withdraw`, {
      method: 'POST',
    });
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.json()).toMatchObject({ ...CLOSED, outcome: 'withdrawn' });

    const handlerView = await handler.call('getRequest', `/requests/${id}`);
    expect(handlerView.json()).toMatchObject({ ...CLOSED, outcome: 'withdrawn' });

    // The acceptance email is sent; nothing about the withdraw follows it.
    await sendEmails();
    const subjects = (await mailTo(email)).map((m) => m.subject);
    expect(subjects.filter((s) => s.includes('was closed'))).toEqual([]);
    expect(
      subjects.filter((s) => !s.includes('was accepted') && !s.toLowerCase().includes('verify')),
    ).toEqual([]);
  });
});
