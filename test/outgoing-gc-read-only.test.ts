import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { buildApp } from '../src/app.ts';
import { loadContract } from '../src/platform/contract/contract.ts';
import { fixedNow } from '../src/platform/time/now.ts';
import { acceptRequest } from '../src/requests/commands/accept-request.ts';
import { createRequest } from '../src/requests/commands/create-request.ts';
import { editRequestInTriage } from '../src/requests/commands/edit-request-in-triage.ts';
import { rejectRequest } from '../src/requests/commands/reject-request.ts';
import { appointGc } from '../src/users/commands/appoint-gc.ts';
import { testActor } from './support/actors.ts';
import { useTestDeps } from './support/deps.ts';
import { NOT_BUILT } from './support/operations.ts';
import { addRequester, addUser, makeTenant, TEST_PASSWORD } from './support/tenant.ts';

/**
 * FR-8.9, FR-R11: the outgoing GC (here Huda, the GC the tenant just replaced) reads the whole
 * tenant for one month and changes nothing except as the requester of a request she filed.
 * The tenant is full (a request in triage, an investigation, one accepted with a thread message,
 * an internal note, and a file, and one Huda filed herself as GC), so a refusal means "refused",
 * not "nothing there"; Khalid, the new GC, reads the same data as the control.
 *
 * The walk starts from the contract: every operation, planned ones too, must be in exactly one
 * list below, so a new operation fails `every contract operation is classified` until a person
 * decides which side it is on.
 *
 * Mutation (guard: the role table in src/core/permissions.ts): adding 'request.work' to
 * `outgoing_gc` turns the command cases red (see docs/phases/phase-9.md, "Mutation checks").
 */
const t = useTestDeps();
const contract = loadContract();

/** Reads of a request, or of a list of requests: Huda gets an answer until `ends_at`. */
const REQUEST_READS = [
  'listRequests',
  'getRequest',
  'getRequestHistory',
  'listMessages',
  'downloadAttachment',
];

/**
 * Commands on a request with its ID in the path: 403 or 404 on a request Huda did not file.
 * `deleteRequest` runs against a rejected request: the state is judged before the permission, so an
 * open one would answer 409 and hide a missing `request.delete`.
 */
const REQUEST_COMMANDS = [
  'acceptRequest',
  'rejectRequest',
  'editRequestInTriage',
  'reassignRequest',
  'moveRequestStage',
  'approveRequest',
  'sendBackRequest',
  'closeRequest',
  'withdrawRequest',
  'startCourtWait',
  'endCourtWait',
  'postMessage',
  'deleteRequest',
  'changeRequester',
];

/**
 * The request each command runs against, planted in the state where the command is otherwise
 * valid. Refusals run 404, 409, 403 (accept-request.ts), so a request in the wrong state answers
 * 409 before the permission is read and a missing permission would hide behind it.
 */
const TARGET: Record<string, 'triage' | 'open' | 'approval' | 'court' | 'waiting' | 'closed'> = {
  acceptRequest: 'triage',
  rejectRequest: 'triage',
  editRequestInTriage: 'triage',
  reassignRequest: 'open',
  moveRequestStage: 'open',
  approveRequest: 'approval',
  sendBackRequest: 'approval',
  closeRequest: 'open',
  withdrawRequest: 'open',
  startCourtWait: 'court',
  endCourtWait: 'waiting',
  postMessage: 'open',
  deleteRequest: 'closed',
  changeRequester: 'open',
};

/** Commands with no request ID in the path, that Huda's permissions do not cover: all 403. */
const NO_ID_REFUSED: Record<string, string> = {
  lookupRequester: '/requesters/lookup?email=a@b.sa',
  getOversight: '/oversight',
  // Built in T13: 403 for her whether or not she holds `roles.manage_admin` (Q11), and the call
  // is made so a later change that lets her end her own month turns this test red.
  endOutgoingGc: '/outgoing-gc/end',
  // Built in T16: `privacy.erasure` is the GC's alone, and her role table lacks it.
  listErasureRequests: '/erasure-requests',
  decideErasureRequest: '/erasure-requests',
};

