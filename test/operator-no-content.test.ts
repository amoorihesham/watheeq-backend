import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { insertAttachment } from '../src/attachments/queries.ts';
import { deleteTenantData } from '../src/organization/commands/delete-tenant-data.ts';
import { loadContract } from '../src/platform/contract/contract.ts';
import { acceptRequest } from '../src/requests/commands/accept-request.ts';
import { createRequest } from '../src/requests/commands/create-request.ts';
import { editRequestInTriage } from '../src/requests/commands/edit-request-in-triage.ts';
import { postMessage } from '../src/requests/commands/post-message.ts';
import { rejectRequest } from '../src/requests/commands/reject-request.ts';
import { testActor } from './support/actors.ts';
import { DEMO_INSTANT, liveDay, useTestDeps } from './support/deps.ts';
import {
  addActiveOperator,
  addOperatorWithLink,
  authenticatorCode,
  secretOfUri,
} from './support/operators.ts';
import { addRequester, makeTenant, TEST_PASSWORD } from './support/tenant.ts';
import { deletionDay, endDateOnDay, setEndsOn } from './support/tenant-lifecycle.ts';

/**
 * FR-O0.2, NFR-O2: no operator reply carries request content. A full tenant is seeded so that
 * every place request text can live holds one token, then an Owner calls every operation
 * of `operator.yaml` once, in an order that keeps the walk going. Every reply (body and headers),
 * every row the walk wrote to the operator record, the tenant audit record, and both email
 * outboxes is searched for the token (case-insensitive, so a truncated or recased copy is caught).
 * Rendered emails are not checked, only the outbox rows that hold their template data: the sweep
 * renders them from those rows alone, so a row without content cannot yield a mail with content.
 * Each call must succeed, so a refusal cannot hide a leak.
 *
 * Places the token is seeded (the free-text columns of the request tables):
 * - requests.requested_subject, requested_description, requested_urgent_reason (the first
 *   submission) and confirmed_subject, confirmed_description, confirmed_urgent_reason (after a
 *   triage edit); the request reference and state are not text a requester writes;
 * - requests.rejection_reason (a rejected request);
 * - messages.body of a thread message, an internal note, and a question;
 * - attachments.filename of a file on the internal note.
 * Not seeded: send_back_*_stage_key (stage keys, not free text), escalations, clock_pauses,
 * requester_lookups and invitations (no free-text column).
 *
 * The list holds a tombstone made by the real deletion run from a tenant seeded the same way.
 *
 * Mutation (guard: the Tenant reply of `getTenant`): putting the request subject, whole, cut to its
 * first 20 characters, or upper-cased, in the reply `name` fails the "getTenant > no reply holds
 * request content" test (1 of 42 each). Skipping the triage edit fails the seeded-column check of
 * requests.confirmed_subject in `beforeAll`.
 */
const t = useTestDeps();
const contract = loadContract('operator');
// Every seeded value starts with this token; hex digits survive URL encoding, and the match ignores case.
const TOKEN = randomUUID().slice(0, 8);

type Reply = { status: number; text: string; headers: string };
const replies = new Map<string, Reply>();
const calledOrder: string[] = [];
let app: ReturnType<typeof buildApp>;
const written = { events: '', outbox: '', operatorOutbox: '', audit: '' };

const liveOperations = contract.operationIds.filter((id) => !contract.operation(id).planned);

type Rows = { id: string }[];
async function snapshot() {
  const all = async (
    table: 'operator_events' | 'operator_outbox_emails' | 'outbox_emails' | 'audit_events',
  ) => (await t.deps.db.selectFrom(table).selectAll().execute()) as unknown as Rows;
  return {
    events: await all('operator_events'),
    operatorOutbox: await all('operator_outbox_emails'),
    outbox: await all('outbox_emails'),
    audit: await all('audit_events'),
  };
}
const newRows = (before: Rows, after: Rows) => {
  const seen = new Set(before.map((r) => r.id));
  return after.filter((r) => !seen.has(r.id));
};

