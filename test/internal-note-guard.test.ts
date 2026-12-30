import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { insertAttachment } from '../src/attachments/queries.ts';
import { assertMatchesContract } from './support/contract-response.ts';
import { useTestDeps } from './support/deps.ts';
import { builtOperations } from './support/operations.ts';
import { addRequester, addUser, makeTenant, TEST_PASSWORD } from './support/tenant.ts';

const t = useTestDeps();
let app: ReturnType<typeof buildApp>;
let tenant: Awaited<ReturnType<typeof makeTenant>>;

/** Each person's request headers: the login session cookie plus the origin the API requires. */
type Agent = { id: string; email: string; headers: Record<string, string> };
type Case = { requestId: string; noteId: string; noteBody: string; noteFileId: string };

// Arrange.
let handler: Agent; // accepted both requests and wrote both notes; the positive control
let plainRequester: Agent; // request.submit only
let lawyerRequester: Agent; // a handler: holds request.work, and submitted their own request
let plain: Case; // the plain requester's request, thread message, and internal note
let lawyer: Case; // the lawyer's own request, thread message, and internal note
const threadMessageIds: Record<string, string> = {}; // by label
const everyCase: Case[] = []; // every case built, so the outbox check knows all the secrets

/** A send-back's note: the request, the note's ID, and the reason text the GC wrote. */
type SentBack = { requestId: string; noteId: string; reason: string };
let sentBack: SentBack; // the plain requester's draft_contract, sent back by the GC to Requester review
let approved: SentBack & { reply: string }; // another one, sent back, then returned to Approval and approved

/** Every outbox row of the test tenant, oldest first; nothing else shares its tenant. */
function outboxRows() {
  return t.deps.db
    .selectFrom('outbox_emails')
    .selectAll()
    .where('tenant_id', '=', tenant.tenantId)
    .orderBy('created_at')
    .orderBy('id')
    .execute();
}

async function agentOf(user: { id: string; email: string }): Promise<Agent> {
  const origin = t.deps.config.APP_BASE_URL;
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email: user.email, password: TEST_PASSWORD },
    headers: { origin },
  });
  const session = login.cookies[0];
  return { ...user, headers: { origin, cookie: `${session?.name}=${session?.value}` } };
}

/** The requester submits, the GC gives it to `handler`, who posts one thread message and one note with a file. */
async function buildCase(
  requester: Agent,
  label: string,
  serviceType: 'legal_opinion' | 'litigation_case' = 'legal_opinion',
): Promise<Case> {
  const created = await app.inject({
    method: 'POST',
    url: '/api/requests',
    payload: {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: `Guard case ${label}`,
      description: 'A request that carries an internal note.',
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    },
    headers: requester.headers,
  });
  expect(created.statusCode, `create ${label}: ${created.body}`).toBe(201);
  const requestId = created.json().id as string;
  if (serviceType !== 'legal_opinion') {
    // Triage confirms the type, as it does for a requester who picked the wrong one.
    const edited = await app.inject({
      method: 'POST',
      url: `/api/requests/${requestId}/edit`,
      payload: {
        serviceType,
        priority: 'normal',
        urgentReason: null,
        subject: `Guard case ${label}`,
        description: 'A request that carries an internal note.',
      },
      headers: (await agentOf(tenant.gc)).headers,
    });
    expect(edited.statusCode, `edit ${label}: ${edited.body}`).toBe(200);
  }
  const accepted = await app.inject({
    method: 'POST',
    url: `/api/requests/${requestId}/accept`,
    payload: { handlerId: handler.id },
    headers: (await agentOf(tenant.gc)).headers,
  });
  expect(accepted.statusCode, `accept ${label}: ${accepted.body}`).toBe(200);

  const thread = await app.inject({
    method: 'POST',
    url: `/api/requests/${requestId}/messages`,
    payload: {
      kind: 'thread',
      body: `Thread reply ${label}`,
      attachmentIds: [],
      answersMessageId: null,
    },
    headers: handler.headers,
  });
  expect(thread.statusCode, `thread ${label}: ${thread.body}`).toBe(201);
  threadMessageIds[label] = thread.json().id as string;

  const file = await insertAttachment(t.deps.db, {
    tenantId: tenant.tenantId,
    uploadedBy: handler.id,
    filename: `secret-${label}.pdf`,
    contentType: 'application/pdf',
    sizeBytes: 1024,
    storageKey: randomUUID(),
    uploadedAt: t.deps.now(),
  });
  const noteBody = `INTERNAL-NOTE-${label}-${randomUUID()}`;
  const note = await app.inject({
    method: 'POST',
    url: `/api/requests/${requestId}/messages`,
    payload: {
      kind: 'internal_note',
      body: noteBody,
      attachmentIds: [file.id],
      answersMessageId: null,
    },
    headers: handler.headers,
  });
  expect(note.statusCode, `note ${label}: ${note.body}`).toBe(201);
  const noteId = note.json().id as string;
  // The file must really be on the note, or "the requester cannot reach it" proves nothing.
  const linked = await t.deps.db
    .selectFrom('attachments')
    .select(['request_id', 'message_id'])
    .where('id', '=', file.id)
    .executeTakeFirstOrThrow();
  expect(linked, `file of ${label} is linked to its note`).toEqual({
    request_id: requestId,
    message_id: noteId,
  });
  const built = { requestId, noteId, noteBody, noteFileId: file.id };
  everyCase.push(built);
  return built;
}

/**
 * The plain requester's draft_contract, accepted by `handler`, put in Approval, and sent back by
 * the GC. A draft_contract returns to Requester review, the stage that waits on the requester, so
 * it is the case where the requester would most expect to see the reason. The request reaches
 * Approval by a direct update: moving there is not what this guard tests.
 */