/** Not called, each with the reason it is no read or command on a request. */
const OUT_OF_SCOPE: Record<string, string> = {
  createRequest:
    'files a new request as its requester: she keeps `requester` (design.md section 5), tested below',
  // Before login: no session, so no role.
  ...Object.fromEntries(
    [
      'signup',
      'acceptInvite',
      'verifyEmail',
      'resendVerification',
      'login',
      'logout',
      'requestPasswordReset',
      'confirmPasswordReset',
    ].map((id) => [id, 'auth: no request data, no role in play']),
  ),
  ...Object.fromEntries(
    ['getMe', 'updateMe', 'listServiceTypes'].map((id) => [id, 'the caller or a catalogue']),
  ),
  getTenantExport:
    'the export of an ended tenant, for the GC only (`tenant.export`); no request is read here',
  uploadAttachment: 'an unlinked upload by the caller; reaches no request until a message links it',
  listNotifications: "the caller's own notifications, never another person's",
  markNotificationRead: "the caller's own notification",
  // Tenant setup and people: refused by a permission Huda does not hold (no data about a request).
  // Q14: the one setup operation that touches her; the rule and its proof are named here.
  grantRole:
    'refuses 403 handler and section_manager to a live outgoing GC (Q14); grant-role.test.ts "outgoing GC"',
  ...Object.fromEntries(
    [
      'listEmailDomains',
      'addEmailDomain',
      'removeEmailDomain',
      'getCalendar',
      'updateCalendar',
      'listCalendarDays',
      'addCalendarDay',
      'updateCalendarDay',
      'removeCalendarDay',
      'changeCalendarDayYear',
      'resetCalendarDayYear',
      'listCalendarSuggestions',
      'acceptCalendarSuggestion',
      'listSlaPolicies',
      'updateSlaPolicy',
      'listSections',
      'createSection',
      'updateSection',
      'deleteSection',
      'listUsers',
      'inviteUser',
      'resendInvitation',
      'getUser',
      'deactivateUser',
      'reactivateUser',
      'removeRole',
      'appointGc',
      'listAuditEvents',
    ].map((id) => [id, 'tenant setup or people: its own permission, no request data']),
  ),
};

/** A valid body per command, so validation never answers before the 403 or 404. */
const BODIES: Record<string, object> = {
  acceptRequest: { handlerId: randomUUID() },
  rejectRequest: { reason: 'No.' },
  editRequestInTriage: {
    serviceType: 'legal_opinion',
    priority: 'normal',
    urgentReason: null,
    subject: 'Changed',
    description: 'Changed by the outgoing GC.',
  },
  reassignRequest: { handlerId: randomUUID() },
  changeRequester: { email: 'someone@elsewhere.sa', name: 'Someone' },
  decideErasureRequest: { userId: randomUUID(), decision: 'refuse', reason: 'No.' },
  moveRequestStage: { toStageKey: 'in_review' },
  sendBackRequest: { reason: 'Back.' },
  closeRequest: { outcome: 'withdrawn' },
  startCourtWait: { nextHearingDate: '2031-01-05' },
  postMessage: { kind: 'thread', body: 'Hello', attachmentIds: [], answersMessageId: null },
  createRequest: {
    serviceType: 'legal_opinion',
    priority: 'normal',
    urgentReason: null,
    subject: 'Filed by the outgoing GC',
    description: 'She may not file new ones.',
    attachmentIds: [],
    onBehalfOf: null,
    acceptNow: null,
  },
};

const NOTE = `INTERNAL-NOTE-${randomUUID()}`;
let app: ReturnType<typeof buildApp>;
let lateApp: ReturnType<typeof buildApp>; // the same API, its clock past Huda's `ends_at`
let hudaCookie: string;
let hudaLateCookie: string;
let khalidCookie: string;
let foreignIds: string[]; // every request Huda did not file
let byLabel: Record<string, string>; // the planted request of each TARGET
let investigationId: string;
let ownId: string; // the request Huda filed herself
let attachmentId: string;
let noteRequestId: string;