function send(
  operationId: string,
  options: { path: string; payload?: object; cookie?: string; query?: string },
) {
  const op = contract.operation(operationId);
  const headers: Record<string, string> = { host: 'ops.localhost' };
  if (op.method !== 'GET') headers.origin = t.deps.config.OPERATOR_APP_BASE_URL;
  if (options.cookie) headers.cookie = options.cookie;
  return app
    .inject({
      method: op.method as 'GET' | 'POST' | 'PUT',
      url: `/op${options.path}${options.query ?? ''}`,
      headers,
      ...(options.payload ? { payload: options.payload } : {}),
    })
    .then((res) => {
      calledOrder.push(operationId);
      replies.set(operationId, {
        status: res.statusCode,
        text: res.body,
        headers: JSON.stringify(res.headers),
      });
      return res;
    });
}

async function seedTenant() {
  const tenant = await makeTenant(t.deps, { domain: `content-${randomUUID()}.sa` });
  const requester = await addRequester(t.deps, tenant, 'Marked');
  const asRequester = testActor(tenant.tenantId, requester.id, ['requester']);
  const asGc = testActor(tenant.tenantId, tenant.gc.id, ['gc']);
  const asHandler = testActor(tenant.tenantId, tenant.handlerOne.id, ['handler']);
  const submit = (actor: typeof asRequester, subject: string) =>
    createRequest(t.deps, actor, {
      serviceType: 'legal_opinion',
      priority: 'urgent',
      urgentReason: `${TOKEN} urgent reason`,
      subject,
      description: `${TOKEN} description`,
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    });

  const open = await submit(asRequester, `${TOKEN} subject open`);
  await editRequestInTriage(t.deps, asGc, open.id, {
    serviceType: 'legal_opinion',
    priority: 'urgent',
    urgentReason: `${TOKEN} confirmed urgent reason`,
    subject: `${TOKEN} confirmed subject`,
    description: `${TOKEN} confirmed description`,
  });
  await acceptRequest(t.deps, asGc, open.id, { handlerId: tenant.handlerOne.id });
  await postMessage(t.deps, asHandler, open.id, {
    kind: 'thread',
    body: `${TOKEN} thread message`,
    attachmentIds: [],
    answersMessageId: null,
  });
  const file = await insertAttachment(t.deps.db, {
    tenantId: tenant.tenantId,
    uploadedBy: tenant.handlerOne.id,
    filename: `${TOKEN}.pdf`,
    contentType: 'application/pdf',
    sizeBytes: 12,
    storageKey: randomUUID(),
    uploadedAt: t.deps.now(),
  });
  await postMessage(t.deps, asHandler, open.id, {
    kind: 'internal_note',
    body: `${TOKEN} internal note`,
    attachmentIds: [file.id],
    answersMessageId: null,
  });
  await postMessage(t.deps, asHandler, open.id, {
    kind: 'question',
    body: `${TOKEN} question`,
    attachmentIds: [],
    answersMessageId: null,
  });
  const rejected = await submit(asRequester, `${TOKEN} subject rejected`);
  await rejectRequest(t.deps, asGc, rejected.id, { reason: `${TOKEN} rejection reason` });
  return tenant;
}

const holdsToken = (text: string) => text.toLowerCase().includes(TOKEN);

const body = (res: { body: string }) => JSON.parse(res.body || '{}') as Record<string, unknown>;

