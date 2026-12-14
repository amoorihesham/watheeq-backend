import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { buildApp } from '../src/app.ts';
import { loadContract } from '../src/platform/contract/contract.ts';
import { fixedNow } from '../src/platform/time/now.ts';
import { acceptRequest } from '../src/requests/commands/accept-request.ts';
import { createRequest } from '../src/requests/commands/create-request.ts';
import {
  fireEscalations,
  listEscalationCandidates,
} from '../src/requests/commands/fire-escalations.ts';
import { moveRequestStage } from '../src/requests/commands/move-request-stage.ts';
import { postMessage } from '../src/requests/commands/post-message.ts';
import { rejectRequest } from '../src/requests/commands/reject-request.ts';
import { withdrawRequest } from '../src/requests/commands/withdraw-request.ts';
import { DEMO_INSTANT, useTestDeps } from './support/deps.ts';
import { builtOperations } from './support/operations.ts';
import { type ApprovalFixture, makeApprovalFixture } from './support/section-approval.ts';
import { TEST_PASSWORD } from './support/tenant.ts';

/**
 * FR-R11, FR-7.2, the phase 8 exit criterion: a section manager never sees an investigation they
 * do not handle, whichever operation they ask. The tenant is full: Omar (Mona's section) and Ivan
 * (Lina's) each hold investigations in every state, logged for a requester, with a message, a file,
 * and a notification, and the clock is moved so every open request is late. Beside them sits a
 * control, a plain request of Omar's, that Mona reads everywhere: a 404 or an empty list therefore
 * means "refused", not "nothing there". The control also gives Mona a notification and a figure,
 * so her notification list and her figures are shown to be live.
 *
 * The walk starts from the contract: a built operation tagged as a request operation (or a
 * notification, or a request's file) needs a case in `KIND` below, and one without it, or with a
 * kind this file cannot send a body for, fails the run, so a new operation cannot be missed.
 *
 * Mutations (see the phase 8 plan, T16):
 * - guard: the role table in src/core/permissions.ts; adding 'request.read_all' to
 *   `section_manager` turns 18 cases red: the by-ID cases and the queue case. The figures case
 *   stays green on purpose, since figures count the section set, not the visibility builder.
 * - guard: the stamp filter of `sectionSetRequests` in src/requests/section-set.ts; dropping it
 *   turns the queue case and the figures case red (2 cases); the by-ID cases stay green.
 */
const t = useTestDeps();
let app: ReturnType<typeof buildApp>;
let f: ApprovalFixture;

const contract = loadContract();
/** Far enough on that every open request is late, so the late queues and counts hold them too. */
const LATER = new Date(DEMO_INSTANT.getTime() + 30 * 86_400_000);

/** True when the tag's operations read or change a request; an unlisted tag stops the run. */
const TAG_TOUCHES_REQUESTS: Record<string, boolean> = {
  requests: true,
  triage: true,
  work: true,
  messages: true,
  oversight: true,
  notifications: true,
  auth: false,
  me: false,
  'service-types': false,
  attachments: false, // except downloadAttachment, below
  organization: false,
  'legal-team': false,
  users: false,
  privacy: false,
};
/** A request's file is a request operation under another tag. */
const REQUEST_OPERATIONS_UNDER_OTHER_TAGS = new Set(['downloadAttachment']);

const tagsOf: Map<string, string[]> = (() => {
  const doc = parse(readFileSync(new URL('../contracts/openapi.yaml', import.meta.url), 'utf8'));
  const map = new Map<string, string[]>();
  for (const item of Object.values<Record<string, { operationId?: string; tags?: string[] }>>(
    doc.paths,
  ))
    for (const op of Object.values(item))
      if (op && typeof op === 'object' && op.operationId) map.set(op.operationId, op.tags ?? []);
  return map;
})();

const requestOperations = builtOperations().filter((id) => {
  const tags = tagsOf.get(id) ?? [];
  if (tags.length === 0) throw new Error(`${id} has no tag: classify it`);
  for (const tag of tags)
    if (!(tag in TAG_TOUCHES_REQUESTS))
      throw new Error(`${id} has the unclassified tag "${tag}": add it to TAG_TOUCHES_REQUESTS`);
  return (
    tags.some((tag) => TAG_TOUCHES_REQUESTS[tag]) || REQUEST_OPERATIONS_UNDER_OTHER_TAGS.has(id)
  );
});

