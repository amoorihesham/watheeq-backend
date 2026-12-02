import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
import { useTestDeps } from '../support/deps.ts';
import { clearMailTo, mailTo } from '../support/mailpit.ts';
import { NOT_BUILT } from '../support/operations.ts';

/**
 * The phase 5 exit demos (phase-5.md T12), against a seeded server with the clock pinned
 * (`test/support/demo-server.ts`). Everyone acts over HTTP after logging in; only the email send is
 * driven from here, by running the sweep's pass once with the same pinned clock.
 * A mailbox is shared, so every email is read by this test's own recipient address.
 */
const PINNED = '2026-11-08T10:00:00+03:00'; // Sunday, 10:00 Riyadh
const t = useTestDeps();
let server: DemoServer;

beforeAll(async () => {
  server = await startDemoServer(t.url, PINNED, { sweep: false });
}, 30_000);

afterAll(() => server?.stop());

type Person = ReturnType<typeof browserOn>;

/** Runs the sweep's pass once; the demo server has no sweep of its own, so the lock is free. */
async function sendEmails() {
  const sweep = createSweep(
    { ...t.deps, now: fixedNow(new Date(PINNED)) },
    { log: { info: () => {}, warn: () => {}, error: () => {} } },
  );
  if (!(await sweep.tick()).ran) throw new Error('The sweep lock was taken');
}

async function loggedIn(email: string, password = DEMO_PASSWORD) {
  const person = browserOn(server.base);
  const res = await person.call('login', '/auth/login', person.json('POST', { email, password }));
  expect(res.status).toBe(200);
  return person;
}

const newAddress = () => `person-${randomUUID()}@acme.sa`;

async function userId(gc: Person, email: string): Promise<string> {
  const picker = await gc.call('listUsers', '/users?assignable=true');
  const found = picker.json().items.find((u: { email: string }) => u.email === email);
  return found.id;
}

async function upload(person: Person): Promise<string> {
  const form = new FormData();
  const pdf = new Blob([`%PDF-1.7\n${'Contract text '.repeat(100)}\n%%EOF\n`], {
    type: 'application/pdf',
  });
  form.append('file', pdf, 'Supply contract.pdf');
  const res = await person.call('uploadAttachment', '/attachments', { method: 'POST', body: form });
  expect(res.status).toBe(201);
  return res.json().id;
}

type Logging = {
  serviceType: string;
  email: string;
  channel?: string;
  attachmentIds?: string[];
  acceptNow?: { handlerId: string } | null;
};

function log(person: Person, input: Logging) {
  return person.call(
    'createRequest',
    '/requests',
    person.json('POST', {
      serviceType: input.serviceType,
      priority: 'normal',
      urgentReason: null,
      subject: `Demo ${input.serviceType}`,
      description: 'Created by the phase 5 demo.',
      attachmentIds: input.attachmentIds ?? [],
      onBehalfOf: { email: input.email, name: 'Omar Haddad', channel: input.channel ?? 'call' },
      acceptNow: input.acceptNow ?? null,
    }),
  );
}

const read = (person: Person, id: string, suffix = '') =>
  person.call(
    suffix === '/messages'
      ? 'listMessages'
      : suffix === '/history'
        ? 'getRequestHistory'
        : 'getRequest',
    `/requests/${id}${suffix}`,
  );

const QUEUES = [
  'triage',
  'open',
  'at_risk',
  'overdue',
  'paused_requester',
  'paused_court',
  'assigned_to_me',
  'closed',
  'rejected',
];

/** True when the request appears in any list the person may open. */
async function inAnyList(person: Person, id: string): Promise<boolean> {
  for (const queue of QUEUES) {
    const res = await person.call('listRequests', `/requests?queue=${queue}`);
    expect(res.status, queue).toBe(200);
    if (res.json().items.some((i: { id: string }) => i.id === id)) return true;
  }
  return false;
}

/**
 * The newest email to `address` whose text holds `part`, read from Mailpit after the sweep sent
 * it. The result order is Mailpit's, so the newest is picked by `Created`: when two loggings
 * replace an invite, only the newest link is live.
 */
async function mailWith(address: string, part: string) {
  const mail = (await mailTo(address))
    .filter((m) => m.text.includes(part))
    .sort((a, b) => b.created.localeCompare(a.created))[0];
  if (!mail) throw new Error(`No email to ${address} with ${part}`);
  return mail;
}

const tokenIn = (text: string) =>
  new URL(text.match(/https?:\/\/\S+/)?.[0] ?? '').searchParams.get('token');