async function call(a: typeof app, method: string, path: string, cookie: string, json?: object) {
  const res = await a.inject({
    method: method as 'GET',
    url: `/api${path}`,
    headers: {
      origin: t.deps.config.APP_BASE_URL,
      cookie,
      ...(json ? { 'content-type': 'application/json' } : {}),
    },
    ...(json ? { payload: JSON.stringify(json) } : {}),
  });
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
}

async function login(a: typeof app, email: string): Promise<string> {
  const res = await a.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: TEST_PASSWORD },
    headers: { origin: t.deps.config.APP_BASE_URL },
  });
  const cookie = res.cookies[0];
  if (res.statusCode !== 200 || !cookie) throw new Error(`Login as ${email}: ${res.statusCode}`);
  return `${cookie.name}=${cookie.value}`;
}

const queues: string[] = parse(
  readFileSync(new URL('../contracts/openapi.yaml', import.meta.url), 'utf8'),
).components.schemas.RequestQueue.enum;

const pathFor = (operationId: string, id: string) =>
  contract.operation(operationId).path.replace('{id}', id);

/** The one queue that lists what the caller may approve, so reading everything does not open it. */
const APPROVAL_QUEUE = 'awaiting_my_approval';

/** Every request ID in every queue but the approval one, as this cookie reads them. */
async function idsInQueues(a: typeof app, cookie: string): Promise<Set<string>> {
  const seen = new Set<string>();
  const readable = queues.filter((q) => q !== APPROVAL_QUEUE);
  for (const url of ['/requests', ...readable.map((q) => `/requests?queue=${q}`)]) {
    const res = await call(a, 'GET', url, cookie);
    expect(res.status, url).toBe(200);
    for (const item of res.body.items) seen.add(item.id);
  }
  return seen;
}