/**
 * How each request operation is checked:
 * - by_id: the path names a request (or its file); every investigation answers 404;
 * - by_notification: the path names someone else's notification about an investigation: 404;
 * - queues, oversight, notifications: the reads that list or count, walked below;
 * - create: refuses a section manager filing an investigation;
 * - no_request: names people only (the requester lookup), nothing of any request.
 */
const KIND: Record<
  string,
  'by_id' | 'by_notification' | 'queues' | 'oversight' | 'notifications' | 'create' | 'no_request'
> = {
  listRequests: 'queues',
  createRequest: 'create',
  lookupRequester: 'no_request',
  getRequest: 'by_id',
  getRequestHistory: 'by_id',
  acceptRequest: 'by_id',
  rejectRequest: 'by_id',
  editRequestInTriage: 'by_id',
  reassignRequest: 'by_id',
  moveRequestStage: 'by_id',
  approveRequest: 'by_id',
  sendBackRequest: 'by_id',
  closeRequest: 'by_id',
  withdrawRequest: 'by_id',
  startCourtWait: 'by_id',
  endCourtWait: 'by_id',
  listMessages: 'by_id',
  postMessage: 'by_id',
  downloadAttachment: 'by_id',
  listNotifications: 'notifications',
  markNotificationRead: 'by_notification',
  getOversight: 'oversight',
};

/** A valid body per operation that takes one, so validation never answers before the 404. */
const BODIES: Record<string, object> = {
  createRequest: {
    serviceType: 'investigation',
    priority: 'normal',
    urgentReason: null,
    subject: 'Filed by a section manager',
    description: 'A section manager may not file an investigation.',
    attachmentIds: [],
    onBehalfOf: null,
    acceptNow: null,
  },
  acceptRequest: { handlerId: randomUUID() },
  rejectRequest: { reason: 'No.' },
  editRequestInTriage: {
    serviceType: 'legal_opinion',
    priority: 'normal',
    urgentReason: null,
    subject: 'Changed',
    description: 'Changed by a section manager.',
  },
  reassignRequest: { handlerId: randomUUID() },
  moveRequestStage: { toStageKey: 'analysis' },
  approveRequest: {},
  sendBackRequest: { reason: 'Back.' },
  closeRequest: { outcome: 'withdrawn' },
  startCourtWait: { nextHearingDate: '2031-01-05' },
  postMessage: { kind: 'internal_note', body: 'Hello', attachmentIds: [], answersMessageId: null },
};

/** Every investigation planted, by the state it is in; the control is a plain request. */
const investigations: Record<string, string> = {};
let controlId: string;
let closedControlId: string;
let attachmentOfInvestigation: string;
let controlAttachment: string;
let omarNotificationOnInvestigation: string;
let cookies: Record<'mona' | 'lina', string>;

async function call(method: string, path: string, cookie?: string, json?: object) {
  const res = await app.inject({
    method: method as 'GET',
    url: path,
    headers: {
      origin: t.deps.config.APP_BASE_URL,
      ...(cookie ? { cookie } : {}),
      ...(json ? { 'content-type': 'application/json' } : {}),
    },
    ...(json ? { payload: JSON.stringify(json) } : {}),
  });
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null, res };
}

async function login(email: string): Promise<string> {
  const res = await call('POST', '/auth/login', undefined, { email, password: TEST_PASSWORD });
  const cookie = res.res.cookies[0];
  if (res.status !== 200 || !cookie) throw new Error(`Login as ${email}: ${res.status}`);
  return `${cookie.name}=${cookie.value}`;
}