async function buildSentBack(requester: Agent): Promise<SentBack> {
  const created = await app.inject({
    method: 'POST',
    url: '/api/requests',
    payload: {
      serviceType: 'draft_contract',
      priority: 'normal',
      urgentReason: null,
      subject: 'Guard case sent back',
      description: 'A request that the GC sends back from Approval.',
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    },
    headers: requester.headers,
  });
  expect(created.statusCode, `create sent back: ${created.body}`).toBe(201);
  const requestId = created.json().id as string;
  const gc = await agentOf(tenant.gc);
  const accepted = await app.inject({
    method: 'POST',
    url: `/api/requests/${requestId}/accept`,
    payload: { handlerId: handler.id },
    headers: gc.headers,
  });
  expect(accepted.statusCode, `accept sent back: ${accepted.body}`).toBe(200);
  await t.deps.db
    .updateTable('requests')
    .set({ stage_key: 'approval' })
    .where('tenant_id', '=', tenant.tenantId)
    .where('id', '=', requestId)
    .execute();

  const reason = `SEND-BACK-REASON-${randomUUID()}`;
  const sent = await app.inject({
    method: 'POST',
    url: `/api/requests/${requestId}/send-back`,
    payload: { reason },
    headers: gc.headers,
  });
  expect(sent.statusCode, `send back: ${sent.body}`).toBe(200);
  // The send-back must really have happened, or "the requester cannot see it" proves nothing.
  const note = await t.deps.db
    .selectFrom('messages')
    .select(['id', 'body', 'send_back_to_stage_key'])
    .where('request_id', '=', requestId)
    .executeTakeFirstOrThrow();
  expect(note).toMatchObject({ body: reason, send_back_to_stage_key: 'requester_review' });
  return { requestId, noteId: note.id, reason };
}

/**
 * Takes a sent-back request the rest of the way: the handler moves it back to Approval and the GC
 * approves, which closes it and emails the requester. The outbox scan then has a mail that was
 * written after the note, so it cannot pass for having nothing to look at.
 */
async function approveAfterSendBack(sb: SentBack): Promise<SentBack & { reply: string }> {
  const gc = await agentOf(tenant.gc);
  const moved = await app.inject({
    method: 'POST',
    url: `/api/requests/${sb.requestId}/move`,
    payload: { toStageKey: 'approval' },
    headers: handler.headers,
  });
  expect(moved.statusCode, `move back to approval: ${moved.body}`).toBe(200);
  const reply = await app.inject({
    method: 'POST',
    url: `/api/requests/${sb.requestId}/approve`,
    headers: gc.headers,
  });
  expect(reply.statusCode, `approve: ${reply.body}`).toBe(200);
  const mail = await t.deps.db
    .selectFrom('outbox_emails')
    .select('id')
    .where('request_id', '=', sb.requestId)
    .where('template', '=', 'request_closed')
    .execute();
  expect(mail).toHaveLength(1);
  return { ...sb, reply: reply.body };
}

beforeAll(async () => {
  app = buildApp(t.deps);
  tenant = await makeTenant(t.deps, { domain: `note-guard-${randomUUID()}.sa` });
  handler = await agentOf(tenant.handlerOne);
  plainRequester = await agentOf(await addRequester(t.deps, tenant, 'Noura'));
  lawyerRequester = await agentOf(tenant.handlerTwo);
  plain = await buildCase(plainRequester, 'plain');
  lawyer = await buildCase(lawyerRequester, 'lawyer');
  sentBack = await buildSentBack(plainRequester);
  approved = await approveAfterSendBack(await buildSentBack(plainRequester));
});
afterAll(() => app.close());

/**
 * Fails if any secret appears anywhere in the text. The whole raw reply is searched, not chosen
 * fields, so a leak through a field nobody thought of (an error message, a new key) still fails.
 */
function expectNoTraceOf(text: string, secrets: string[]) {
  for (const secret of secrets) expect(text, `found ${secret}`).not.toContain(secret);
}

const secretsOf = (c: Case) => [c.noteId, c.noteBody, c.noteFileId];

/** The two requesters of the guard, resolved late because `beforeAll` builds them. */
function personOf(label: 'plain' | 'lawyer') {
  return label === 'plain'
    ? { agent: plainRequester, c: plain }
    : { agent: lawyerRequester, c: lawyer };
}

