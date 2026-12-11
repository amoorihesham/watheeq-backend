import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { buildApp } from '../src/app.ts';
import { loadContract } from '../src/platform/contract/contract.ts';
import { acceptRequest } from '../src/requests/commands/accept-request.ts';
import { createRequest } from '../src/requests/commands/create-request.ts';
import { rejectRequest } from '../src/requests/commands/reject-request.ts';
import { withdrawRequest } from '../src/requests/commands/withdraw-request.ts';
import { testActor } from './support/actors.ts';
import { useTestDeps } from './support/deps.ts';
import { builtOperations } from './support/operations.ts';
import { addRequester, makeTenant, TEST_PASSWORD } from './support/tenant.ts';

/**
 * FR-R4, FR-R5, FR-R11: an IT-Admin and a Tenant-Admin holding no other role never reach a
 * request. The tenant is full (a request of each state and an investigation, one with a
 * message and a linked file), so an empty or refused answer means "refused", not "nothing
 * there"; the GC reads the same tenant as the control that the data is real.
 *
 * The walk starts from the contract: a built operation tagged as a request operation is
 * checked automatically, and one this file cannot classify or send a body for fails the run.
 *
 * Mutation (guard: the role table in src/core/permissions.ts): adding 'request.read_all' to
 * `tenant_admin` turns 17 cases red on their assertions (the Tenant-Admin gets 200, 403, or 409
 * where 404 is required, and sees 6 requests in the queues). The three cases answering 403 for a
 * reason of their own (createRequest, lookupRequester, getOversight) stay green, as they should.
 */
const t = useTestDeps();
let app: ReturnType<typeof buildApp>;

type Admin = { label: string; cookie: string };
let admins: Admin[];
let gcCookie: string;
let requestIds: string[];
let investigationId: string;
let attachmentId: string;

const contract = loadContract();
/**
 * Every tag a built operation can carry, classified: true when its operations read or change a
 * request. A tag missing here throws below, so a request operation under a new tag is never
 * skipped silently; a person decides which side it is on.
 */
const TAG_TOUCHES_REQUESTS: Record<string, boolean> = {
  requests: true,
  triage: true,
  work: true,
  messages: true,
  oversight: true,
  auth: false,
  me: false,
  'service-types': false,
  attachments: false, // except downloadAttachment, below
  notifications: false,
  organization: false,
  'legal-team': false,
  users: false,
  privacy: false,
};
/** Operations whose tag says "no" but which reach a request: a request's file. */
const REQUEST_OPERATIONS_UNDER_OTHER_TAGS = new Set(['downloadAttachment']);

/** The tag of every operation, read from the contract file (the loaded contract keeps none). */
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

/** Built operations that read or change a request: by tag, plus the file link of a request. */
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

/** Operations with no request ID in the path: how each is refused for an admin. */
const NO_ID_REFUSAL: Record<string, 'queues' | 403> = {
  listRequests: 'queues',
  createRequest: 403,
  lookupRequester: 403,
  getOversight: 403,
};

/** A valid body per operation that takes one, so validation never answers before the 404. */
const BODIES: Record<string, object> = {
  createRequest: {
    serviceType: 'legal_opinion',
    priority: 'normal',
    urgentReason: null,
    subject: 'Submitted by an admin',
    description: 'An admin may not submit.',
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
    description: 'Changed by an admin.',
  },
  reassignRequest: { handlerId: randomUUID() },
  moveRequestStage: { toStageKey: 'in_review' },
  sendBackRequest: { reason: 'Back.' },
  closeRequest: { outcome: 'withdrawn' },
  startCourtWait: { nextHearingDate: '2031-01-05' },
  postMessage: {
    kind: 'thread',
    body: 'Hello',
    attachmentIds: [],
    answersMessageId: null,
  },
};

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

const newRequest = (
  actor: ReturnType<typeof testActor>,
  serviceType: 'legal_opinion' | 'investigation',
  subject: string,
  onBehalfOf: { email: string; name: string; channel: 'call' } | null = null,
) =>
  createRequest(t.deps, actor, {
    serviceType,
    priority: 'normal',
    urgentReason: null,
    subject,
    description: 'Planted for the admin walk.',
    attachmentIds: [],
    onBehalfOf,
    acceptNow: null,
  });