beforeAll(async () => {
  f = await makeApprovalFixture(t.deps);
  const saraEmail = `sara@${f.domain}`;

  /** An investigation the GC logged for Sara, accepted by `handler` unless it is left in triage. */
  async function investigation(handler: typeof f.omar | null, stageKey = 'fact_gathering') {
    const { id } = await createRequest(t.deps, f.gc, {
      serviceType: 'investigation',
      priority: 'normal',
      urgentReason: null,
      subject: 'An investigation',
      description: 'Planted for the section manager walk.',
      attachmentIds: [],
      onBehalfOf: { email: saraEmail, name: 'Sara', channel: 'call' },
      acceptNow: null,
    });
    if (handler) {
      await acceptRequest(t.deps, f.gc, id, { handlerId: handler.userId });
      await t.deps.db
        .updateTable('requests')
        .set({ stage_key: stageKey })
        .where('tenant_id', '=', f.tenantId)
        .where('id', '=', id)
        .execute();
    }
    return id;
  }
  const closeDirectly = (id: string, outcome: 'completed' | 'withdrawn') =>
    t.deps.db
      .updateTable('requests')
      .set({ state: 'closed', stage_key: 'closed', outcome, closed_at: t.deps.now() })
      .where('tenant_id', '=', f.tenantId)
      .where('id', '=', id)
      .execute();

  investigations.triage = await investigation(null);
  investigations.rejected = await investigation(null);
  await rejectRequest(t.deps, f.gc, investigations.rejected, { reason: 'Out of scope.' });
  investigations.withdrawnInTriage = await investigation(null);
  await withdrawRequest(t.deps, f.sara, investigations.withdrawnInTriage);
  investigations.open = await investigation(f.omar);
  investigations.inApproval = await investigation(f.omar, 'report');
  await moveRequestStage(t.deps, f.omar, investigations.inApproval, { toStageKey: 'approval' });
  investigations.pausedOnRequester = await investigation(f.omar);
  await postMessage(t.deps, f.omar, investigations.pausedOnRequester, {
    kind: 'question',
    body: 'Which year?',
    attachmentIds: [],
    answersMessageId: null,
  });
  investigations.closedCompleted = await investigation(f.omar);
  await closeDirectly(investigations.closedCompleted, 'completed');
  investigations.closedWithdrawn = await investigation(f.omar);
  await closeDirectly(investigations.closedWithdrawn, 'withdrawn');
  investigations.ofIvan = await investigation(f.ivan);

  // The control: a plain request of Omar's, at its approval stage, so Mona has an approval notice.
  controlId = await f.openAt('legal_opinion', 'drafting', f.omar);
  await moveRequestStage(t.deps, f.omar, controlId, { toStageKey: 'approval' });
  closedControlId = await f.openAt('legal_opinion', 'research', f.omar);
  await closeDirectly(closedControlId, 'completed');

  // A message and a file on an investigation, and a file on the control.
  await postMessage(t.deps, f.omar, investigations.open, {
    kind: 'thread',
    body: 'A finding.',
    attachmentIds: [],
    answersMessageId: null,
  });
  const attach = async (requestId: string, uploadedBy: string) =>
    (
      await t.deps.db
        .insertInto('attachments')
        .values({
          tenant_id: f.tenantId,
          uploaded_by: uploadedBy,
          request_id: requestId,
          filename: 'planted.pdf',
          content_type: 'application/pdf',
          size_bytes: 9,
          storage_key: `attachments/${f.tenantId}/${randomUUID()}`,
          uploaded_at: t.deps.now(),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  attachmentOfInvestigation = await attach(investigations.open, f.omar.userId);
  controlAttachment = await attach(controlId, f.omar.userId);

  // Every open request is late at LATER: the breach alerts fire through the real sweep.
  const later = { ...t.deps, now: fixedNow(LATER) };
  for (const candidate of await listEscalationCandidates(later, { error: () => {} })) {
    if (candidate.tenantId === f.tenantId) await fireEscalations(later, candidate);
  }
  omarNotificationOnInvestigation = (
    await t.deps.db
      .selectFrom('notifications')
      .select('id')
      .where('tenant_id', '=', f.tenantId)
      .where('user_id', '=', f.omar.userId)
      .where('request_id', 'in', Object.values(investigations))
      .orderBy('id')
      .executeTakeFirstOrThrow()
  ).id;

  // The server reads the clock at LATER: every queue and figure is judged at that instant.
  app = buildApp({ ...t.deps, now: fixedNow(LATER) });
  await app.ready();
  cookies = { mona: await login(`mona@${f.domain}`), lina: await login(`lina@${f.domain}`) };
});
afterAll(() => app.close());

const everyInvestigation = () => Object.values(investigations);
const pathFor = (operationId: string, id: string) =>
  contract.operation(operationId).path.replace('{id}', id);

/** No investigation ID appears anywhere in this answer. */
function expectNoInvestigation(label: string, body: unknown) {
  const text = JSON.stringify(body);
  for (const [state, id] of Object.entries(investigations))
    expect(text, `${label} holds the ${state} investigation`).not.toContain(id);
}

const MANAGERS = ['mona', 'lina'] as const;

describe('the walk reads the contract', () => {
  it('finds the request operations, each with a case', () => {
    // Real input: a walk over an empty list would pass without checking anything.
    expect(requestOperations).toEqual(
      expect.arrayContaining(['listRequests', 'getRequest', 'postMessage', 'getOversight']),
    );
    expect(requestOperations.length).toBeGreaterThanOrEqual(20);
    expect(requestOperations.filter((id) => !(id in KIND))).toEqual([]);
    expect(Object.keys(KIND).filter((id) => !requestOperations.includes(id))).toEqual([]);
  });

  it('plants investigations in every state, and the control is real for Mona', async () => {
    expect(everyInvestigation()).toHaveLength(9);
    const states = await t.deps.db
      .selectFrom('requests')
      .select(['id', 'state', 'service_type', 'section_id'])
      .where('tenant_id', '=', f.tenantId)
      .where('id', 'in', everyInvestigation())
      .execute();
    expect(states.every((row) => row.service_type === 'investigation')).toBe(true);
    expect(states.every((row) => row.section_id === null)).toBe(true);
    expect(new Set(states.map((row) => row.state))).toEqual(
      new Set(['waiting_triage', 'rejected', 'open', 'closed']),
    );

    for (const id of [controlId, closedControlId])
      expect((await call('GET', `/requests/${id}`, cookies.mona)).status).toBe(200);
    expect(
      (await call('GET', `/attachments/${controlAttachment}/download-link`, cookies.mona)).status,
    ).toBe(200);
    expect((await call('GET', `/requests/${controlId}`, cookies.lina)).status).toBe(404);
  });
});

describe('FR-R11: a section manager reaches no investigation', () => {
  for (const operationId of requestOperations.filter((id) => KIND[id] === 'by_id')) {
    it(`${operationId} answers 404 for every investigation`, async () => {
      const { method, input } = contract.operation(operationId);
      const body = input.body ? BODIES[operationId] : undefined;
      if (input.body && !body) throw new Error(`${operationId} takes a body and has none here`);
      const ids =
        operationId === 'downloadAttachment' ? [attachmentOfInvestigation] : everyInvestigation();

      for (const manager of MANAGERS) {
        for (const id of ids) {
          const res = await call(method, pathFor(operationId, id), cookies[manager], body);
          expect(res.status, `${manager} ${operationId} ${id}`).toBe(404);
          expect(res.body.code).toBe('not_found');
        }
      }
    });
  }

  for (const operationId of requestOperations.filter((id) => KIND[id] === 'by_notification')) {
    it(`${operationId} answers 404 for a notification about an investigation`, async () => {
      for (const manager of MANAGERS) {
        const res = await call(
          contract.operation(operationId).method,
          pathFor(operationId, omarNotificationOnInvestigation),
          cookies[manager],
        );
        expect(res.status, `${manager} ${operationId}`).toBe(404);
      }
    });
  }

  it('createRequest refuses a section manager filing an investigation', async () => {
    for (const manager of MANAGERS) {
      const res = await call('POST', '/requests', cookies[manager], BODIES.createRequest);
      expect(res.status, manager).toBe(403);
    }
  });

  it('lists no investigation in any queue or filter, and the control only for its own manager', async () => {
    const queues: string[] = parse(
      readFileSync(new URL('../contracts/openapi.yaml', import.meta.url), 'utf8'),
    ).components.schemas.RequestQueue.enum;
    expect(queues.length).toBeGreaterThanOrEqual(10);
    const urls = [
      '/requests',
      ...queues.map((q) => `/requests?queue=${q}`),
      '/requests?serviceType=investigation',
      `/requests?handlerId=${f.omar.userId}`,
      `/requests?handlerId=${f.ivan.userId}`,
      `/requests?queue=open&handlerId=${f.omar.userId}`,
    ];
    const seenByMona = new Map<string, string[]>();
    for (const manager of MANAGERS) {
      for (const url of urls) {
        const res = await call('GET', url, cookies[manager]);
        expect(res.status, `${manager} ${url}`).toBe(200);
        expectNoInvestigation(`${manager} ${url}`, res.body);
        if (manager === 'mona')
          seenByMona.set(
            url,
            res.body.items.map((i: { id: string }) => i.id),
          );
        // Lina's section holds no stamped request in this tenant: every list of hers is empty.
        else expect(res.body.items, `lina ${url}`).toEqual([]);
      }
    }
    // The control is real in the lists: Mona's open queue and her late queue hold it, and her
    // closed queue holds the closed one; the investigation filter finds nothing.
    expect(seenByMona.get('/requests?queue=open')).toEqual([controlId]);
    expect(seenByMona.get('/requests?queue=overdue')).toEqual([controlId]);
    expect(seenByMona.get('/requests?queue=closed')).toEqual([closedControlId]);
    expect(seenByMona.get('/requests?queue=triage')).toEqual([]);
    expect(seenByMona.get('/requests?serviceType=investigation')).toEqual([]);
  });

  it('counts no investigation in any oversight figure or workload row', async () => {
    const mona = await call('GET', '/oversight', cookies.mona);
    const lina = await call('GET', '/oversight', cookies.lina);

    expect(mona.status).toBe(200);
    expectNoInvestigation('mona oversight', mona.body);
    // By hand: Mona's section holds Omar's two plain requests, one open and late, one closed.
    expect(mona.body).toMatchObject({
      scope: 'section',
      counts: {
        waitingTriage: 0,
        triageOverdue: 0,
        open: 1,
        atRisk: 0,
        overdue: 1,
        pausedOnRequester: 0,
        pausedOnCourt: 0,
        closedCompleted: 1,
        closedWithdrawn: 0,
      },
      workload: [
        {
          handler: { id: f.omar.userId, erased: false },
          openNormal: 1,
          openUrgent: 0,
          atRisk: 0,
          overdue: 1,
        },
      ],
      loggedOnBehalf: { total: 0, fromActiveAccounts: 0 },
    });
    // Both accepted at their own submit instant: two requests, median zero.
    expect(mona.body.timeToAccept.filter((b: { count: number }) => b.count > 0)).toEqual([
      { periodStart: '2026-11-08', medianMinutes: 0, count: 2 },
    ]);

    // Lina's section holds Ivan, whose only request is an investigation: everything is zero.
    expect(lina.status).toBe(200);
    expect(lina.body).toMatchObject({
      scope: 'section',
      counts: {
        waitingTriage: 0,
        triageOverdue: 0,
        open: 0,
        atRisk: 0,
        overdue: 0,
        pausedOnRequester: 0,
        pausedOnCourt: 0,
        closedCompleted: 0,
        closedWithdrawn: 0,
      },
      workload: [],
      loggedOnBehalf: { total: 0, fromActiveAccounts: 0 },
    });
    expect(lina.body.timeToAccept.filter((b: { count: number }) => b.count > 0)).toEqual([]);
  });

  it('lists notifications about no investigation, and Mona has a real one', async () => {
    const own = await call('GET', '/notifications', cookies.mona);
    expect(own.status).toBe(200);
    expect(own.body.items.map((n: { requestId: string }) => n.requestId)).toContain(controlId);
    for (const manager of MANAGERS) {
      const res = await call('GET', '/notifications?limit=100', cookies[manager]);
      expect(res.status).toBe(200);
      expectNoInvestigation(`${manager} notifications`, res.body);
    }
  });

  it('lookupRequester names people only', async () => {
    const res = await call('GET', '/requesters/lookup?email=a@b.sa', cookies.mona);
    expect(res.status).toBe(200);
    expectNoInvestigation('lookupRequester', res.body);
  });
});