beforeAll(async () => {
  app = buildApp(t.deps);
  await app.ready();
  const tenant = await seedTenant();
  // A tenant with the same content, deleted by the real run, so the list holds a tombstone.
  const gone = await seedTenant();
  const today = (await liveDay(t.deps.db)).date;
  await setEndsOn(t.ownerDb, gone.tenantId, endDateOnDay(today, deletionDay));
  await deleteTenantData(t.deps, gone.tenantId, { backupRetentionDays: 25 });

  // Proves the token is in every seeded column, so a clean reply means "not sent", not "not there".
  const requestColumns = [
    'requested_subject',
    'requested_description',
    'requested_urgent_reason',
    'confirmed_subject',
    'confirmed_description',
    'confirmed_urgent_reason',
    'rejection_reason',
  ] as const;
  const requestRows = await t.deps.db
    .selectFrom('requests')
    .select([...requestColumns])
    .where('tenant_id', '=', tenant.tenantId)
    .execute();
  // A request starts with confirmed_* copied from requested_*, so only the triage edit puts
  // "confirmed" in them; the check fails if that step is skipped.
  for (const column of requestColumns) {
    const seeded = column.startsWith('confirmed_') ? `${TOKEN} confirmed` : TOKEN;
    expect(
      requestRows.some((row) => (row[column] ?? '').toLowerCase().includes(seeded)),
      `requests.${column} holds the token`,
    ).toBe(true);
  }
  const messageRows = await t.deps.db
    .selectFrom('messages')
    .select(['kind', 'body'])
    .where('tenant_id', '=', tenant.tenantId)
    .execute();
  for (const kind of ['thread', 'internal_note', 'question']) {
    expect(
      messageRows.some((row) => row.kind === kind && holdsToken(row.body ?? '')),
      `messages.body of a ${kind} holds the token`,
    ).toBe(true);
  }
  const attachmentRows = await t.deps.db
    .selectFrom('attachments')
    .select('filename')
    .where('tenant_id', '=', tenant.tenantId)
    .execute();
  expect(
    attachmentRows.some((row) => holdsToken(row.filename)),
    'attachments.filename holds the token',
  ).toBe(true);

  const before = await snapshot();
  const owner = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
  const second = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });
  const third = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });

  const login = await send('operatorLogin', {
    path: '/auth/login',
    payload: {
      email: owner.email,
      password: TEST_PASSWORD,
      code: authenticatorCode(owner.secret, DEMO_INSTANT),
    },
  });
  const session = login.cookies.find((c) => c.name === 'watheeq_ops_session')?.value ?? '';
  const cookie = `watheeq_ops_session=${session}`;

  const link = await addOperatorWithLink(t.deps.db, { purpose: 'enrol', at: DEMO_INSTANT });
  const started = await send('startOperatorEnrolment', {
    path: '/auth/enrol/start',
    payload: { token: link.token },
  });
  await send('finishOperatorEnrolment', {
    path: '/auth/enrol/finish',
    payload: {
      token: link.token,
      password: 'a-brand-new-passphrase',
      code: authenticatorCode(secretOfUri(String(body(started).otpauthUri)), DEMO_INSTANT),
    },
  });

  await send('getOperatorMe', { path: '/me', cookie });
  await send('listOperators', { path: '/operators', cookie });
  await send('inviteOperator', {
    path: '/operators',
    cookie,
    payload: { email: `invited-${randomUUID()}@watheeq.sa`, name: 'Nora', role: 'support' },
  });
  await send('changeOperatorRole', {
    path: `/operators/${second.operatorId}/change-role`,
    cookie,
    payload: { role: 'billing' },
  });
  await send('resetOperatorFactor', {
    path: `/operators/${second.operatorId}/reset-factor`,
    cookie,
  });
  await send('deactivateOperator', {
    path: `/operators/${third.operatorId}/deactivate`,
    cookie,
  });

  const created = await send('createTenant', {
    path: '/tenants',
    cookie,
    payload: {
      name: 'Walk Tenant',
      adminEmail: `admin-${randomUUID()}@walk.sa`,
      adminName: 'Layla',
      domain: null,
    },
  });
  const createdId = String(body(created).id);
  await send('listTenants', { path: '/tenants', cookie });
  await send('getTenant', { path: `/tenants/${tenant.tenantId}`, cookie });
  // The deleted tenant, so the list has a record to search.
  await send('listTenantDeletionRuns', { path: `/tenants/${gone.tenantId}/deletion-runs`, cookie });
  await send('renameTenant', {
    path: `/tenants/${tenant.tenantId}/rename`,
    cookie,
    payload: { name: 'Renamed By Walk' },
  });
  await send('resendTenantAdminInvite', {
    path: `/tenants/${createdId}/admin-invite/resend`,
    cookie,
  });
  await send('changeTenantAdminInvite', {
    path: `/tenants/${createdId}/admin-invite/change`,
    cookie,
    payload: { adminEmail: `moved-${randomUUID()}@walk.sa` },
  });
  await send('suspendTenant', { path: `/tenants/${tenant.tenantId}/suspend`, cookie });
  await send('resumeTenant', { path: `/tenants/${tenant.tenantId}/resume`, cookie });
  await send('setTenantContacts', {
    path: `/tenants/${tenant.tenantId}/contacts`,
    cookie,
    payload: {
      contacts: [
        { name: 'Alpha Example', email: `alpha-${randomUUID()}@customer.example`, locale: 'en' },
      ],
    },
  });
  await send('setTenantEndDate', {
    path: `/tenants/${tenant.tenantId}/end`,
    cookie,
    payload: { endsOn: '2027-03-31' },
  });
  await send('cancelTenantEnd', { path: `/tenants/${tenant.tenantId}/end/cancel`, cookie });
  await send('listOperatorEvents', { path: '/operator-events', cookie });
  await send('operatorLogout', { path: '/auth/logout', cookie });

  const after = await snapshot();
  written.events = JSON.stringify(newRows(before.events, after.events));
  written.operatorOutbox = JSON.stringify(newRows(before.operatorOutbox, after.operatorOutbox));
  written.outbox = JSON.stringify(newRows(before.outbox, after.outbox));
  written.audit = JSON.stringify(newRows(before.audit, after.audit));
});
afterAll(() => app.close());