describe('phase 5 exit demos, against a running server with the clock pinned', {
  timeout: DEMO_TEST_TIMEOUT,
}, () => {
  it('a handler looks up a new address, logs a contract_review on whatsapp, and the person accepts the invite from the request_logged email and finds it in their list', async () => {
    const handler = await loggedIn('handler1@acme.sa');
    const email = newAddress();
    await clearMailTo(email);

    const lookup = await handler.call(
      'lookupRequester',
      `/requesters/lookup?email=${encodeURIComponent(email)}`,
    );
    expect(lookup.status).toBe(200);
    expect(lookup.json()).toEqual({ account: null, canBeLogged: true });

    const logged = await log(handler, {
      serviceType: 'contract_review',
      email,
      channel: 'whatsapp',
      attachmentIds: [await upload(handler)],
    });
    expect(logged.status).toBe(201);
    const { id, reference } = logged.json();

    // FR-R10: the handler who logged it does not see it unless assigned.
    expect((await read(handler, id)).status).toBe(404);

    await sendEmails();
    const mail = await mailWith(email, '/accept-invite?token=');
    // A prepared account has not chosen a language yet, so it gets the column default, Arabic.
    expect(mail.subject).toBe(`سُجّل الطلب ${reference} نيابةً عنك - وثيق`);

    const person = browserOn(server.base);
    const password = 'correct-horse-battery';
    const accepted = await person.call(
      'acceptInvite',
      '/auth/accept-invite',
      person.json('POST', {
        token: tokenIn(mail.text),
        name: 'Omar Haddad',
        password,
        locale: 'en',
      }),
    );
    expect(accepted.status).toBe(204);

    const requester = await loggedIn(email, password);
    const mine = await requester.call('listRequests', '/requests?queue=mine');
    expect(mine.status).toBe(200);
    expect(mine.json().items).toEqual([expect.objectContaining({ id, reference })]);
    const detail = await read(requester, id);
    expect(detail.status).toBe(200);
    expect(detail.json().serviceType).toBe('contract_review');
  });

  it('the GC logs an investigation: an unassigned handler gets 404 on it and sees it in no list; reassigning moves access at once and leaves the deadline alone', async () => {
    const gc = await loggedIn('gc@acme.sa');
    const one = await loggedIn('handler1@acme.sa');
    const two = await loggedIn('handler2@acme.sa');
    const handlerOne = await userId(gc, 'handler1@acme.sa');
    const handlerTwo = await userId(gc, 'handler2@acme.sa');

    const unreadBefore = (await two.call('listNotifications', '/notifications')).json().unreadCount;

    const logged = await log(gc, {
      serviceType: 'investigation',
      email: newAddress(),
      acceptNow: { handlerId: handlerOne },
    });
    expect(logged.status).toBe(201);
    const { id } = logged.json();

    // The handler who is not assigned: 404 on the request, its messages, and its history, and in no list.
    for (const suffix of ['', '/messages', '/history']) {
      expect((await read(two, id, suffix)).status, `handler 2 ${suffix}`).toBe(404);
    }
    expect(await inAnyList(two, id)).toBe(false);
    const plain = await two.call('listRequests', '/requests');
    expect(plain.status).toBe(200);
    expect(plain.json().items.some((i: { id: string }) => i.id === id)).toBe(false);
    const alerts = (await two.call('listNotifications', '/notifications')).json();
    expect(alerts.items.some((n: { requestId: string }) => n.requestId === id)).toBe(false);
    expect(alerts.unreadCount).toBe(unreadBefore);
    expect((await read(one, id)).status).toBe(200);
    expect(await inAnyList(one, id)).toBe(true);

    // Reassignment: the deadline is read by the GC before and after.
    const before = (await read(gc, id)).json().clock;
    expect(before).toMatchObject({ kind: 'sla', pause: null });
    const moved = await gc.call(
      'reassignRequest',
      `/requests/${id}/reassign`,
      gc.json('POST', { handlerId: handlerTwo }),
    );
    expect(moved.status).toBe(200);

    for (const suffix of ['', '/messages', '/history']) {
      expect((await read(one, id, suffix)).status, `old handler ${suffix}`).toBe(404);
      expect((await read(two, id, suffix)).status, `new handler ${suffix}`).toBe(200);
    }
    expect(await inAnyList(one, id)).toBe(false);
    const after = (await read(gc, id)).json().clock;
    expect(after.deadlineAt.slice(0, 16)).toBe(before.deadlineAt.slice(0, 16));
    expect(after).toEqual(before);
  });

  it('reassigning a paused request and one in Approval leaves its deadline as it was', async () => {
    const gc = await loggedIn('gc@acme.sa');
    const one = await loggedIn('handler1@acme.sa');
    const handlerOne = await userId(gc, 'handler1@acme.sa');
    const handlerTwo = await userId(gc, 'handler2@acme.sa');

    async function accepted() {
      const res = await log(gc, {
        serviceType: 'legal_opinion',
        email: newAddress(),
        acceptNow: { handlerId: handlerOne },
      });
      expect(res.status).toBe(201);
      return res.json().id as string;
    }
    async function reassign(id: string) {
      const res = await gc.call(
        'reassignRequest',
        `/requests/${id}/reassign`,
        gc.json('POST', { handlerId: handlerTwo }),
      );
      expect(res.status).toBe(200);
      expect((await read(one, id)).status).toBe(404);
    }

    // Paused: the handler asks the requester a question, so the deadline is null until the answer.
    const paused = await accepted();
    const asked = await one.call(
      'postMessage',
      `/requests/${paused}/messages`,
      one.json('POST', {
        kind: 'question',
        body: 'Which entity signed?',
        attachmentIds: [],
        answersMessageId: null,
      }),
    );
    expect(asked.status).toBe(201);
    const pausedBefore = (await read(gc, paused)).json().clock;
    expect(pausedBefore).toMatchObject({ deadlineAt: null, pause: { kind: 'requester' } });
    await reassign(paused);
    expect((await read(gc, paused)).json().clock).toEqual(pausedBefore);

    // In Approval: the handler walks the stages, then the GC moves it.
    const inApproval = await accepted();
    for (const toStageKey of ['research', 'drafting', 'approval']) {
      const step = await one.call(
        'moveRequestStage',
        `/requests/${inApproval}/move`,
        one.json('POST', { toStageKey }),
      );
      expect(step.status, toStageKey).toBe(200);
    }
    const approvalBefore = (await read(gc, inApproval)).json();
    expect(approvalBefore.stageKey).toBe('approval');
    await reassign(inApproval);
    const approvalAfter = (await read(gc, inApproval)).json();
    expect(approvalAfter.stageKey).toBe('approval');
    expect(approvalAfter.clock.deadlineAt).toBe(approvalBefore.clock.deadlineAt);
  });

  it('a handler logging an investigation, or setting acceptNow, is 403 and creates nothing', async () => {
    const gc = await loggedIn('gc@acme.sa');
    const handler = await loggedIn('handler1@acme.sa');
    const handlerTwo = await userId(gc, 'handler2@acme.sa');

    const email = newAddress();
    const investigation = await log(handler, { serviceType: 'investigation', email });
    expect(investigation.status).toBe(403);
    expect(investigation.json().code).toBe('forbidden');

    const acceptNow = await log(handler, {
      serviceType: 'legal_opinion',
      email: newAddress(),
      acceptNow: { handlerId: handlerTwo },
    });
    expect(acceptNow.status).toBe(403);
    expect(acceptNow.json().code).toBe('forbidden');

    // The refused address is still new: nothing was prepared for it.
    const lookup = await handler.call(
      'lookupRequester',
      `/requesters/lookup?email=${encodeURIComponent(email)}`,
    );
    expect(lookup.json()).toEqual({ account: null, canBeLogged: true });
  });

  it('a sign-up on a prepared address completes that account, and after verifying the logged requests are in the list', async () => {
    const handler = await loggedIn('handler1@acme.sa');
    const email = newAddress();
    await clearMailTo(email);

    const first = await log(handler, { serviceType: 'legal_opinion', email });
    const second = await log(handler, { serviceType: 'draft_contract', email });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    await sendEmails();
    const liveInvite = tokenIn((await mailWith(email, '/accept-invite?token=')).text);

    // The person never opens the invite and signs up instead.
    const person = browserOn(server.base);
    const password = 'correct-horse-battery';
    const signup = await person.call(
      'signup',
      '/auth/signup',
      person.json('POST', { email, name: 'Omar Haddad', locale: 'en' }),
    );
    expect(signup.status).toBe(202);
    await sendEmails();
    const verify = await mailWith(email, '/verify-email');
    const verified = await person.call(
      'verifyEmail',
      '/auth/verify-email',
      person.json('POST', { token: tokenIn(verify.text), password }),
    );
    expect(verified.status).toBe(204);

    // Exactly one path completes the account: the invite link is dead now.
    const stale = await person.call(
      'acceptInvite',
      '/auth/accept-invite',
      person.json('POST', { token: liveInvite, name: 'Omar Haddad', password, locale: 'en' }),
    );
    expect(stale.status).toBe(400);
    expect(stale.json().code).toBe('token_invalid');

    const requester = await loggedIn(email, password);
    const mine = await requester.call('listRequests', '/requests?queue=mine');
    expect(mine.status).toBe(200);
    expect(
      mine
        .json()
        .items.map((i: { id: string }) => i.id)
        .sort(),
    ).toEqual([first.json().id, second.json().id].sort());
  });

  it('NOT_BUILT holds no phase 5 operation', () => {
    for (const operation of [
      'lookupRequester',
      'acceptInvite',
      'reassignRequest',
      'createRequest',
    ]) {
      expect(loadContract().operationIds).toContain(operation);
      expect(NOT_BUILT.has(operation), operation).toBe(false);
    }
  });
});