beforeAll(async () => {
  app = buildApp(t.deps);
  await app.ready();

  const tenant = await makeTenant(t.deps, { domain: `outgoing-${randomUUID()}.sa` });
  const sami = await addRequester(t.deps, tenant, 'Sami');
  const khalid = await addUser(t.deps, tenant, 'Khalid', 'requester');
  const asSami = testActor(tenant.tenantId, sami.id, ['requester']);
  const asGc = testActor(tenant.tenantId, tenant.gc.id, ['gc']);
  const submit = (
    actor: typeof asSami,
    serviceType: 'legal_opinion' | 'investigation',
    s: string,
  ) =>
    createRequest(t.deps, actor, {
      serviceType,
      priority: 'normal',
      urgentReason: null,
      subject: s,
      description: 'Planted for the outgoing GC walk.',
      attachmentIds: [],
      onBehalfOf:
        serviceType === 'investigation'
          ? { email: sami.email, name: sami.name, channel: 'call' }
          : null,
      acceptNow: null,
    });

  const triage = await submit(asSami, 'legal_opinion', 'In triage');
  // Only a legal role may log an investigation (FR-R11): the GC logs it, still the GC.
  const investigation = await submit(asGc, 'investigation', 'An investigation');
  const open = await submit(asSami, 'legal_opinion', 'Open');
  const own = await submit(asGc, 'legal_opinion', 'Filed by Huda herself');
  const rejected = await submit(asSami, 'legal_opinion', 'Rejected');
  await rejectRequest(t.deps, asGc, rejected.id, { reason: 'Out of scope.' });
  const approval = await submit(asSami, 'legal_opinion', 'In approval');
  const court = await submit(asSami, 'legal_opinion', 'Court, not yet waiting');
  const waiting = await submit(asSami, 'legal_opinion', 'Waiting on the court');
  // The type of a court request is confirmed in triage, as for a requester who picked wrongly.
  for (const [id, subject] of [
    [court.id, 'Court, not yet waiting'],
    [waiting.id, 'Waiting on the court'],
  ] as const)
    await editRequestInTriage(t.deps, asGc, id, {
      serviceType: 'litigation_case',
      priority: 'normal',
      urgentReason: null,
      subject,
      description: 'Planted for the outgoing GC walk.',
    });
  for (const request of [open, approval, court, waiting])
    await acceptRequest(t.deps, asGc, request.id, { handlerId: tenant.handlerOne.id });
  await t.deps.db
    .updateTable('requests')
    .set({ stage_key: 'approval' })
    .where('id', '=', approval.id)
    .execute();
  // Huda keeps `requester` through the handover (design.md section 5): the role a user who
  // signed up holds beside `gc`, which the seed's GC lacks.
  await t.deps.db
    .insertInto('role_grants')
    .values({
      tenant_id: tenant.tenantId,
      user_id: tenant.gc.id,
      role: 'requester',
      granted_at: t.deps.now(),
    })
    .execute();
  const file = await t.deps.db
    .insertInto('attachments')
    .values({
      tenant_id: tenant.tenantId,
      uploaded_by: sami.id,
      request_id: open.id,
      filename: 'planted.pdf',
      content_type: 'application/pdf',
      size_bytes: 9,
      storage_key: `attachments/${tenant.tenantId}/${randomUUID()}`,
      uploaded_at: t.deps.now(),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  attachmentId = file.id;
  noteRequestId = open.id;
  const handlerCookie = await login(app, tenant.handlerOne.email);
  const started = await call(
    app,
    'POST',
    `/requests/${waiting.id}/court-wait`,
    handlerCookie,
    BODIES.startCourtWait,
  );
  expect(started.status, JSON.stringify(started.body)).toBe(200);
  for (const kind of ['thread', 'internal_note'] as const) {
    const posted = await call(app, 'POST', `/requests/${open.id}/messages`, handlerCookie, {
      kind,
      body: kind === 'thread' ? 'A thread reply' : NOTE,
      attachmentIds: [],
      answersMessageId: null,
    });
    expect(posted.status, `${kind}: ${JSON.stringify(posted.body)}`).toBe(201);
  }

  // The handover: Huda becomes the outgoing GC, Khalid the GC.
  await appointGc(
    t.deps,
    testActor(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']),
    khalid.id,
  );
  const grant = await t.deps.db
    .selectFrom('role_grants')
    .select(['ends_at'])
    .where('user_id', '=', tenant.gc.id)
    .where('role', '=', 'outgoing_gc')
    .executeTakeFirstOrThrow();
  const endsAt = grant.ends_at as Date;
  expect(endsAt.getTime()).toBeGreaterThan(t.deps.now().getTime());

  foreignIds = [triage.id, investigation.id, open.id, approval.id, court.id, waiting.id];
  byLabel = {
    triage: triage.id,
    open: open.id,
    approval: approval.id,
    court: court.id,
    waiting: waiting.id,
    closed: rejected.id,
  };
  investigationId = investigation.id;
  ownId = own.id;
  lateApp = buildApp({ ...t.deps, now: fixedNow(new Date(endsAt.getTime() + 60_000)) });
  await lateApp.ready();
  hudaCookie = await login(app, tenant.gc.email);
  hudaLateCookie = await login(lateApp, tenant.gc.email);
  khalidCookie = await login(app, khalid.email);
});
afterAll(async () => {
  await app.close();
  await lateApp.close();
});

describe('the walk reads the contract', () => {
  it('every contract operation is classified, in exactly one list', () => {
    const lists = [
      REQUEST_READS,
      REQUEST_COMMANDS,
      Object.keys(NO_ID_REFUSED),
      Object.keys(OUT_OF_SCOPE),
    ];
    const all = contract.operationIds;
    expect(all.length).toBeGreaterThanOrEqual(60);
    expect(all.filter((id) => !lists.some((list) => list.includes(id)))).toEqual([]);
    expect(all.filter((id) => lists.filter((list) => list.includes(id)).length > 1)).toEqual([]);
    // And no list names an operation the contract lost.
    expect(lists.flat().filter((id) => !all.includes(id))).toEqual([]);
  });

  it('runs a case for every built request read and command', () => {
    const built = (ids: string[]) => ids.filter((id) => !NOT_BUILT.has(id));
    expect(built(REQUEST_READS)).toHaveLength(REQUEST_READS.length);
    expect(built(REQUEST_COMMANDS).length).toBeGreaterThanOrEqual(12);
    expect(REQUEST_COMMANDS.filter((id) => !(id in TARGET))).toEqual([]);
    // A built command needs a valid body when its contract says it takes one.
    for (const id of built([...REQUEST_COMMANDS, ...Object.keys(NO_ID_REFUSED)])) {
      if (contract.operation(id).input.body) expect(BODIES[id], `${id} has no body`).toBeDefined();
    }
  });

  it('the data is real: the new GC reads every request and the file', async () => {
    for (const id of [...foreignIds, ownId])
      expect((await call(app, 'GET', `/requests/${id}`, khalidCookie)).status).toBe(200);
    expect(
      (await call(app, 'GET', `/attachments/${attachmentId}/download-link`, khalidCookie)).status,
    ).toBe(200);
  });
});

describe('FR-8.9, FR-R11: before ends_at the outgoing GC reads everything', () => {
  it('getRequest answers on every request, an investigation included, with no action offered', async () => {
    for (const id of foreignIds) {
      const res = await call(app, 'GET', pathFor('getRequest', id), hudaCookie);
      expect(res.status, id).toBe(200);
      expect(res.body.allowedActions, id).toEqual([]);
    }
    expect(investigationId).toBeDefined();
  });

  it('getRequestHistory and listMessages answer, and the thread holds the internal note', async () => {
    for (const id of foreignIds) {
      expect((await call(app, 'GET', pathFor('getRequestHistory', id), hudaCookie)).status).toBe(
        200,
      );
      expect((await call(app, 'GET', pathFor('listMessages', id), hudaCookie)).status).toBe(200);
    }
    const thread = await call(app, 'GET', pathFor('listMessages', noteRequestId), hudaCookie);
    expect(JSON.stringify(thread.body)).toContain(NOTE);
  });

  it('downloadAttachment answers on a file of a request she did not file', async () => {
    const res = await call(app, 'GET', pathFor('downloadAttachment', attachmentId), hudaCookie);
    expect(res.status).toBe(200);
  });

  it('listRequests lists every request in the tenant through the queues', async () => {
    const seen = await idsInQueues(app, hudaCookie);
    for (const id of [...foreignIds, ownId]) expect(seen.has(id), id).toBe(true);
    const filtered = await call(app, 'GET', '/requests?serviceType=investigation', hudaCookie);
    expect(filtered.body.items.map((i: { id: string }) => i.id)).toContain(investigationId);
  });

  it('listRequests refuses her the approval queue, which the new GC reads', async () => {
    const url = `/requests?queue=${APPROVAL_QUEUE}`;
    const forKhalid = await call(app, 'GET', url, khalidCookie);
    expect(forKhalid.status).toBe(200);
    expect(forKhalid.body.items.map((i: { id: string }) => i.id)).toEqual([byLabel.approval]);

    const forHuda = await call(app, 'GET', url, hudaCookie);
    expect(forHuda.status).toBe(403);
    expect(forHuda.body.code).toBe('forbidden');
  });
});

describe('FR-8.9: the outgoing GC changes nothing on a request she did not file', () => {
  const commands = REQUEST_COMMANDS.filter((id) => !NOT_BUILT.has(id));
  for (const [label, getApp, getCookie] of [
    ['before ends_at', () => app, () => hudaCookie],
    ['after ends_at', () => lateApp, () => hudaLateCookie],
  ] as const) {
    for (const operationId of commands) {
      it(`${operationId} is refused ${label}`, async () => {
        const { method, input } = contract.operation(operationId);
        const body = input.body ? BODIES[operationId] : undefined;
        const id = byLabel[TARGET[operationId] as string] as string;
        const res = await call(getApp(), method, pathFor(operationId, id), getCookie(), body);
        expect([403, 404], `${operationId} ${id}: ${res.status}`).toContain(res.status);
      });
    }
  }

  for (const [operationId, url] of Object.entries(NO_ID_REFUSED)) {
    it(`${operationId} is 403 for her`, async () => {
      const { method, input } = contract.operation(operationId);
      const res = await call(
        app,
        method,
        url,
        hudaCookie,
        input.body ? BODIES[operationId] : undefined,
      );
      expect(res.status).toBe(403);
    });
  }

  it('changes nothing: every request is as it was', async () => {
    const khalid = await call(app, 'GET', pathFor('getRequest', noteRequestId), khalidCookie);
    expect(khalid.body.state).toBe('open');
    const count = await t.deps.db
      .selectFrom('requests')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .executeTakeFirstOrThrow();
    // The foreign requests, her own, and the rejected one the delete is aimed at.
    expect(Number(count.n)).toBe(foreignIds.length + 2);
    const states = await t.deps.db
      .selectFrom('requests')
      .select(['id', 'state', 'stage_key'])
      .execute();
    expect(states.find((r) => r.id === byLabel.triage)?.state).toBe('waiting_triage');
    expect(states.find((r) => r.id === byLabel.waiting)?.state).toBe('open');
    expect(states.find((r) => r.id === byLabel.closed)?.state).toBe('rejected');
  });
});

describe('a request she filed herself: she acts as its requester', () => {
  it('reads it, is offered only the requester actions, and cannot run a legal command', async () => {
    const res = await call(app, 'GET', pathFor('getRequest', ownId), hudaCookie);
    expect(res.status).toBe(200);
    expect(res.body.allowedActions).toEqual(['withdraw', 'post_message']);
    for (const operationId of REQUEST_COMMANDS.filter(
      // Her request waits in triage, the state of the triage commands; the others would 409.
      (id) => !NOT_BUILT.has(id) && TARGET[id] === 'triage',
    )) {
      const { method, input } = contract.operation(operationId);
      const refused = await call(
        app,
        method,
        pathFor(operationId, ownId),
        hudaCookie,
        input.body ? BODIES[operationId] : undefined,
      );
      expect([403, 404], `${operationId}: ${refused.status}`).toContain(refused.status);
    }
  });

  it('still reads it after ends_at, as its requester, while the rest is 404', async () => {
    expect((await call(lateApp, 'GET', pathFor('getRequest', ownId), hudaLateCookie)).status).toBe(
      200,
    );
  });

  it('files a new request as a requester, since she keeps `requester`', async () => {
    const res = await call(app, 'POST', '/requests', hudaCookie, BODIES.createRequest);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  });

  it('withdraws it as its requester', async () => {
    const res = await call(app, 'POST', pathFor('withdrawRequest', ownId), hudaCookie);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });
});

describe('after ends_at every read of a request she did not file is 404', () => {
  for (const operationId of REQUEST_READS.filter((id) => id !== 'listRequests')) {
    it(`${operationId} is 404`, async () => {
      const ids = operationId === 'downloadAttachment' ? [attachmentId] : foreignIds;
      for (const id of ids) {
        const res = await call(lateApp, 'GET', pathFor(operationId, id), hudaLateCookie);
        expect(res.status, `${operationId} ${id}`).toBe(404);
        expect(res.body.code).toBe('not_found');
      }
    });
  }

  it('listRequests: legal queues are 403 and mine holds only what she filed', async () => {
    for (const queue of queues.filter((q) => q !== 'mine')) {
      const res = await call(lateApp, 'GET', `/requests?queue=${queue}`, hudaLateCookie);
      expect(res.status, queue).toBe(403);
    }
    for (const url of ['/requests', '/requests?queue=mine']) {
      const res = await call(lateApp, 'GET', url, hudaLateCookie);
      expect(res.status, url).toBe(200);
      const ids = res.body.items.map((i: { id: string }) => i.id);
      for (const id of foreignIds) expect(ids, url).not.toContain(id);
      expect(ids, url).toContain(ownId);
    }
  });
});