beforeAll(async () => {
  app = buildApp(t.deps);
  await app.ready();

  const tenant = await makeTenant(t.deps, { domain: `admins-${randomUUID()}.sa` });
  const itAdmin = tenant.itAdmin;
  const requester = await addRequester(t.deps, tenant, 'Planted');
  const asRequester = testActor(tenant.tenantId, requester.id, ['requester']);
  const asGc = testActor(tenant.tenantId, tenant.gc.id, ['gc']);

  const triage = await newRequest(asRequester, 'legal_opinion', 'In triage');
  // Only a legal role may log an investigation (FR-R11), so the GC logs it for the requester.
  const investigation = await newRequest(asGc, 'investigation', 'An investigation', {
    email: requester.email,
    name: requester.name,
    channel: 'call',
  });
  const open = await newRequest(asRequester, 'legal_opinion', 'Open');
  const closed = await newRequest(asRequester, 'legal_opinion', 'Closed');
  const withdrawn = await newRequest(asRequester, 'legal_opinion', 'Withdrawn');
  const rejected = await newRequest(asRequester, 'legal_opinion', 'Rejected');

  await acceptRequest(t.deps, asGc, open.id, { handlerId: tenant.handlerOne.id });
  await acceptRequest(t.deps, asGc, closed.id, { handlerId: tenant.handlerOne.id });
  await t.deps.db
    .updateTable('requests')
    .set({ state: 'closed', stage_key: 'closed', outcome: 'completed', closed_at: t.deps.now() })
    .where('id', '=', closed.id)
    .execute();
  await withdrawRequest(t.deps, asRequester, withdrawn.id);
  await rejectRequest(t.deps, asGc, rejected.id, { reason: 'Out of scope.' });

  const file = await t.deps.db
    .insertInto('attachments')
    .values({
      tenant_id: tenant.tenantId,
      uploaded_by: requester.id,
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

  requestIds = [triage, investigation, open, closed, withdrawn, rejected].map((r) => r.id);
  investigationId = investigation.id;
  gcCookie = await login(tenant.gc.email);
  const message = await call('POST', `/requests/${open.id}/messages`, gcCookie, BODIES.postMessage);
  expect(message.status).toBe(201);

  // "Holding no other role": the grants are checked, not assumed.
  for (const user of [itAdmin, tenant.tenantAdmin]) {
    const roles = await t.deps.db
      .selectFrom('role_grants')
      .select('role')
      .where('user_id', '=', user.id)
      .execute();
    expect(roles).toHaveLength(1);
  }
  admins = [
    { label: 'IT-Admin', cookie: await login(itAdmin.email) },
    { label: 'Tenant-Admin', cookie: await login(tenant.tenantAdmin.email) },
  ];
});
afterAll(() => app.close());

const pathFor = (operationId: string, id: string) =>
  contract.operation(operationId).path.replace('{id}', id);

describe('the walk reads the contract', () => {
  it('finds the request operations it is about to check', () => {
    // Real input: a walk over an empty list would pass without checking anything.
    expect(requestOperations).toEqual(
      expect.arrayContaining(['listRequests', 'getRequest', 'postMessage', 'getOversight']),
    );
    expect(requestOperations.length).toBeGreaterThanOrEqual(20);
  });

  it('proves the planted data is real: the GC reads every request and the file', async () => {
    for (const id of requestIds)
      expect((await call('GET', `/requests/${id}`, gcCookie)).status).toBe(200);
    const link = await call('GET', `/attachments/${attachmentId}/download-link`, gcCookie);
    expect(link.status).toBe(200);
    const queues = await Promise.all(
      ['triage', 'open', 'closed', 'rejected'].map((q) =>
        call('GET', `/requests?queue=${q}`, gcCookie),
      ),
    );
    expect(queues.map((q) => q.body.items.length > 0)).toEqual([true, true, true, true]);
  });
});

describe('FR-R4, FR-R5, FR-R11: an admin with no other role reaches no request', () => {
  // `listRequests` has its own test below, which walks every queue.
  for (const operationId of requestOperations.filter((id) => NO_ID_REFUSAL[id] !== 'queues')) {
    it(`${operationId} refuses both admins`, async () => {
      const { method, path, input } = contract.operation(operationId);
      const refusal = NO_ID_REFUSAL[operationId];

      const body = input.body ? BODIES[operationId] : undefined;
      if (input.body && !body) throw new Error(`${operationId} takes a body and has none here`);

      for (const admin of admins) {
        if (refusal) {
          const url = path === '/requesters/lookup' ? '/requesters/lookup?email=a@b.sa' : path;
          const res = await call(method, url, admin.cookie, body);
          expect(res.status, `${admin.label} ${operationId}`).toBe(refusal);
          continue;
        }
        if (!path.includes('{id}')) {
          throw new Error(`${operationId} is a request operation with no known admin refusal`);
        }
        const ids = operationId === 'downloadAttachment' ? [attachmentId] : requestIds;
        for (const id of ids) {
          const res = await call(method, pathFor(operationId, id), admin.cookie, body);
          expect(res.status, `${admin.label} ${operationId} ${id}`).toBe(404);
          expect(res.body.code).toBe('not_found');
        }
      }
    });
  }

  it('lists no request in any queue, in any filter, and counts none', async () => {
    const queues: string[] = parse(
      readFileSync(new URL('../contracts/openapi.yaml', import.meta.url), 'utf8'),
    ).components.schemas.RequestQueue.enum;
    expect(queues.length).toBeGreaterThanOrEqual(10);

    const urls = [
      '/requests',
      ...queues.map((q) => `/requests?queue=${q}`),
      '/requests?serviceType=investigation',
      `/requests?handlerId=${randomUUID()}`,
    ];
    for (const admin of admins) {
      for (const url of urls) {
        const res = await call('GET', url, admin.cookie);
        const seen = res.status === 200 ? res.body.items : [];
        expect([200, 403], `${admin.label} ${url}`).toContain(res.status);
        expect(seen, `${admin.label} ${url}`).toEqual([]);
      }
      const unread = await call('GET', '/notifications', admin.cookie);
      expect(JSON.stringify(unread.body)).not.toContain(investigationId);
    }
  });
});