describe('the walk covers the contract', () => {
  it('calls every live operation, and no operation is still planned', () => {
    expect(contract.operationIds.filter((id) => contract.operation(id).planned)).toEqual([]);
    expect(liveOperations.length).toBeGreaterThanOrEqual(17);
  });

  it('calls every operation exactly once', () => {
    expect([...calledOrder].sort()).toEqual([...liveOperations].sort());
  });

  it('reads a deletion run list that holds a record', () => {
    const reply = replies.get('listTenantDeletionRuns');
    expect(JSON.parse(reply?.text ?? '{}').items).toHaveLength(1);
  });

  it('is a walk over real data: the token is distinct and matched whatever its case', () => {
    expect(TOKEN).toMatch(/^[0-9a-f]{8}$/);
    expect(holdsToken('plain reply')).toBe(false);
    expect(holdsToken(`x ${TOKEN.toUpperCase()} y`)).toBe(true);
  });
});

describe.each(liveOperations)('%s', (operationId) => {
  it('succeeds', () => {
    const reply = replies.get(operationId);
    expect(reply, `${operationId} was not called`).toBeDefined();
    expect(reply?.status, `${operationId}: ${reply?.text}`).toBeGreaterThanOrEqual(200);
    expect(reply?.status, `${operationId}: ${reply?.text}`).toBeLessThan(300);
  });

  it('no reply holds request content', () => {
    const reply = replies.get(operationId);
    expect(holdsToken(reply?.text ?? ''), `${operationId}: body`).toBe(false);
    expect(holdsToken(reply?.headers ?? ''), `${operationId}: headers`).toBe(false);
  });
});

describe('what the walk wrote', () => {
  it('writes rows to look at', () => {
    expect(JSON.parse(written.events).length).toBeGreaterThanOrEqual(8);
    expect(JSON.parse(written.operatorOutbox).length).toBeGreaterThanOrEqual(1);
    expect(JSON.parse(written.outbox).length).toBeGreaterThanOrEqual(1);
    const actions = (JSON.parse(written.audit) as { action: string }[]).map((r) => r.action);
    expect(actions).toEqual(
      expect.arrayContaining(['tenant.created', 'user.invited', 'tenant.renamed']),
    );
  });

  it('holds request content in no operator event', () => {
    expect(holdsToken(written.events)).toBe(false);
  });

  it('holds request content in no queued operator email', () => {
    expect(holdsToken(written.operatorOutbox)).toBe(false);
  });

  it('holds request content in no queued tenant email', () => {
    expect(holdsToken(written.outbox)).toBe(false);
  });

  it('holds request content in no tenant audit event', () => {
    expect(holdsToken(written.audit)).toBe(false);
  });
});