describe('internal note guard', () => {
  // The control. If the handler could not see the note, every "no trace" below would pass for the
  // wrong reason (nothing was ever there to leak). It runs on both requesters' requests.
  describe.each([
    ['plain requester', 'plain'],
    ['requester who is a lawyer', 'lawyer'],
  ] as const)(
    'positive control, on the request of the %s: the handler sees what the requester must not',
    (_name, label) => {
      it('lists the internal note with its body and its file', async () => {
        const { c } = personOf(label);
        const res = await app.inject({
          method: 'GET',
          url: `/api/requests/${c.requestId}/messages`,
          headers: handler.headers,
        });
        assertMatchesContract('listMessages', res);
        expect(res.statusCode).toBe(200);
        expect(res.body).toContain(c.noteId);
        expect(res.body).toContain(c.noteBody);
        expect(res.body).toContain(c.noteFileId);
      });

      it("gets a download link for the note's file", async () => {
        const { c } = personOf(label);
        const res = await app.inject({
          method: 'GET',
          url: `/api/attachments/${c.noteFileId}/download-link`,
          headers: handler.headers,
        });
        assertMatchesContract('downloadAttachment', res);
        expect(res.statusCode).toBe(200);
      });
    },
  );

  // Both people hold no right to notes on their own request. The lawyer is the slice A bug: they
  // hold request.work, which tempts a check on the role instead of on the relationship.
  describe.each([
    ['plain requester', 'plain'],
    ['requester who is a lawyer', 'lawyer'],
  ] as const)('%s, on their own request', (_name, label) => {
    it('listMessages: the thread message is there, the note is not', async () => {
      const { agent, c } = personOf(label);
      const res = await app.inject({
        method: 'GET',
        url: `/api/requests/${c.requestId}/messages`,
        headers: agent.headers,
      });
      assertMatchesContract('listMessages', res);
      expect(res.statusCode).toBe(200);
      const ids = res.json().items.map((m: { id: string }) => m.id);
      expect(ids).toContain(threadMessageIds[label]);
      expectNoTraceOf(res.body, secretsOf(c));
    });

    it('getRequest: the detail holds no trace of the note', async () => {
      const { agent, c } = personOf(label);
      const res = await app.inject({
        method: 'GET',
        url: `/api/requests/${c.requestId}`,
        headers: agent.headers,
      });
      assertMatchesContract('getRequest', res);
      expect(res.statusCode).toBe(200);
      expectNoTraceOf(res.body, secretsOf(c));
    });

    it('listRequests: the request is listed with no trace of the note', async () => {
      const { agent, c } = personOf(label);
      const res = await app.inject({ method: 'GET', url: '/api/requests', headers: agent.headers });
      assertMatchesContract('listRequests', res);
      expect(res.statusCode).toBe(200);
      expect(res.json().items.map((r: { id: string }) => r.id)).toContain(c.requestId);
      expectNoTraceOf(res.body, secretsOf(c));
    });

    it("downloadAttachment: the note's file is 404, the same as a file that does not exist", async () => {
      const { agent, c } = personOf(label);
      const res = await app.inject({
        method: 'GET',
        url: `/api/attachments/${c.noteFileId}/download-link`,
        headers: agent.headers,
      });
      assertMatchesContract('downloadAttachment', res);
      expect(res.statusCode).toBe(404);
      // The file ID is left out of the search: the requester sent it in the URL, so an echo of it
      // tells them nothing new. The note's ID and body would be a real leak.
      expectNoTraceOf(res.body, [c.noteId, c.noteBody]);
    });

    it('postMessage: an internal note from the requester is 403 and the error holds no trace', async () => {
      const { agent, c } = personOf(label);
      const res = await app.inject({
        method: 'POST',
        url: `/api/requests/${c.requestId}/messages`,
        payload: {
          kind: 'internal_note',
          body: 'The requester tries to write a note.',
          attachmentIds: [],
          answersMessageId: null,
        },
        headers: agent.headers,
      });
      assertMatchesContract('postMessage', res);
      expect(res.statusCode).toBe(403);
      expectNoTraceOf(res.body, secretsOf(c));
    });

    it("postMessage: the requester's own thread message is 201 and its reply holds no trace", async () => {
      const { agent, c } = personOf(label);
      const res = await app.inject({
        method: 'POST',
        url: `/api/requests/${c.requestId}/messages`,
        payload: {
          kind: 'thread',
          body: `The requester answers on ${label}.`,
          attachmentIds: [],
          answersMessageId: null,
        },
        headers: agent.headers,
      });
      assertMatchesContract('postMessage', res);
      expect(res.statusCode).toBe(201);
      expectNoTraceOf(res.body, secretsOf(c));
    });

    it('listNotifications: the alerts hold no trace of the note', async () => {
      const { agent, c } = personOf(label);
      const res = await app.inject({
        method: 'GET',
        url: '/api/notifications',
        headers: agent.headers,
      });
      assertMatchesContract('listNotifications', res);
      expect(res.statusCode).toBe(200);
      expectNoTraceOf(res.body, secretsOf(c));
    });

    // Last of the doors, because it closes the request. It has its own request, so the cases above
    // keep theirs open. It returns the request detail after the change, a second way to read it.
    it('withdrawRequest: the detail it returns holds no trace of the note', async () => {
      const { agent } = personOf(label);
      const own = await buildCase(agent, `${label}-withdrawn`);
      const res = await app.inject({
        method: 'POST',
        url: `/api/requests/${own.requestId}/withdraw`,
        payload: {},
        headers: agent.headers,
      });
      assertMatchesContract('withdrawRequest', res);
      expect(res.statusCode).toBe(200);
      expectNoTraceOf(res.body, secretsOf(own));
    });
  });

  // A handler (request.work) on someone else's request, where they are neither its requester nor
  // its assigned handler. The rule that decides the answer is the visibility builder (ADR 0003,
  // design.md "need-to-know", FR-R9 to FR-R11): without request.read_all, a request is visible
  // only to its requester and its assigned handler. So the request is invisible to them, and
  // every door that takes its ID is 404, the same as a request that does not exist. The note
  // never gets as far as the note filter. The positive control above already proved the note exists.
  describe('requester who is a lawyer, on the plain requester request (not theirs, not assigned)', () => {
    const noMessage = (kind: 'thread' | 'internal_note') => ({
      kind,
      body: 'A stranger tries to post.',
      attachmentIds: [],
      answersMessageId: null,
    });

    it('listMessages: 404 and no trace', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/requests/${plain.requestId}/messages`,
        headers: lawyerRequester.headers,
      });
      assertMatchesContract('listMessages', res);
      expect(res.statusCode).toBe(404);
      expectNoTraceOf(res.body, secretsOf(plain));
    });

    it('getRequest: 404 and no trace', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/requests/${plain.requestId}`,
        headers: lawyerRequester.headers,
      });
      assertMatchesContract('getRequest', res);
      expect(res.statusCode).toBe(404);
      expectNoTraceOf(res.body, secretsOf(plain));
    });

    it('listRequests: their own request is listed, the plain one is not, and no trace', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/requests',
        headers: lawyerRequester.headers,
      });
      assertMatchesContract('listRequests', res);
      expect(res.statusCode).toBe(200);
      const ids = res.json().items.map((r: { id: string }) => r.id);
      // Control: the list is not empty for a wrong reason, their own request is in it.
      expect(ids).toContain(lawyer.requestId);
      expect(ids).not.toContain(plain.requestId);
      expectNoTraceOf(res.body, secretsOf(plain));
    });

    it("downloadAttachment: the note's file is 404 and the error holds no trace", async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/attachments/${plain.noteFileId}/download-link`,
        headers: lawyerRequester.headers,
      });
      assertMatchesContract('downloadAttachment', res);
      expect(res.statusCode).toBe(404);
      // The file ID is left out: it is in the URL they sent. The note's ID and body would be a leak.
      expectNoTraceOf(res.body, [plain.noteId, plain.noteBody]);
    });

    it.each(['internal_note', 'thread'] as const)(
      'postMessage: kind %s is 404 and nothing is stored',
      async (kind) => {
        const before = await t.deps.db
          .selectFrom('messages')
          .select('id')
          .where('request_id', '=', plain.requestId)
          .execute();
        const res = await app.inject({
          method: 'POST',
          url: `/api/requests/${plain.requestId}/messages`,
          payload: noMessage(kind),
          headers: lawyerRequester.headers,
        });
        assertMatchesContract('postMessage', res);
        expect(res.statusCode).toBe(404);
        expectNoTraceOf(res.body, secretsOf(plain));
        // A refused post must leave no message behind on someone else's request.
        const after = await t.deps.db
          .selectFrom('messages')
          .select('id')
          .where('request_id', '=', plain.requestId)
          .execute();
        expect(after).toHaveLength(before.length);
      },
    );

    it('listNotifications: the alerts hold no trace of the plain note', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/notifications',
        headers: lawyerRequester.headers,
      });
      assertMatchesContract('listNotifications', res);
      expect(res.statusCode).toBe(200);
      expectNoTraceOf(res.body, secretsOf(plain));
    });
  });

  // A send-back creates an internal note and a notification, a new way out for the GC's criticism
  // (Q3.1: legal only, even when the request returns to a stage that waits on the requester).
  // Its secrets are the note's ID and the reason text. The requester's request is the plain one.
  describe('after a send-back, on the request of the plain requester', () => {
    const secrets = () => [sentBack.noteId, sentBack.reason];

    // The control: the handler sees the note and its alert, so the "no trace" cases below have
    // something real to miss.
    it('positive control: the handler lists the note with sendBack set, and gets one alert', async () => {
      const messages = await app.inject({
        method: 'GET',
        url: `/api/requests/${sentBack.requestId}/messages`,
        headers: handler.headers,
      });
      assertMatchesContract('listMessages', messages);
      expect(messages.statusCode).toBe(200);
      expect(messages.json().items).toMatchObject([
        {
          id: sentBack.noteId,
          kind: 'internal_note',
          body: sentBack.reason,
          sendBack: { fromStageKey: 'approval', toStageKey: 'requester_review' },
        },
      ]);

      const alerts = await app.inject({
        method: 'GET',
        url: '/api/notifications',
        headers: handler.headers,
      });
      assertMatchesContract('listNotifications', alerts);
      // The handler also has the `assigned` alert for this request, so only the send-back kind counts.
      const sentBackAlerts = alerts
        .json()
        .items.filter(
          (n: { requestId: string; kind: string }) =>
            n.requestId === sentBack.requestId && n.kind === 'request_sent_back',
        );
      expect(sentBackAlerts).toHaveLength(1);
      // The alert names the request only; the reason lives in the messages.
      expectNoTraceOf(alerts.body, secrets());
    });

    it('listMessages: no trace', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/requests/${sentBack.requestId}/messages`,
        headers: plainRequester.headers,
      });
      assertMatchesContract('listMessages', res);
      expect(res.statusCode).toBe(200);
      expectNoTraceOf(res.body, secrets());
    });

    it('getRequest: the request is back at Requester review, with no trace', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/requests/${sentBack.requestId}`,
        headers: plainRequester.headers,
      });
      assertMatchesContract('getRequest', res);
      expect(res.statusCode).toBe(200);
      // Control: the requester sees the stage change, so the detail was read after the send-back.
      expect(res.json().stageKey).toBe('requester_review');
      expectNoTraceOf(res.body, secrets());
    });

    it('listRequests: the request is listed, with no trace', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/requests',
        headers: plainRequester.headers,
      });
      assertMatchesContract('listRequests', res);
      expect(res.statusCode).toBe(200);
      expect(res.json().items.map((r: { id: string }) => r.id)).toContain(sentBack.requestId);
      expectNoTraceOf(res.body, secrets());
    });

    it('listNotifications: no request_sent_back alert and no trace', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/notifications',
        headers: plainRequester.headers,
      });
      assertMatchesContract('listNotifications', res);
      expect(res.statusCode).toBe(200);
      expect(res.json().items.map((n: { kind: string }) => n.kind)).not.toContain(
        'request_sent_back',
      );
      expectNoTraceOf(res.body, secrets());
    });
  });

  // The record of changes is a door of its own: it lists `message.posted` for every note, so it is
  // for legal only. ADR 0005 keeps text out of it, so even legal sees the note's ID there and
  // never its body, its reason, or its file.
  describe('getRequestHistory', () => {
    // The control: legal reads the history and finds the note's event, so the cases below that
    // find nothing for the requesters are not empty for a wrong reason.
    it('positive control: the handler finds the note as an event of IDs only', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/requests/${plain.requestId}/history`,
        headers: handler.headers,
      });
      assertMatchesContract('getRequestHistory', res);
      expect(res.statusCode).toBe(200);
      const events: { action: string; data: { messageId?: string } }[] = res.json().items;
      const noteEvent = events.find(
        (e) => e.action === 'message.posted' && e.data.messageId === plain.noteId,
      );
      // Only the kind and the ID: the shape is the whole of what the record says about the note.
      expect(noteEvent?.data).toEqual({ kind: 'internal_note', messageId: plain.noteId });
      // The ID is the whole trace: no body and no file ID anywhere in the record.
      expectNoTraceOf(res.body, [plain.noteBody, plain.noteFileId]);
    });

    describe.each([
      ['plain requester', 'plain'],
      ['requester who is a lawyer', 'lawyer'],
    ] as const)('%s, on their own request', (_name, label) => {
      it('is 403 and the error holds no trace', async () => {
        const { agent, c } = personOf(label);
        const res = await app.inject({
          method: 'GET',
          url: `/api/requests/${c.requestId}/history`,
          headers: agent.headers,
        });
        assertMatchesContract('getRequestHistory', res);
        expect(res.statusCode).toBe(403);
        expectNoTraceOf(res.body, secretsOf(c));
      });
    });

    it('requester who is a lawyer, on the plain requester request: 404 and no trace', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/requests/${plain.requestId}/history`,
        headers: lawyerRequester.headers,
      });
      assertMatchesContract('getRequestHistory', res);
      expect(res.statusCode).toBe(404);
      expectNoTraceOf(res.body, secretsOf(plain));
    });

    describe('after a send-back, on the request of the plain requester', () => {
      it('the plain requester is 403 and the error holds no trace', async () => {
        const res = await app.inject({
          method: 'GET',
          url: `/api/requests/${sentBack.requestId}/history`,
          headers: plainRequester.headers,
        });
        assertMatchesContract('getRequestHistory', res);
        expect(res.statusCode).toBe(403);
        expectNoTraceOf(res.body, [sentBack.noteId, sentBack.reason]);
      });

      it('the handler finds the send-back as IDs only: the note ID, never the reason', async () => {
        const res = await app.inject({
          method: 'GET',
          url: `/api/requests/${sentBack.requestId}/history`,
          headers: handler.headers,
        });
        assertMatchesContract('getRequestHistory', res);
        expect(res.statusCode).toBe(200);
        const event = res
          .json()
          .items.find((e: { action: string }) => e.action === 'request.sent_back');
        expect(event.data).toEqual({
          fromStageKey: 'approval',
          toStageKey: 'requester_review',
          messageId: sentBack.noteId,
        });
        expectNoTraceOf(res.body, [sentBack.reason]);
      });
    });
  });

  // Approving is for the GC, so the requester can only be refused; the GC's own reply, from the
  // approval that closed the sent-back request, is scanned too. Refusals run 404, 409, 403: the
  // sent-back request is back at Requester review, so the requester gets 409 there, and 403 only
  // on a request that sits in Approval.
  describe('approveRequest', () => {
    it('the plain requester is 409 on the sent-back request and the error holds no trace', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/requests/${sentBack.requestId}/approve`,
        headers: plainRequester.headers,
      });
      assertMatchesContract('approveRequest', res);
      expect(res.statusCode).toBe(409);
      expectNoTraceOf(res.body, [sentBack.noteId, sentBack.reason]);
    });

    it('the plain requester is 403 on a request in Approval and the error holds no trace', async () => {
      const inApproval = await buildCase(plainRequester, 'approve door');
      await t.deps.db
        .updateTable('requests')
        .set({ stage_key: 'approval' })
        .where('tenant_id', '=', tenant.tenantId)
        .where('id', '=', inApproval.requestId)
        .execute();
      const res = await app.inject({
        method: 'POST',
        url: `/api/requests/${inApproval.requestId}/approve`,
        headers: plainRequester.headers,
      });
      assertMatchesContract('approveRequest', res);
      expect(res.statusCode).toBe(403);
      expectNoTraceOf(res.body, [inApproval.noteId, inApproval.noteBody]);
    });

    it("the GC's reply holds no trace of the note", () => {
      expectNoTraceOf(approved.reply, [approved.noteId, approved.reason]);
    });
  });

  // Both return the request detail, which holds no note, and both are refused for a requester.
  // Their refusals must not name a note either, whether or not the request waits on the court.
  describe.each([
    ['court-wait', 'startCourtWait', { nextHearingDate: '2099-12-14' }],
    ['court-resume', 'endCourtWait', undefined],
  ] as const)('%s', (path, operationId, payload) => {
    const send = (requestId: string, agent: Agent) =>
      app.inject({
        method: 'POST',
        url: `/api/requests/${requestId}/${path}`,
        ...(payload ? { payload } : {}),
        headers: agent.headers,
      });

    it.each([
      ['the plain requester', 'plain'],
      ['the requester who is a lawyer, on their own request', 'lawyer'],
    ] as const)('%s is 403 and the error holds no trace', async (_name, label) => {
      const { agent } = personOf(label);
      const own = await buildCase(agent, `${path} door ${label}`, 'litigation_case');
      const res = await send(own.requestId, agent);
      assertMatchesContract(operationId, res);
      expect(res.statusCode).toBe(403);
      expectNoTraceOf(res.body, secretsOf(own));
    });

    it("the handler's reply holds no trace of the note", async () => {
      const own = await buildCase(plainRequester, `${path} handler door`, 'litigation_case');
      if (path === 'court-resume') {
        const started = await app.inject({
          method: 'POST',
          url: `/api/requests/${own.requestId}/court-wait`,
          payload: { nextHearingDate: '2099-12-14' },
          headers: handler.headers,
        });
        expect(started.statusCode, started.body).toBe(200);
      }
      const res = await send(own.requestId, handler);
      assertMatchesContract(operationId, res);
      expect(res.statusCode, res.body).toBe(200);
      expectNoTraceOf(res.body, secretsOf(own));
    });
  });

  it.todo('listAuditEvents (phase 7): 403 for both requesters, and the error holds no trace');

  // The rule is "every endpoint", so the list of endpoints is read from the contract and a new
  // one cannot be forgotten: it fails here until someone decides it is a door or a non-door.
  /**
   * FR-R10 and FR-R11 are about what is absent, so these cases read every list, queue, and alert
   * of the people who must not see a logged request, and search the whole raw reply for it.
   * They have a tenant of their own, so the tenant-wide cases above and below keep their data.
   */
  describe('requests logged on behalf (FR-R10, FR-R11)', () => {
    type Logged = { id: string; reference: string; subject: string };
    let gc: Agent;
    let assignee: Agent; // the handler the GC-logged investigation is assigned to; the positive control
    let logger: Agent; // a handler who logged a request for someone else, and is not assigned to it
    let manager: Agent; // a section manager, assigned to nothing
    let investigation: Logged; // logged by the GC, assigned to `assignee`
    let waitingInvestigation: Logged; // logged by the GC, still in triage
    let loggedByHandler: Logged; // logged by `logger`, then assigned to `assignee` by the GC

    async function log(by: Agent, serviceType: string, subject: string, acceptNow: boolean) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/requests',
        payload: {
          serviceType,
          priority: 'normal',
          urgentReason: null,
          subject,
          description: 'Logged on a call.',
          attachmentIds: [],
          onBehalfOf: { email: `khalid@${visibilityTenant.domain}`, name: null, channel: 'call' },
          acceptNow: acceptNow ? { handlerId: assignee.id } : null,
        },
        headers: by.headers,
      });
      expect(res.statusCode, `log ${subject}: ${res.body}`).toBe(201);
      return { ...(res.json() as { id: string; reference: string }), subject };
    }

    let visibilityTenant: Awaited<ReturnType<typeof makeTenant>>;

    beforeAll(async () => {
      visibilityTenant = await makeTenant(t.deps, { domain: `logged-${randomUUID()}.sa` });
      await addRequester(t.deps, visibilityTenant, 'Khalid');
      gc = await agentOf(visibilityTenant.gc);
      assignee = await agentOf(visibilityTenant.handlerOne);
      logger = await agentOf(visibilityTenant.handlerTwo);
      manager = await agentOf(await addUser(t.deps, visibilityTenant, 'Mona', 'section_manager'));

      investigation = await log(gc, 'investigation', 'Visibility investigation assigned', true);
      waitingInvestigation = await log(
        gc,
        'investigation',
        'Visibility investigation waiting',
        false,
      );
      loggedByHandler = await log(logger, 'legal_opinion', 'Visibility logged by handler', false);
      const accepted = await app.inject({
        method: 'POST',
        url: `/api/requests/${loggedByHandler.id}/accept`,
        payload: { handlerId: assignee.id },
        headers: gc.headers,
      });
      expect(accepted.statusCode, `accept: ${accepted.body}`).toBe(200);
    });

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

    /** Every way `GET /requests` can be asked for by a legal user, each as a URL. */
    function listUrls(handlerId: string) {
      return [
        '/requests',
        ...QUEUES.map((queue) => `/requests?queue=${queue}`),
        '/requests?serviceType=investigation',
        `/requests?handlerId=${handlerId}`,
        `/requests?queue=open&handlerId=${handlerId}`,
        '/requests?limit=1',
      ];
    }

    async function idsListed(agent: Agent, url: string) {
      const res = await app.inject({ method: 'GET', url: `/api${url}`, headers: agent.headers });
      assertMatchesContract('listRequests', res);
      expect(res.statusCode, `${url}: ${res.body}`).toBe(200);
      return { ids: res.json().items.map((r: { id: string }) => r.id) as string[], body: res.body };
    }

    function secretsOfLogged(logged: Logged[]) {
      return logged.flatMap((l) => [l.id, l.reference, l.subject]);
    }

    describe.each([
      ['an unassigned handler', () => logger, () => [investigation, waitingInvestigation]],
      [
        'a section manager',
        () => manager,
        () => [investigation, waitingInvestigation, loggedByHandler],
      ],
      // The logger is the person FR-R10 is about: the request they logged is not theirs to read.
      ['the handler who logged a request', () => logger, () => [loggedByHandler]],
    ] as const)('%s', (_name, who, hidden) => {
      it('lists none of the hidden requests in any list or queue', async () => {
        for (const url of listUrls(assignee.id)) {
          const { body } = await idsListed(who(), url);
          expectNoTraceOf(body, secretsOfLogged([...hidden()]));
        }
      });

      it('reads none of them: detail, history, and messages are 404', async () => {
        for (const logged of hidden()) {
          for (const path of ['', '/history', '/messages']) {
            const res = await app.inject({
              method: 'GET',
              url: `/api/requests/${logged.id}${path}`,
              headers: who().headers,
            });
            expect(res.statusCode, `${path}: ${res.body}`).toBe(404);
            expectNoTraceOf(res.body, secretsOfLogged([logged]));
          }
        }
      });

      it('has no alert and no unread count for any of them', async () => {
        for (const url of ['/notifications', '/notifications?unreadOnly=true']) {
          const res = await app.inject({
            method: 'GET',
            url: `/api${url}`,
            headers: who().headers,
          });
          assertMatchesContract('listNotifications', res);
          expect(res.statusCode).toBe(200);
          expectNoTraceOf(res.body, secretsOfLogged([...hidden()]));
        }
      });
    });

    it('the section manager, assigned to nothing, has empty lists and no alerts', async () => {
      for (const url of listUrls(assignee.id)) {
        expect((await idsListed(manager, url)).ids, url).toEqual([]);
      }
      const res = await app.inject({
        method: 'GET',
        url: '/api/notifications',
        headers: manager.headers,
      });
      expect(res.json()).toMatchObject({ items: [], unreadCount: 0 });
    });

    it('the logging handler is not the requester either: their lists and alerts are empty', async () => {
      expect((await idsListed(logger, '/requests')).ids).toEqual([]);
      const res = await app.inject({
        method: 'GET',
        url: '/api/notifications',
        headers: logger.headers,
      });
      expect(res.json()).toMatchObject({ items: [], unreadCount: 0 });
    });

    // Positive controls: the same reads do see the requests when the person may, so the absences
    // above are the filter at work and not an empty tenant.
    it('positive control: the assigned handler lists both, and has the alert for the investigation', async () => {
      const { ids } = await idsListed(assignee, '/requests');
      expect(ids).toContain(investigation.id);
      expect(ids).toContain(loggedByHandler.id);
      expect(ids).not.toContain(waitingInvestigation.id);
      const res = await app.inject({
        method: 'GET',
        url: '/api/notifications',
        headers: assignee.headers,
      });
      expect(res.body).toContain(investigation.id);
    });

    it('positive control: the GC lists all three', async () => {
      const { ids } = await idsListed(gc, '/requests');
      expect(ids).toEqual(
        expect.arrayContaining([investigation.id, waitingInvestigation.id, loggedByHandler.id]),
      );
    });
  });

  describe('getOversight', () => {
    it('positive control: the GC reads figures over the requests holding notes', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/oversight',
        headers: (await agentOf(tenant.gc)).headers,
      });
      assertMatchesContract('getOversight', res);
      expect(res.statusCode).toBe(200);
      // Open requests with planted notes exist, so a workload row exists to carry a leak, if any.
      expect(res.json().counts.open).toBeGreaterThan(0);
      expect(res.json().workload.length).toBeGreaterThan(0);
      expectNoTraceOf(res.body, everyCase.flatMap(secretsOf));
    });

    it.each([
      ['a handler', () => handler],
      ['a plain requester', () => plainRequester],
      ['a requester who is a lawyer', () => lawyerRequester],
    ])('is 403 for %s, and the error holds no trace', async (_name, who) => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/oversight',
        headers: who().headers,
      });
      assertMatchesContract('getOversight', res);
      expect(res.statusCode).toBe(403);
      expectNoTraceOf(res.body, everyCase.flatMap(secretsOf));
    });
  });

  describe('reassignRequest', () => {
    // The previous handler wrote the note, then loses the request. Their reply and their
    // `unassigned` alert are the two places a note could follow them out.
    it('the reply and the unassigned alert hold no trace of the note', async () => {
      const own = await buildCase(plainRequester, 'reassigned');
      const next = await addUser(t.deps, tenant, `Hadi${randomUUID().slice(0, 8)}`, 'handler');
      const res = await app.inject({
        method: 'POST',
        url: `/api/requests/${own.requestId}/reassign`,
        payload: { handlerId: next.id },
        headers: (await agentOf(tenant.gc)).headers,
      });
      assertMatchesContract('reassignRequest', res);
      expect(res.statusCode, res.body).toBe(200);
      expectNoTraceOf(res.body, secretsOf(own));

      const alerts = await app.inject({
        method: 'GET',
        url: '/api/notifications',
        headers: handler.headers,
      });
      assertMatchesContract('listNotifications', alerts);
      expect(alerts.statusCode).toBe(200);
      // Not vacuous: the alert exists, for this request, and is the one searched.
      const unassigned = alerts
        .json()
        .items.filter(
          (n: { kind: string; requestId: string }) =>
            n.kind === 'unassigned' && n.requestId === own.requestId,
        );
      expect(unassigned).toHaveLength(1);
      expectNoTraceOf(JSON.stringify(unassigned), secretsOf(own));
      expectNoTraceOf(alerts.body, secretsOf(own));
      const stored = await t.deps.db
        .selectFrom('notifications')
        .selectAll()
        .where('request_id', '=', own.requestId)
        .execute();
      expect(stored.map((n) => n.kind).sort()).toContain('unassigned');
      expectNoTraceOf(JSON.stringify(stored), secretsOf(own));
    });
  });

  describe('changeRequester', () => {
    // The new requester is a requester: the reply and their alert are two places a note could reach them.
    it('the reply and the requester_changed alert hold no trace of the note', async () => {
      const own = await buildCase(plainRequester, 'moved');
      const next = await agentOf(
        await addRequester(t.deps, tenant, `Reem${randomUUID().slice(0, 8)}`),
      );
      const res = await app.inject({
        method: 'POST',
        url: `/api/requests/${own.requestId}/change-requester`,
        payload: { email: next.email, name: null },
        headers: (await agentOf(tenant.gc)).headers,
      });
      assertMatchesContract('changeRequester', res);
      expect(res.statusCode, res.body).toBe(200);
      expectNoTraceOf(res.body, secretsOf(own));

      const stored = await t.deps.db
        .selectFrom('notifications')
        .selectAll()
        .where('request_id', '=', own.requestId)
        .where('kind', '=', 'requester_changed')
        .execute();
      expect(stored).toHaveLength(1);
      expectNoTraceOf(JSON.stringify(stored), secretsOf(own));
    });
  });

  describe('completeness', () => {
    const doors = [
      'listMessages',
      'getRequest',
      'listRequests',
      'downloadAttachment',
      'postMessage',
      'listNotifications',
      'withdrawRequest',
      'getRequestHistory',
      // GC only, so it stays a non-requester action; it is a door for the email it causes (see
      // the email block) and for the requester's refusal and the GC's reply, read below.
      'approveRequest',
      // Handler only; a requester is refused 403, and the reply is the request detail.
      'startCourtWait',
      'endCourtWait',
      // GC only; counts and handler names, read below as the GC with every note planted, and
      // refused 403 to a handler and a requester.
      'getOversight',
      // GC only; the reply and the `unassigned` alert it writes are read below with a note planted.
      'reassignRequest',
      // GC only; the reply and the `requester_changed` alert to the new requester are read below
      // with a note planted.
      'changeRequester',
    ];
    // Not called, each with the reason a note cannot come out of it.
    const skipped = [
      // No data about a request or a message.
      ...['signup', 'acceptInvite', 'verifyEmail', 'resendVerification', 'login', 'logout'],
      ...['requestPasswordReset', 'confirmPasswordReset', 'getMe', 'updateMe', 'listServiceTypes'],
      ...['uploadAttachment', 'markNotificationRead'],
      // Tenant setup, for the GC and the Tenant-Admin; the data is not about a request.
      ...[
        'listEmailDomains',
        'addEmailDomain',
        'removeEmailDomain',
        'getCalendar',
        'updateCalendar',
      ],
      ...['listCalendarDays', 'addCalendarDay', 'updateCalendarDay', 'removeCalendarDay'],
      ...['changeCalendarDayYear', 'resetCalendarDayYear'],
      ...['listCalendarSuggestions', 'acceptCalendarSuggestion'],
      ...['listSlaPolicies', 'updateSlaPolicy', 'listSections', 'createSection', 'updateSection'],
      ...['deleteSection', 'listUsers', 'getUser'],
      // Makes an account and replies with its `User`; the data is not about a request.
      'inviteUser',
      // Sends an invitation again and replies with the person's `User`; the data is not about a request.
      'resendInvitation',
      // Changes a user's role and replies with their `User`; the data is not about a request.
      'grantRole',
      // Likewise: takes a role away and replies with the user's `User`.
      'removeRole',
      // Likewise: deactivates a user and replies with their `User`.
      'deactivateUser',
      // Likewise: reactivates a user and replies with their `User`.
      'reactivateUser',
      // Appoints the first GC and replies with the new GC's `User`; the data is not about a request.
      'appointGc',
      // Ends the outgoing GC's access and replies 204 with no body, so no note can be in it.
      'endOutgoingGc',
      // GC only, and replies with a link to the export file, so no note is in the reply; the
      // archive's content is proved in build-tenant-export.test.ts.
      'getTenantExport',
      // Lists tenant-level events only (never a request's), so no request note can be in it.
      'listAuditEvents',
      // Decisions about a person's own data (a person, a decision, the GC's reason); no request or
      // message is in either reply.
      ...['listErasureRequests', 'decideErasureRequest'],
      // A new request has no note yet, so its reply cannot hold one.
      'createRequest',
      // Answers about a person's account by one email, never about a request or a message.
      'lookupRequester',
      // Refused for a requester by a policy with its own table test; success replies with the same
      // request detail as getRequest.
      ...['acceptRequest', 'rejectRequest', 'editRequestInTriage', 'moveRequestStage'],
      // GC only, so a requester is refused 403 by a policy with its own table test; success replies
      // with the request detail, which holds no note.
      'closeRequest',
      // GC only, on a closed or rejected request, and replies 204 with no body, so no note can be
      // in it; the walks of the outgoing GC and the roles prove who is refused.
      'deleteRequest',
      // GC only, like approve. The note and the alert it creates are not covered by its reply but
      // by the send-back cases above, which read every door as the requester afterwards.
      'sendBackRequest',
    ];

    it('every built operation is a door above or a skipped one with a reason', () => {
      const undecided = builtOperations().filter(
        (id) => !doors.includes(id) && !skipped.includes(id),
      );
      expect(undecided).toEqual([]);
    });
  });

  describe('email', () => {
    it('no outbox row of the tenant holds the ID, body, or file of any note', async () => {
      const rows = await outboxRows();
      // Not vacuous: the guard's requests were accepted, and the sent-back one was approved, so
      // mail was queued, including a request_closed row for it (also checked when it was built).
      expect(rows.length).toBeGreaterThan(0);
      expect(
        rows.some(
          (row) => row.template === 'request_closed' && row.request_id === approved.requestId,
        ),
      ).toBe(true);
      // The send-back's note too: its closing email is in the scan, and the reason is in none.
      const everySecret = [
        ...everyCase.flatMap(secretsOf),
        ...[sentBack, approved].flatMap((sb) => [sb.noteId, sb.reason]),
      ];
      for (const row of rows) expectNoTraceOf(JSON.stringify(row), everySecret);
    });
  });
});
