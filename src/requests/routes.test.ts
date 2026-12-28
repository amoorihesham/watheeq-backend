import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { useTestDeps } from '../../test/support/deps.ts';
import { addRequester, addUser, makeTenant, TEST_PASSWORD } from '../../test/support/tenant.ts';
import { openSuspensionRow, setEndsOn } from '../../test/support/tenant-lifecycle.ts';
import { buildApp } from '../app.ts';
import { insertAttachment } from '../attachments/queries.ts';
import { insertAuditEvent } from '../audit/queries.ts';
import { insertLookup } from './queries.ts';

const t = useTestDeps();
let app: ReturnType<typeof buildApp>;
let tenant: Awaited<ReturnType<typeof makeTenant>>;

beforeAll(async () => {
  app = buildApp(t.deps);
  tenant = await makeTenant(t.deps, { domain: `requests-${randomUUID()}.sa` });
});
afterAll(() => app.close());

async function cookieFor(email: string) {
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: TEST_PASSWORD },
    headers: { origin: t.deps.config.APP_BASE_URL },
  });
  const session = login.cookies[0];
  return `${session?.name}=${session?.value}`;
}

async function listFor(email: string) {
  return app.inject({
    method: 'GET',
    url: '/api/service-types',
    headers: { cookie: await cookieFor(email) },
  });
}

describe('GET /service-types', () => {
  it('gives the GC all five types', async () => {
    const res = await listFor(tenant.gc.email);

    expect(res.statusCode).toBe(200);
    expect(res.json().items.map((i: { key: string }) => i.key)).toContain('investigation');
    expect(res.json().items).toHaveLength(5);
    assertMatchesContract('listServiceTypes', res);
  });

  it('hides investigation from a caller without request.triage', async () => {
    const res = await listFor(tenant.handlerOne.email);

    expect(res.json().items.map((i: { key: string }) => i.key)).not.toContain('investigation');
    expect(res.json().items).toHaveLength(4);
    assertMatchesContract('listServiceTypes', res);
  });

  it('answers 401 with no session', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/service-types' });
    expect(res.statusCode).toBe(401);
  });
});

describe('POST /requests', () => {
  let requester: Awaited<ReturnType<typeof addRequester>>;
  let cookie: string;

  beforeAll(async () => {
    requester = await addRequester(t.deps, tenant, 'Sara');
    cookie = await cookieFor(requester.email);
  });

  const submit = (payload: Record<string, unknown>, cookieHeader: string | null = cookie) =>
    app.inject({
      method: 'POST',
      url: '/api/requests',
      payload: {
        serviceType: 'legal_opinion',
        priority: 'normal',
        urgentReason: null,
        subject: 'Overtime policy for Ramadan',
        description: 'Does the new overtime policy comply with the labour law?',
        attachmentIds: [],
        onBehalfOf: null,
        acceptNow: null,
        ...payload,
      },
      headers: {
        origin: t.deps.config.APP_BASE_URL,
        ...(cookieHeader ? { cookie: cookieHeader } : {}),
      },
    });

  it('answers 201 with only the id and reference, and the detail it names has its file and a null clock', async () => {
    const attachment = await insertAttachment(t.deps.db, {
      tenantId: tenant.tenantId,
      uploadedBy: requester.id,
      filename: 'nda.pdf',
      contentType: 'application/pdf',
      sizeBytes: 2048,
      storageKey: randomUUID(),
      uploadedAt: new Date('2026-11-08T06:55:00Z'),
    });

    const res = await submit({
      serviceType: 'contract_review',
      priority: 'urgent',
      urgentReason: 'Supplier signs on Thursday.',
      subject: 'NDA with Gulf Logistics',
      attachmentIds: [attachment.id],
    });

    expect(res.statusCode).toBe(201);
    assertMatchesContract('createRequest', res);
    expect(res.json()).toEqual({ id: expect.any(String), reference: '2026-0001' });

    const detail = await app.inject({
      method: 'GET',
      url: `/api/requests/${res.json().id}`,
      headers: { cookie },
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({
      reference: '2026-0001',
      serviceType: 'contract_review',
      stageKey: 'new',
      state: 'waiting_triage',
      priority: 'urgent',
      urgentReason: 'Supplier signs on Thursday.',
      requester: { id: requester.id, name: 'Sara', erased: false },
      handler: null,
      loggedBy: null,
      channel: null,
      submittedAt: '2026-11-08T07:00:00.000Z',
      clock: null,
      allowedActions: ['withdraw', 'post_message'],
      attachments: [
        {
          id: attachment.id,
          filename: 'nda.pdf',
          contentType: 'application/pdf',
          sizeBytes: 2048,
          uploadedAt: '2026-11-08T06:55:00.000Z',
        },
      ],
    });
  });

  it('answers 422 with the business field codes, listed together', async () => {
    const res = await submit({ serviceType: 'contract_review', priority: 'urgent' });

    expect(res.statusCode).toBe(422);
    assertMatchesContract('createRequest', res);
    expect(res.json()).toMatchObject({
      code: 'validation_failed',
      errors: [
        { field: 'urgentReason', code: 'required_when_urgent' },
        { field: 'attachmentIds', code: 'attachment_required' },
      ],
    });
  });

  it('answers 422 for a missing subject before any rule runs', async () => {
    const res = await submit({ subject: undefined });

    expect(res.statusCode).toBe(422);
    expect(res.json().errors).toEqual([{ field: 'subject', code: 'required' }]);
  });

  it('answers 403 to a requester submitting an investigation', async () => {
    const res = await submit({ serviceType: 'investigation' });

    expect(res.statusCode).toBe(403);
    assertMatchesContract('createRequest', res);
    expect(res.json().code).toBe('forbidden');
  });

  it('answers 401 with no session', async () => {
    const res = await submit({}, null);
    expect(res.statusCode).toBe(401);
  });
});

describe('POST /requests on behalf', () => {
  const log = async (email: string | null, onBehalfOf: Record<string, unknown> | null) =>
    app.inject({
      method: 'POST',
      url: '/api/requests',
      payload: {
        serviceType: 'legal_opinion',
        priority: 'normal',
        urgentReason: null,
        subject: 'Overtime policy for Ramadan',
        description: 'HR asks whether the new overtime policy complies with the labour law.',
        attachmentIds: [],
        onBehalfOf,
        acceptNow: null,
      },
      headers: {
        origin: t.deps.config.APP_BASE_URL,
        ...(email ? { cookie: await cookieFor(email) } : {}),
      },
    });
  const handlerFor = async () => {
    const row = await addUser(t.deps, tenant, `Logger${randomUUID().slice(0, 8)}`, 'handler');
    return row.email;
  };

  it('answers 201 { id, reference } for a new address; the handler gets 404 on it, and the GC reads it', async () => {
    const handler = await handlerFor();
    const email = `route-new-${randomUUID()}@${tenant.domain}`;

    const res = await log(handler, { email, name: 'Khalid Al-Harbi', channel: 'whatsapp' });

    expect(res.statusCode).toBe(201);
    assertMatchesContract('createRequest', res);
    expect(res.json()).toEqual({ id: expect.any(String), reference: expect.any(String) });
    const asHandler = await app.inject({
      method: 'GET',
      url: `/api/requests/${res.json().id}`,
      headers: { cookie: await cookieFor(handler) },
    });
    expect(asHandler.statusCode).toBe(404);
    const asGc = await app.inject({
      method: 'GET',
      url: `/api/requests/${res.json().id}`,
      headers: { cookie: await cookieFor(tenant.gc.email) },
    });
    expect(asGc.statusCode).toBe(200);
    expect(asGc.json()).toMatchObject({
      loggedBy: { name: expect.stringMatching(/^Logger/) },
      channel: 'whatsapp',
      requester: { name: 'Khalid Al-Harbi' },
    });
    assertMatchesContract('getRequest', asGc);

    const history = await app.inject({
      method: 'GET',
      url: `/api/requests/${res.json().id}/history`,
      headers: { cookie: await cookieFor(tenant.gc.email) },
    });
    expect(history.statusCode).toBe(200);
    assertMatchesContract('getRequestHistory', history);
    expect(history.json().items).toEqual([
      expect.objectContaining({
        action: 'request.logged',
        data: {
          serviceType: 'legal_opinion',
          priority: 'normal',
          attachmentIds: [],
          channel: 'whatsapp',
          requester: { id: asGc.json().requester.id, name: 'Khalid Al-Harbi', erased: false },
          requesterWasActive: false,
        },
      }),
    ]);
  });

  it('answers the lookup-matching 422 codes, validated against the contract', async () => {
    const handler = await handlerFor();
    const admin = await addUser(t.deps, tenant, `Admin${randomUUID().slice(0, 8)}`, 'it_admin');

    const unregistered = await log(handler, {
      email: `x@unregistered-${randomUUID()}.sa`,
      name: null,
      channel: 'call',
    });
    const notEligible = await log(handler, { email: admin.email, name: null, channel: 'call' });
    const noName = await log(handler, {
      email: `noname-${randomUUID()}@${tenant.domain}`,
      name: null,
      channel: 'call',
    });

    for (const res of [unregistered, notEligible, noName]) {
      expect(res.statusCode).toBe(422);
      assertMatchesContract('createRequest', res);
    }
    expect(unregistered.json().errors).toEqual([
      { field: 'onBehalfOf.email', code: 'domain_not_registered' },
    ]);
    expect(notEligible.json().errors).toEqual([
      { field: 'onBehalfOf.email', code: 'requester_not_eligible' },
    ]);
    expect(noName.json().errors).toEqual([{ field: 'onBehalfOf.name', code: 'required' }]);
  });

  it('answers 403 to a requester, and 429 with Retry-After past the shared hourly limit', async () => {
    const requester = await addRequester(t.deps, tenant, `Plain${randomUUID().slice(0, 6)}`);
    const forbidden = await log(requester.email, {
      email: tenant.gc.email,
      name: null,
      channel: 'call',
    });
    expect(forbidden.statusCode).toBe(403);
    assertMatchesContract('createRequest', forbidden);

    const handler = await addUser(t.deps, tenant, `Spent${randomUUID().slice(0, 8)}`, 'handler');
    for (let call = 0; call < 60; call++) {
      await insertLookup(t.deps.db, tenant.tenantId, handler.id, t.deps.now());
    }
    const limited = await log(handler.email, {
      email: tenant.gc.email,
      name: null,
      channel: 'call',
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBe('3600');
    assertMatchesContract('createRequest', limited);
  });

  it('answers 201 to the GC logging and accepting at once (the gcLogsAndAccepts example), and the detail shows it assigned', async () => {
    const gcCookie = await cookieFor(tenant.gc.email);
    const attachment = await insertAttachment(t.deps.db, {
      tenantId: tenant.tenantId,
      uploadedBy: tenant.gc.id,
      filename: 'lease.pdf',
      contentType: 'application/pdf',
      sizeBytes: 2048,
      storageKey: randomUUID(),
      uploadedAt: new Date('2026-11-08T06:55:00Z'),
    });
    const logAndAccept = (payload: Record<string, unknown>, cookie: string) =>
      app.inject({
        method: 'POST',
        url: '/api/requests',
        payload: {
          serviceType: 'contract_review',
          priority: 'normal',
          urgentReason: null,
          subject: 'Renewal of the Riyadh warehouse lease',
          description: "The landlord's counsel called with revised terms; please review.",
          attachmentIds: [attachment.id],
          onBehalfOf: {
            email: `accept-now-${randomUUID()}@${tenant.domain}`,
            name: 'Khalid Al-Harbi',
            channel: 'call',
          },
          acceptNow: { handlerId: tenant.handlerOne.id },
          ...payload,
        },
        headers: { origin: t.deps.config.APP_BASE_URL, cookie },
      });

    const res = await logAndAccept({}, gcCookie);

    expect(res.statusCode).toBe(201);
    assertMatchesContract('createRequest', res);
    expect(res.json()).toEqual({ id: expect.any(String), reference: expect.any(String) });
    const detail = await app.inject({
      method: 'GET',
      url: `/api/requests/${res.json().id}`,
      headers: { cookie: gcCookie },
    });
    expect(detail.json()).toMatchObject({
      state: 'open',
      stageKey: 'assigned',
      handler: { id: tenant.handlerOne.id },
      clock: { kind: 'sla', deadlineAt: '2026-11-15T07:00:00.000Z' },
    });
    assertMatchesContract('getRequest', detail);
    const history = await app.inject({
      method: 'GET',
      url: `/api/requests/${res.json().id}/history`,
      headers: { cookie: gcCookie },
    });
    assertMatchesContract('getRequestHistory', history);
    expect(history.json().items.map((item: { action: string }) => item.action)).toEqual([
      'request.logged',
      'request.accepted',
    ]);

    const withoutOnBehalf = await logAndAccept({ onBehalfOf: null }, gcCookie);
    expect(withoutOnBehalf.statusCode).toBe(422);
    assertMatchesContract('createRequest', withoutOnBehalf);
    expect(withoutOnBehalf.json().errors).toEqual([{ field: 'acceptNow', code: 'invalid_value' }]);

    const ineligible = await logAndAccept({ acceptNow: { handlerId: randomUUID() } }, gcCookie);
    expect(ineligible.statusCode).toBe(422);
    assertMatchesContract('createRequest', ineligible);
    expect(ineligible.json().errors).toEqual([
      { field: 'acceptNow.handlerId', code: 'handler_not_eligible' },
    ]);

    const asHandler = await logAndAccept({}, await cookieFor(await handlerFor()));
    expect(asHandler.statusCode).toBe(403);
    assertMatchesContract('createRequest', asHandler);
  });

  it('answers 401 with no session', async () => {
    const res = await log(null, { email: tenant.gc.email, name: null, channel: 'call' });
    expect(res.statusCode).toBe(401);
  });
});

describe('GET /requesters/lookup', () => {
  const lookup = async (query: string, email: string | null) =>
    app.inject({
      method: 'GET',
      url: `/api/requesters/lookup${query}`,
      headers: email ? { cookie: await cookieFor(email) } : {},
    });

  it("names the tenant's account behind the exact address, in any case", async () => {
    const khalid = await addRequester(t.deps, tenant, 'Khalid');

    const res = await lookup(
      `?email=${encodeURIComponent(khalid.email.toUpperCase())}`,
      tenant.handlerOne.email,
    );

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      account: { person: { id: khalid.id, name: 'Khalid', erased: false }, status: 'active' },
      canBeLogged: true,
    });
    assertMatchesContract('lookupRequester', res);
  });

  it('answers a new address on the registered domain with no account, loggable', async () => {
    const res = await lookup(`?email=khaild-${randomUUID()}%40${tenant.domain}`, tenant.gc.email);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ account: null, canBeLogged: true });
    assertMatchesContract('lookupRequester', res);
  });

  it('answers an address on an unregistered domain as not loggable', async () => {
    const res = await lookup('?email=someone%40elsewhere.example', tenant.handlerOne.email);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ account: null, canBeLogged: false });
    assertMatchesContract('lookupRequester', res);
  });

  it('refuses a requester with 403 forbidden', async () => {
    const sara = await addRequester(t.deps, tenant, `Lookupper${randomUUID().slice(0, 8)}`);

    const res = await lookup(`?email=${encodeURIComponent(tenant.gc.email)}`, sara.email);

    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('forbidden');
    assertMatchesContract('lookupRequester', res);
  });

  it('answers 422 for a missing email, one that is not an address, and an unknown key', async () => {
    const missing = await lookup('', tenant.handlerOne.email);
    const malformed = await lookup('?email=khalid', tenant.handlerOne.email);
    const unknown = await lookup('?email=k%40acme.sa&name=Khalid', tenant.handlerOne.email);

    expect(missing.statusCode).toBe(422);
    expect(missing.json().errors).toEqual([{ field: 'email', code: 'required' }]);
    expect(malformed.statusCode).toBe(422);
    expect(malformed.json().errors).toEqual([{ field: 'email', code: 'invalid_format' }]);
    expect(unknown.statusCode).toBe(422);
    expect(unknown.json().errors).toEqual([{ field: 'name', code: 'unknown_field' }]);
    assertMatchesContract('lookupRequester', missing);
  });

  it('answers the 61st lookup within an hour with 429 too_many_attempts and Retry-After', async () => {
    const caller = await addUser(t.deps, tenant, `Busy${randomUUID().slice(0, 8)}`, 'handler');
    const at = t.deps.now();
    await t.deps.db
      .insertInto('requester_lookups')
      .values(
        Array.from({ length: 60 }, () => ({
          tenant_id: tenant.tenantId,
          user_id: caller.id,
          called_at: at,
        })),
      )
      .execute();

    const res = await lookup(`?email=k%40${tenant.domain}`, caller.email);

    expect(res.statusCode).toBe(429);
    expect(res.json().code).toBe('too_many_attempts');
    expect(res.headers['retry-after']).toBe(String(60 * 60));
    assertMatchesContract('lookupRequester', res);
  });

  it('answers 401 with no session', async () => {
    const res = await lookup('?email=k%40acme.sa', null);

    expect(res.statusCode).toBe(401);
    assertMatchesContract('lookupRequester', res);
  });
});

describe('GET /requests/{id}', () => {
  let acme: Awaited<ReturnType<typeof makeTenant>>;
  let requestId: string;
  let requesterEmail: string;

  beforeAll(async () => {
    acme = await makeTenant(t.deps, { domain: `detail-${randomUUID()}.sa` });
    const noura = await addRequester(t.deps, acme, 'Noura');
    requesterEmail = noura.email;
    const attachment = await insertAttachment(t.deps.db, {
      tenantId: acme.tenantId,
      uploadedBy: noura.id,
      filename: 'nda.pdf',
      contentType: 'application/pdf',
      sizeBytes: 2048,
      storageKey: randomUUID(),
      uploadedAt: new Date('2026-11-08T06:55:00Z'),
    });
    // The phase 1 demo: an urgent contract_review at 10:00 Riyadh on Sunday 2026-11-08.
    const submitted = await app.inject({
      method: 'POST',
      url: '/api/requests',
      payload: {
        serviceType: 'contract_review',
        priority: 'urgent',
        urgentReason: 'Supplier signs on Thursday.',
        subject: 'NDA with Gulf Logistics',
        description: 'Please review the attached NDA before signing.',
        attachmentIds: [attachment.id],
        onBehalfOf: null,
        acceptNow: null,
      },
      headers: { origin: t.deps.config.APP_BASE_URL, cookie: await cookieFor(noura.email) },
    });
    requestId = submitted.json().id;
  });

  const read = async (email: string | null, id = requestId) =>
    app.inject({
      method: 'GET',
      url: `/api/requests/${id}`,
      headers: email ? { cookie: await cookieFor(email) } : {},
    });

  it('shows the GC the notice deadline at 12:00 Riyadh the same day', async () => {
    const res = await read(acme.gc.email);

    expect(res.statusCode).toBe(200);
    assertMatchesContract('getRequest', res);
    expect(res.json()).toMatchObject({
      id: requestId,
      priority: 'urgent',
      state: 'waiting_triage',
      clock: {
        kind: 'notice',
        deadlineAt: '2026-11-08T09:00:00.000Z',
        remainingWorkingMinutes: 120,
        elapsedFraction: 0,
        status: 'on_track',
        pause: null,
      },
      allowedActions: [
        'accept',
        'reject',
        'edit',
        'change_requester',
        'post_message',
        'post_internal_note',
      ],
    });
  });

  it('shows the requester their request with no clock', async () => {
    const res = await read(requesterEmail);

    expect(res.statusCode).toBe(200);
    assertMatchesContract('getRequest', res);
    expect(res.json()).toMatchObject({
      id: requestId,
      clock: null,
      allowedActions: ['withdraw', 'post_message'],
    });
  });

  it.each([
    ['another requester', async () => (await addRequester(t.deps, acme, 'Khalid')).email],
    ['an unassigned handler', async () => acme.handlerOne.email],
    ['an IT-Admin', async () => (await addUser(t.deps, acme, 'Omar', 'it_admin')).email],
    ['a Tenant-Admin', async () => acme.tenantAdmin.email],
    ["another tenant's GC", async () => (await makeTenant(t.deps)).gc.email],
  ])('answers 404 to %s', async (_who, emailOf) => {
    const res = await read(await emailOf());

    expect(res.statusCode).toBe(404);
    assertMatchesContract('getRequest', res);
    expect(res.json().code).toBe('not_found');
  });

  it('answers 404 for an ID that is not a UUID or belongs to no request', async () => {
    for (const id of ['not-a-uuid', randomUUID()]) {
      const res = await read(acme.gc.email, id);

      expect(res.statusCode).toBe(404);
      assertMatchesContract('getRequest', res);
    }
  });

  it('shows a closed request with its closing time and outcome and no clock to everyone', async () => {
    const withdrawer = await addRequester(t.deps, acme, 'Faisal');
    const created = await app.inject({
      method: 'POST',
      url: '/api/requests',
      payload: {
        serviceType: 'legal_opinion',
        priority: 'normal',
        urgentReason: null,
        subject: 'Withdrawn question',
        description: 'Never mind.',
        attachmentIds: [],
        onBehalfOf: null,
        acceptNow: null,
      },
      headers: { origin: t.deps.config.APP_BASE_URL, cookie: await cookieFor(withdrawer.email) },
    });
    const id = created.json().id as string;
    const closedAt = new Date('2026-11-08T08:00:00Z');
    await t.deps.db
      .updateTable('requests')
      .set({ state: 'closed', stage_key: 'closed', closed_at: closedAt, outcome: 'withdrawn' })
      .where('tenant_id', '=', acme.tenantId)
      .where('id', '=', id)
      .execute();

    for (const email of [acme.gc.email, withdrawer.email]) {
      const res = await read(email, id);

      expect(res.statusCode).toBe(200);
      assertMatchesContract('getRequest', res);
      expect(res.json()).toMatchObject({
        state: 'closed',
        stageKey: 'closed',
        closedAt: closedAt.toISOString(),
        outcome: 'withdrawn',
        clock: null,
        allowedActions: email === acme.gc.email ? ['delete'] : [],
      });
    }
  });

  it('answers 401 with no session', async () => {
    const res = await read(null);

    expect(res.statusCode).toBe(401);
    assertMatchesContract('getRequest', res);
  });
});

describe('GET /requests', () => {
  let acme: Awaited<ReturnType<typeof makeTenant>>;
  let requesterEmail: string;

  beforeAll(async () => {
    acme = await makeTenant(t.deps, { domain: `list-${randomUUID()}.sa` });
    const noura = await addRequester(t.deps, acme, 'Noura');
    requesterEmail = noura.email;
    await app.inject({
      method: 'POST',
      url: '/api/requests',
      payload: {
        serviceType: 'legal_opinion',
        priority: 'urgent',
        urgentReason: 'Board meets on Monday.',
        subject: 'Overtime policy for Ramadan',
        description: 'Does the new overtime policy comply with the labour law?',
        attachmentIds: [],
        onBehalfOf: null,
        acceptNow: null,
      },
      headers: { origin: t.deps.config.APP_BASE_URL, cookie: await cookieFor(noura.email) },
    });
  });

  const list = async (email: string | null, query = '') =>
    app.inject({
      method: 'GET',
      url: `/api/requests${query}`,
      headers: email ? { cookie: await cookieFor(email) } : {},
    });

  it("shows the GC the triage queue with each request's notice deadline", async () => {
    const res = await list(acme.gc.email, '?queue=triage&limit=10');

    expect(res.statusCode).toBe(200);
    assertMatchesContract('listRequests', res);
    expect(res.json()).toMatchObject({
      items: [
        {
          priority: 'urgent',
          requester: { name: 'Noura', erased: false },
          clock: { kind: 'notice', deadlineAt: '2026-11-08T09:00:00.000Z' },
        },
      ],
      nextCursor: null,
    });
  });

  it('answers 403 to a requester asking for the triage queue', async () => {
    const res = await list(requesterEmail, '?queue=triage');

    expect(res.statusCode).toBe(403);
    assertMatchesContract('listRequests', res);
    expect(res.json().code).toBe('forbidden');
  });

  it('answers 422 for a cursor the API did not write', async () => {
    const res = await list(acme.gc.email, '?cursor=garbage');

    expect(res.statusCode).toBe(422);
    assertMatchesContract('listRequests', res);
    expect(res.json().errors).toEqual([{ field: 'cursor', code: 'invalid_value' }]);
  });

  it('answers 401 with no session', async () => {
    const res = await list(null);

    expect(res.statusCode).toBe(401);
    assertMatchesContract('listRequests', res);
  });
});

describe('GET /requests?queue=awaiting_my_approval', () => {
  type Tenant = Awaited<ReturnType<typeof makeTenant>>;
  let acme: Tenant;
  let requesterEmail: string;
  let outgoingEmail: string;

  beforeAll(async () => {
    acme = await makeTenant(t.deps, { domain: `awaiting-${randomUUID()}.sa` });
    requesterEmail = (await addRequester(t.deps, acme, 'Noura')).email;
    // As the handover leaves them: a requester again, with `outgoing_gc` until its end date.
    const outgoing = await addUser(t.deps, acme, 'Salma', 'requester');
    await t.deps.db
      .insertInto('role_grants')
      .values({
        tenant_id: acme.tenantId,
        user_id: outgoing.id,
        role: 'outgoing_gc',
        granted_at: t.deps.now(),
        ends_at: new Date(t.deps.now().getTime() + 24 * 3_600_000),
      })
      .execute();
    outgoingEmail = outgoing.email;
  });

  const call = async (
    method: 'GET' | 'POST',
    path: string,
    email: string,
    payload?: Record<string, unknown>,
  ) =>
    app.inject({
      method,
      url: `/api/requests${path}`,
      ...(payload ? { payload } : {}),
      headers: { origin: t.deps.config.APP_BASE_URL, cookie: await cookieFor(email) },
    });
  const waiting = (email: string) => call('GET', '?queue=awaiting_my_approval&limit=100', email);

  /** A requester's request, accepted for the handler of the section "Commercial", in Approval. */
  async function inApproval(tenant: Tenant, email: string) {
    const created = await call('POST', '', email, {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: 'Supply contract with Najd Foods',
      description: 'Please review the liability clause before we sign.',
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    });
    const id = created.json().id as string;
    const accepted = await call('POST', `/${id}/accept`, tenant.gc.email, {
      handlerId: tenant.commercialHandler.id,
    });
    expect(accepted.statusCode).toBe(200);
    await t.deps.db
      .updateTable('requests')
      .set({ stage_key: 'approval' })
      .where('tenant_id', '=', tenant.tenantId)
      .where('id', '=', id)
      .execute();
    return id;
  }

  it.each([
    ['the GC', () => acme.gc.email],
    ['the section manager', () => acme.sectionManager.email],
  ])('answers 200 to %s in the shape the contract declares', async (_name, emailOf) => {
    const id = await inApproval(acme, requesterEmail);

    const res = await waiting(emailOf());

    expect(res.statusCode).toBe(200);
    assertMatchesContract('listRequests', res);
    expect(res.json().items).toContainEqual(
      expect.objectContaining({ id, state: 'open', stageKey: 'approval' }),
    );
  });

  it.each([
    ['a requester', () => requesterEmail],
    ['a handler', () => acme.commercialHandler.email],
    ['the IT-Admin', () => acme.itAdmin.email],
    ['the Tenant-Admin', () => acme.tenantAdmin.email],
    ['the outgoing GC', () => outgoingEmail],
  ])('answers 403 forbidden to %s', async (_name, emailOf) => {
    const res = await waiting(emailOf());

    expect(res.statusCode).toBe(403);
    assertMatchesContract('listRequests', res);
    expect(res.json().code).toBe('forbidden');
  });

  it.each([
    ['approved by the GC', () => acme.gc.email, 'approve', undefined],
    ['approved by the section manager', () => acme.sectionManager.email, 'approve', undefined],
    ['sent back by the GC', () => acme.gc.email, 'send-back', { reason: 'Cap the liability.' }],
    [
      'sent back by the section manager',
      () => acme.sectionManager.email,
      'send-back',
      { reason: 'Cap the liability.' },
    ],
  ] as const)(
    'no longer lists a request once it is %s',
    async (_name, emailOf, action, payload) => {
      const id = await inApproval(acme, requesterEmail);
      const stays = await inApproval(acme, requesterEmail);
      const idsFor = async (email: string): Promise<string[]> => {
        const res = await waiting(email);
        expect(res.statusCode).toBe(200);
        return res.json().items.map((item: { id: string }) => item.id);
      };
      const approvers = [acme.gc.email, acme.sectionManager.email];
      for (const email of approvers) expect(await idsFor(email)).toContain(id);

      const done = await call('POST', `/${id}/${action}`, emailOf(), payload);
      expect(done.statusCode).toBe(200);

      for (const email of approvers) {
        const after = await idsFor(email);
        expect(after).not.toContain(id);
        expect(after).toContain(stays);
      }
    },
  );

  it.each([
    [
      'is suspended',
      'tenant_suspended',
      (tenantId: string) => openSuspensionRow(t.deps.db, tenantId, t.deps.now()),
    ],
    [
      // The end date is the pinned day. The owner sets it: the app may not write a past date.
      'has an ended subscription',
      'tenant_ended',
      (tenantId: string) => setEndsOn(t.ownerDb, tenantId, '2026-11-08'),
    ],
  ])(
    'keeps listing what waits while the tenant %s, though no action is offered',
    async (_name, refusal, close) => {
      const tenant = await makeTenant(t.deps, { domain: `closed-${randomUUID()}.sa` });
      const noura = await addRequester(t.deps, tenant, 'Noura');
      const id = await inApproval(tenant, noura.email);
      await close(tenant.tenantId);

      for (const { email } of [tenant.gc, tenant.sectionManager]) {
        const refused = await call('POST', `/${id}/approve`, email);
        expect(refused.statusCode).toBe(409);
        expect(refused.json().code).toBe(refusal);
        expect((await call('GET', `/${id}`, email)).json().allowedActions).toEqual([]);

        const res = await waiting(email);
        expect(res.statusCode).toBe(200);
        assertMatchesContract('listRequests', res);
        expect(res.json().items.map((item: { id: string }) => item.id)).toEqual([id]);
      }
    },
  );
});

describe('POST /requests/{id}/edit', () => {
  let acme: Awaited<ReturnType<typeof makeTenant>>;
  let noura: Awaited<ReturnType<typeof addRequester>>;

  beforeAll(async () => {
    acme = await makeTenant(t.deps, { domain: `edit-${randomUUID()}.sa` });
    noura = await addRequester(t.deps, acme, 'Noura');
  });

  /** Noura's urgent legal_opinion, submitted at 10:00 Riyadh on Sunday 2026-11-08. */
  async function submitted() {
    const res = await app.inject({
      method: 'POST',
      url: '/api/requests',
      payload: {
        serviceType: 'legal_opinion',
        priority: 'urgent',
        urgentReason: 'Board meets on Monday.',
        subject: 'Overtime policy for Ramadan',
        description: 'Does the new overtime policy comply with the labour law?',
        attachmentIds: [],
        onBehalfOf: null,
        acceptNow: null,
      },
      headers: { origin: t.deps.config.APP_BASE_URL, cookie: await cookieFor(noura.email) },
    });
    return res.json().id as string;
  }

  const edit = async (id: string, email: string | null, payload: Record<string, unknown> = {}) =>
    app.inject({
      method: 'POST',
      url: `/api/requests/${id}/edit`,
      payload: {
        serviceType: 'legal_opinion',
        priority: 'normal',
        urgentReason: null,
        subject: 'Ramadan overtime: labour law check',
        description: 'Does the new overtime policy comply with the labour law?',
        ...payload,
      },
      headers: {
        origin: t.deps.config.APP_BASE_URL,
        ...(email ? { cookie: await cookieFor(email) } : {}),
      },
    });

  it('answers 200 with requested urgent, confirmed normal, and the notice deadline unmoved', async () => {
    const id = await submitted();

    const res = await edit(id, acme.gc.email);

    expect(res.statusCode).toBe(200);
    assertMatchesContract('editRequestInTriage', res);
    expect(res.json()).toMatchObject({
      id,
      state: 'waiting_triage',
      priority: 'normal',
      urgentReason: null,
      subject: 'Ramadan overtime: labour law check',
      requested: {
        serviceType: 'legal_opinion',
        priority: 'urgent',
        urgentReason: 'Board meets on Monday.',
        subject: 'Overtime policy for Ramadan',
      },
      // FR-4.7: still the urgent notice, 2 working hours after submission, 12:00 Riyadh.
      clock: { kind: 'notice', deadlineAt: '2026-11-08T09:00:00.000Z' },
      allowedActions: [
        'accept',
        'reject',
        'edit',
        'change_requester',
        'post_message',
        'post_internal_note',
      ],
    });
  });

  it('answers 422 with the business field codes, listed together', async () => {
    const id = await submitted();

    const res = await edit(id, acme.gc.email, { priority: 'urgent', subject: '   ' });

    expect(res.statusCode).toBe(422);
    assertMatchesContract('editRequestInTriage', res);
    expect(res.json().errors).toEqual([
      { field: 'subject', code: 'required' },
      { field: 'urgentReason', code: 'required_when_urgent' },
    ]);
  });

  it('answers 422 for a missing field, since every field is sent', async () => {
    const id = await submitted();

    const res = await edit(id, acme.gc.email, { description: undefined });

    expect(res.statusCode).toBe(422);
    assertMatchesContract('editRequestInTriage', res);
  });

  it('answers 403 to the requester of the request', async () => {
    const id = await submitted();

    const res = await edit(id, noura.email);

    expect(res.statusCode).toBe(403);
    assertMatchesContract('editRequestInTriage', res);
    expect(res.json().code).toBe('forbidden');
  });

  it('answers 404 to a handler, who cannot see a request in triage', async () => {
    const id = await submitted();

    const res = await edit(id, acme.handlerOne.email);

    expect(res.statusCode).toBe(404);
    assertMatchesContract('editRequestInTriage', res);
    expect(res.json().code).toBe('not_found');
  });

  it('answers 409 not_in_triage once the request left triage', async () => {
    const id = await submitted();
    await app.inject({
      method: 'POST',
      url: `/api/requests/${id}/reject`,
      payload: { reason: 'This is an HR question.' },
      headers: { origin: t.deps.config.APP_BASE_URL, cookie: await cookieFor(acme.gc.email) },
    });

    const res = await edit(id, acme.gc.email);

    expect(res.statusCode).toBe(409);
    assertMatchesContract('editRequestInTriage', res);
    expect(res.json().code).toBe('not_in_triage');
  });

  it('answers 401 with no session', async () => {
    const id = await submitted();

    const res = await edit(id, null);

    expect(res.statusCode).toBe(401);
  });
});

describe('POST /requests/{id}/accept', () => {
  let acme: Awaited<ReturnType<typeof makeTenant>>;
  let noura: Awaited<ReturnType<typeof addRequester>>;

  beforeAll(async () => {
    acme = await makeTenant(t.deps, { name: 'Accept Co', domain: `accept-${randomUUID()}.sa` });
    noura = await addRequester(t.deps, acme, 'Noura');
  });

  /** Noura's urgent legal_opinion, submitted at 10:00 Riyadh on Sunday 2026-11-08. */
  async function submitted() {
    const res = await app.inject({
      method: 'POST',
      url: '/api/requests',
      payload: {
        serviceType: 'legal_opinion',
        priority: 'urgent',
        urgentReason: 'Board meets on Monday.',
        subject: 'Overtime policy for Ramadan',
        description: 'Does the new overtime policy comply with the labour law?',
        attachmentIds: [],
        onBehalfOf: null,
        acceptNow: null,
      },
      headers: { origin: t.deps.config.APP_BASE_URL, cookie: await cookieFor(noura.email) },
    });
    return res.json().id as string;
  }

  const accept = async (id: string, email: string | null, payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: `/api/requests/${id}/accept`,
      payload,
      headers: {
        origin: t.deps.config.APP_BASE_URL,
        ...(email ? { cookie: await cookieFor(email) } : {}),
      },
    });

  it('answers 200 with the request open, its handler, and the SLA clock', async () => {
    const id = await submitted();

    const res = await accept(id, acme.gc.email, { handlerId: acme.handlerOne.id });

    expect(res.statusCode).toBe(200);
    assertMatchesContract('acceptRequest', res);
    expect(res.json()).toMatchObject({
      id,
      state: 'open',
      stageKey: 'assigned',
      handler: { id: acme.handlerOne.id, name: 'Accept Co Handler 1', erased: false },
      acceptedAt: '2026-11-08T07:00:00.000Z',
      // Urgent legal_opinion: 4 working days (2160 minutes) from 10:00 Riyadh on Sunday ends at
      // 10:00 Riyadh on Thursday.
      clock: { kind: 'sla', deadlineAt: '2026-11-12T07:00:00.000Z' },
      allowedActions: ['reassign', 'change_requester', 'post_message', 'post_internal_note'],
    });
  });

  it("shows the requester the handler's name and no clock", async () => {
    const id = await submitted();
    await accept(id, acme.gc.email, { handlerId: acme.handlerOne.id });

    const res = await app.inject({
      method: 'GET',
      url: `/api/requests/${id}`,
      headers: { cookie: await cookieFor(noura.email) },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      state: 'open',
      handler: { id: acme.handlerOne.id, name: 'Accept Co Handler 1' },
      clock: null,
    });
  });

  it('answers 422 for a missing handlerId, before any rule runs', async () => {
    const id = await submitted();

    const res = await accept(id, acme.gc.email, {});

    expect(res.statusCode).toBe(422);
    assertMatchesContract('acceptRequest', res);
    expect(res.json().code).toBe('validation_failed');
  });

  it('answers 422 handler_not_eligible for a requester as the handler', async () => {
    const id = await submitted();

    const res = await accept(id, acme.gc.email, { handlerId: noura.id });

    expect(res.statusCode).toBe(422);
    assertMatchesContract('acceptRequest', res);
    expect(res.json().errors).toEqual([{ field: 'handlerId', code: 'handler_not_eligible' }]);
  });

  it('answers 403 to the requester of the request', async () => {
    const id = await submitted();

    const res = await accept(id, noura.email, { handlerId: acme.handlerOne.id });

    expect(res.statusCode).toBe(403);
    assertMatchesContract('acceptRequest', res);
    expect(res.json().code).toBe('forbidden');
  });

  it('answers 404 to a handler, who cannot see a request in triage', async () => {
    const id = await submitted();

    const res = await accept(id, acme.handlerOne.email, { handlerId: acme.handlerOne.id });

    expect(res.statusCode).toBe(404);
    assertMatchesContract('acceptRequest', res);
    expect(res.json().code).toBe('not_found');
  });

  it('answers 409 not_in_triage to a second accept', async () => {
    const id = await submitted();
    await accept(id, acme.gc.email, { handlerId: acme.handlerOne.id });

    const res = await accept(id, acme.gc.email, { handlerId: acme.handlerTwo.id });

    expect(res.statusCode).toBe(409);
    assertMatchesContract('acceptRequest', res);
    expect(res.json().code).toBe('not_in_triage');
  });

  it('answers 401 with no session', async () => {
    const id = await submitted();

    const res = await accept(id, null, { handlerId: acme.handlerOne.id });

    expect(res.statusCode).toBe(401);
  });
});

describe('POST /requests/{id}/reject', () => {
  let acme: Awaited<ReturnType<typeof makeTenant>>;
  let noura: Awaited<ReturnType<typeof addRequester>>;
  const REASON = 'This is an HR policy question; please contact HR directly.';

  beforeAll(async () => {
    acme = await makeTenant(t.deps, { domain: `reject-${randomUUID()}.sa` });
    noura = await addRequester(t.deps, acme, 'Noura');
  });

  async function submitted() {
    const res = await app.inject({
      method: 'POST',
      url: '/api/requests',
      payload: {
        serviceType: 'legal_opinion',
        priority: 'normal',
        urgentReason: null,
        subject: 'Leave policy question',
        description: 'How many days of annual leave do I have left?',
        attachmentIds: [],
        onBehalfOf: null,
        acceptNow: null,
      },
      headers: { origin: t.deps.config.APP_BASE_URL, cookie: await cookieFor(noura.email) },
    });
    return res.json().id as string;
  }

  const reject = async (id: string, email: string | null, payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: `/api/requests/${id}/reject`,
      payload,
      headers: {
        origin: t.deps.config.APP_BASE_URL,
        ...(email ? { cookie: await cookieFor(email) } : {}),
      },
    });

  it('answers 200 with the request rejected, its reason, and no clock', async () => {
    const id = await submitted();

    const res = await reject(id, acme.gc.email, { reason: `  ${REASON}  ` });

    expect(res.statusCode).toBe(200);
    assertMatchesContract('rejectRequest', res);
    expect(res.json()).toMatchObject({
      id,
      state: 'rejected',
      rejectionReason: REASON,
      handler: null,
      acceptedAt: null,
      closedAt: null,
      outcome: null,
      clock: null,
      allowedActions: ['delete'],
    });
  });

  it('shows the requester the reason', async () => {
    const id = await submitted();
    await reject(id, acme.gc.email, { reason: REASON });

    const res = await app.inject({
      method: 'GET',
      url: `/api/requests/${id}`,
      headers: { cookie: await cookieFor(noura.email) },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ state: 'rejected', rejectionReason: REASON, clock: null });
  });

  it('lists the request under queue=rejected and no longer under triage', async () => {
    const id = await submitted();
    await reject(id, acme.gc.email, { reason: REASON });
    const cookie = await cookieFor(acme.gc.email);
    const idsOf = async (queue: string) => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/requests?queue=${queue}&limit=100`,
        headers: { cookie },
      });
      expect(res.statusCode).toBe(200);
      assertMatchesContract('listRequests', res);
      return (res.json().items as { id: string }[]).map((item) => item.id);
    };

    expect(await idsOf('rejected')).toContain(id);
    expect(await idsOf('triage')).not.toContain(id);
  });

  it('answers 422 required for a reason of only spaces', async () => {
    const id = await submitted();

    const res = await reject(id, acme.gc.email, { reason: '   ' });

    expect(res.statusCode).toBe(422);
    assertMatchesContract('rejectRequest', res);
    expect(res.json().errors).toEqual([{ field: 'reason', code: 'required' }]);
  });

  it('answers 422 for a missing reason, before any rule runs', async () => {
    const id = await submitted();

    const res = await reject(id, acme.gc.email, {});

    expect(res.statusCode).toBe(422);
    assertMatchesContract('rejectRequest', res);
  });

  it('answers 403 to the requester of the request', async () => {
    const id = await submitted();

    const res = await reject(id, noura.email, { reason: REASON });

    expect(res.statusCode).toBe(403);
    assertMatchesContract('rejectRequest', res);
    expect(res.json().code).toBe('forbidden');
  });

  it('answers 404 to a handler, who cannot see a request in triage', async () => {
    const id = await submitted();

    const res = await reject(id, acme.handlerOne.email, { reason: REASON });

    expect(res.statusCode).toBe(404);
    assertMatchesContract('rejectRequest', res);
    expect(res.json().code).toBe('not_found');
  });

  it('answers 409 not_in_triage to an accept after the reject', async () => {
    const id = await submitted();
    await reject(id, acme.gc.email, { reason: REASON });

    const res = await app.inject({
      method: 'POST',
      url: `/api/requests/${id}/accept`,
      payload: { handlerId: acme.handlerOne.id },
      headers: { origin: t.deps.config.APP_BASE_URL, cookie: await cookieFor(acme.gc.email) },
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('not_in_triage');
  });

  it('answers 409 not_in_triage to a second reject', async () => {
    const id = await submitted();
    await reject(id, acme.gc.email, { reason: REASON });

    const res = await reject(id, acme.gc.email, { reason: 'Another reason.' });

    expect(res.statusCode).toBe(409);
    assertMatchesContract('rejectRequest', res);
    expect(res.json().code).toBe('not_in_triage');
  });

  it('answers 401 with no session', async () => {
    const id = await submitted();

    const res = await reject(id, null, { reason: REASON });

    expect(res.statusCode).toBe(401);
  });
});

describe('POST /requests/{id}/move', () => {
  let acme: Awaited<ReturnType<typeof makeTenant>>;
  let globex: Awaited<ReturnType<typeof makeTenant>>;
  let noura: Awaited<ReturnType<typeof addRequester>>;

  beforeAll(async () => {
    acme = await makeTenant(t.deps, { domain: `move-${randomUUID()}.sa` });
    globex = await makeTenant(t.deps, { domain: `move-other-${randomUUID()}.sa` });
    noura = await addRequester(t.deps, acme, 'Noura');
  });

  /** Noura's legal_opinion, accepted by the GC for handler one, so it is open at Assigned. */
  async function assigned() {
    const created = await app.inject({
      method: 'POST',
      url: '/api/requests',
      payload: {
        serviceType: 'legal_opinion',
        priority: 'normal',
        urgentReason: null,
        subject: 'Overtime policy for Ramadan',
        description: 'Does the new overtime policy comply with the labour law?',
        attachmentIds: [],
        onBehalfOf: null,
        acceptNow: null,
      },
      headers: { origin: t.deps.config.APP_BASE_URL, cookie: await cookieFor(noura.email) },
    });
    const id = created.json().id as string;
    await app.inject({
      method: 'POST',
      url: `/api/requests/${id}/accept`,
      payload: { handlerId: acme.handlerOne.id },
      headers: { origin: t.deps.config.APP_BASE_URL, cookie: await cookieFor(acme.gc.email) },
    });
    return id;
  }

  const move = async (id: string, email: string | null, payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: `/api/requests/${id}/move`,
      payload,
      headers: {
        origin: t.deps.config.APP_BASE_URL,
        ...(email ? { cookie: await cookieFor(email) } : {}),
      },
    });

  it('answers 200 with the request at the new stage', async () => {
    const id = await assigned();

    const res = await move(id, acme.handlerOne.email, { toStageKey: 'research' });

    expect(res.statusCode).toBe(200);
    assertMatchesContract('moveRequestStage', res);
    expect(res.json()).toMatchObject({ id, state: 'open', stageKey: 'research' });
  });

  it('answers 409 invalid_transition to a move that skips a required stage', async () => {
    const id = await assigned();

    const res = await move(id, acme.handlerOne.email, { toStageKey: 'drafting' });

    expect(res.statusCode).toBe(409);
    assertMatchesContract('moveRequestStage', res);
    expect(res.json().code).toBe('invalid_transition');
  });

  it('answers 422 for a key that is no stage of the type', async () => {
    const id = await assigned();

    const res = await move(id, acme.handlerOne.email, { toStageKey: 'negotiation' });

    expect(res.statusCode).toBe(422);
    assertMatchesContract('moveRequestStage', res);
    expect(res.json().errors).toEqual([{ field: 'toStageKey', code: 'invalid_value' }]);
  });

  it('answers 403 to the GC, who can see the request but is not its handler', async () => {
    const id = await assigned();

    const res = await move(id, acme.gc.email, { toStageKey: 'research' });

    expect(res.statusCode).toBe(403);
    assertMatchesContract('moveRequestStage', res);
    expect(res.json().code).toBe('forbidden');
  });

  it("answers 404 to another tenant's GC", async () => {
    const id = await assigned();

    const res = await move(id, globex.gc.email, { toStageKey: 'research' });

    expect(res.statusCode).toBe(404);
    assertMatchesContract('moveRequestStage', res);
    expect(res.json().code).toBe('not_found');
  });

  it('answers 401 with no session', async () => {
    const id = await assigned();

    const res = await move(id, null, { toStageKey: 'research' });

    expect(res.statusCode).toBe(401);
  });
});

describe('POST /requests/{id}/reassign', () => {
  let acme: Awaited<ReturnType<typeof makeTenant>>;
  let globex: Awaited<ReturnType<typeof makeTenant>>;
  let noura: Awaited<ReturnType<typeof addRequester>>;

  beforeAll(async () => {
    acme = await makeTenant(t.deps, { domain: `reassign-${randomUUID()}.sa` });
    globex = await makeTenant(t.deps, { domain: `reassign-other-${randomUUID()}.sa` });
    noura = await addRequester(t.deps, acme, 'Noura');
  });

  const send = async (
    method: 'GET' | 'POST',
    url: string,
    email: string | null,
    payload?: Record<string, unknown>,
  ) =>
    app.inject({
      method,
      url: `/api${url}`,
      ...(payload ? { payload } : {}),
      headers: {
        origin: t.deps.config.APP_BASE_URL,
        ...(email ? { cookie: await cookieFor(email) } : {}),
      },
    });

  /** Noura's legal_opinion, accepted by the GC for handler one, so it is open at Assigned. */
  async function assigned() {
    const created = await send('POST', '/requests', noura.email, {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: 'Overtime policy for Ramadan',
      description: 'Does the new overtime policy comply with the labour law?',
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    });
    const id = created.json().id as string;
    await send('POST', `/requests/${id}/accept`, acme.gc.email, { handlerId: acme.handlerOne.id });
    return id;
  }

  const reassign = (id: string, email: string | null, handlerId: string) =>
    send('POST', `/requests/${id}/reassign`, email, { handlerId });

  it('answers 200 with the request detail, the new handler, and an unchanged clock', async () => {
    const id = await assigned();
    const before = await send('GET', `/requests/${id}`, acme.gc.email);

    const res = await reassign(id, acme.gc.email, acme.handlerTwo.id);

    expect(res.statusCode).toBe(200);
    assertMatchesContract('reassignRequest', res);
    expect(res.json()).toMatchObject({
      id,
      state: 'open',
      stageKey: 'assigned',
      handler: { id: acme.handlerTwo.id, erased: false },
      acceptedAt: before.json().acceptedAt,
      clock: { kind: 'sla', deadlineAt: before.json().clock.deadlineAt },
    });
  });

  it('shows the old handler 404 on the request, its messages, and its history', async () => {
    const id = await assigned();
    await reassign(id, acme.gc.email, acme.handlerTwo.id);

    for (const path of ['', '/messages', '/history']) {
      const res = await send('GET', `/requests/${id}${path}`, acme.handlerOne.email);
      expect(res.statusCode, path).toBe(404);
      assertMatchesContract(
        path === '' ? 'getRequest' : path === '/messages' ? 'listMessages' : 'getRequestHistory',
        res,
      );
    }
  });

  it('writes request.reassigned in the history with both handlers as people', async () => {
    const id = await assigned();
    await reassign(id, acme.gc.email, acme.handlerTwo.id);

    const res = await send('GET', `/requests/${id}/history`, acme.handlerTwo.email);

    expect(res.statusCode).toBe(200);
    assertMatchesContract('getRequestHistory', res);
    const event = res
      .json()
      .items.find((i: { action: string }) => i.action === 'request.reassigned');
    expect(event.data).toEqual({
      fromHandler: { id: acme.handlerOne.id, name: expect.any(String), erased: false },
      toHandler: { id: acme.handlerTwo.id, name: expect.any(String), erased: false },
    });
  });

  it('gives the old handler an unassigned notification with the reference, and the new one assigned', async () => {
    const id = await assigned();
    const reference = (await send('GET', `/requests/${id}`, acme.gc.email)).json().reference;
    await reassign(id, acme.gc.email, acme.handlerTwo.id);

    const old = await send('GET', '/notifications', acme.handlerOne.email);
    const fresh = await send('GET', '/notifications', acme.handlerTwo.email);

    assertMatchesContract('listNotifications', old);
    assertMatchesContract('listNotifications', fresh);
    expect(old.json().items).toContainEqual(
      expect.objectContaining({ kind: 'unassigned', requestId: id, reference }),
    );
    expect(fresh.json().items).toContainEqual(
      expect.objectContaining({ kind: 'assigned', requestId: id, reference }),
    );
  });

  it('lists reassign for the GC on an open request, and not for the handler', async () => {
    const id = await assigned();

    const gc = await send('GET', `/requests/${id}`, acme.gc.email);
    const handler = await send('GET', `/requests/${id}`, acme.handlerOne.email);

    expect(gc.json().allowedActions).toContain('reassign');
    expect(handler.json().allowedActions).not.toContain('reassign');
  });

  it('answers 409 invalid_transition to a request waiting for triage', async () => {
    const created = await send('POST', '/requests', noura.email, {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: 'Overtime policy for Ramadan',
      description: 'Does the new overtime policy comply with the labour law?',
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    });

    const res = await reassign(created.json().id, acme.gc.email, acme.handlerTwo.id);

    expect(res.statusCode).toBe(409);
    assertMatchesContract('reassignRequest', res);
    expect(res.json().code).toBe('invalid_transition');
  });

  it('answers 403 to the assigned handler and to the requester', async () => {
    const id = await assigned();

    for (const email of [acme.handlerOne.email, noura.email]) {
      const res = await reassign(id, email, acme.handlerTwo.id);
      expect(res.statusCode).toBe(403);
      assertMatchesContract('reassignRequest', res);
      expect(res.json().code).toBe('forbidden');
    }
  });

  it('answers 422 handler_not_eligible for a user who may not work, and for the requester', async () => {
    const id = await assigned();

    const res = await reassign(id, acme.gc.email, noura.id);

    expect(res.statusCode).toBe(422);
    assertMatchesContract('reassignRequest', res);
    expect(res.json().errors).toEqual([{ field: 'handlerId', code: 'handler_not_eligible' }]);
  });

  it('answers 422 invalid_value when the request is already theirs', async () => {
    const id = await assigned();

    const res = await reassign(id, acme.gc.email, acme.handlerOne.id);

    expect(res.statusCode).toBe(422);
    assertMatchesContract('reassignRequest', res);
    expect(res.json().errors).toEqual([{ field: 'handlerId', code: 'invalid_value' }]);
  });

  it("answers 404 to another tenant's GC", async () => {
    const id = await assigned();

    const res = await reassign(id, globex.gc.email, globex.handlerOne.id);

    expect(res.statusCode).toBe(404);
    assertMatchesContract('reassignRequest', res);
    expect(res.json().code).toBe('not_found');
  });

  it('answers 401 with no session', async () => {
    const id = await assigned();

    const res = await reassign(id, null, acme.handlerTwo.id);

    expect(res.statusCode).toBe(401);
  });
});

describe('POST /requests/{id}/change-requester', () => {
  let acme: Awaited<ReturnType<typeof makeTenant>>;
  let globex: Awaited<ReturnType<typeof makeTenant>>;
  let noura: Awaited<ReturnType<typeof addRequester>>;
  let sara: Awaited<ReturnType<typeof addRequester>>;

  beforeAll(async () => {
    acme = await makeTenant(t.deps, { domain: `change-req-${randomUUID()}.sa` });
    globex = await makeTenant(t.deps, { domain: `change-req-other-${randomUUID()}.sa` });
    noura = await addRequester(t.deps, acme, 'Noura');
    sara = await addRequester(t.deps, acme, 'Sara');
  });

  const send = async (
    method: 'GET' | 'POST',
    url: string,
    email: string | null,
    payload?: Record<string, unknown>,
  ) =>
    app.inject({
      method,
      url: `/api${url}`,
      ...(payload ? { payload } : {}),
      headers: {
        origin: t.deps.config.APP_BASE_URL,
        ...(email ? { cookie: await cookieFor(email) } : {}),
      },
    });

  /** Sara's legal_opinion, waiting for triage. */
  async function waiting() {
    const created = await send('POST', '/requests', sara.email, {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: 'Overtime policy for Ramadan',
      description: 'Does the new overtime policy comply with the labour law?',
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    });
    return created.json().id as string;
  }

  const change = (id: string, email: string | null, body: { email: string; name: string | null }) =>
    send('POST', `/requests/${id}/change-requester`, email, body);

  it('answers 200 with the request detail for the new requester, and Sara then reads 404', async () => {
    const id = await waiting();

    const res = await change(id, acme.gc.email, { email: noura.email, name: null });

    expect(res.statusCode).toBe(200);
    assertMatchesContract('changeRequester', res);
    expect(res.json()).toMatchObject({ id, requester: { id: noura.id } });
    const asNoura = await send('GET', `/requests/${id}`, noura.email);
    expect(asNoura.statusCode).toBe(200);
    const asSara = await send('GET', `/requests/${id}`, sara.email);
    expect(asSara.statusCode).toBe(404);
    assertMatchesContract('getRequest', asSara);
  });

  it('lists change_requester for the GC on a request waiting for triage', async () => {
    const id = await waiting();

    const res = await send('GET', `/requests/${id}`, acme.gc.email);

    expect(res.json().allowedActions).toContain('change_requester');
    const asRequester = await send('GET', `/requests/${id}`, sara.email);
    expect(asRequester.json().allowedActions).not.toContain('change_requester');
  });

  it('writes request.requester_changed in the history with both requesters as people', async () => {
    const id = await waiting();
    await change(id, acme.gc.email, { email: noura.email, name: null });

    const res = await send('GET', `/requests/${id}/history`, acme.gc.email);

    expect(res.statusCode).toBe(200);
    assertMatchesContract('getRequestHistory', res);
    const event = res
      .json()
      .items.find((i: { action: string }) => i.action === 'request.requester_changed');
    expect(event.data).toEqual({
      fromRequester: { id: sara.id, name: 'Sara', erased: false },
      toRequester: { id: noura.id, name: 'Noura', erased: false },
    });
  });

  it('answers 422 for a new address without a name and an unregistered domain', async () => {
    const id = await waiting();

    const noName = await change(id, acme.gc.email, {
      email: `new-${randomUUID()}@${acme.domain}`,
      name: null,
    });
    const unregistered = await change(id, acme.gc.email, {
      email: `x@unregistered-${randomUUID()}.sa`,
      name: 'X',
    });

    expect(noName.statusCode).toBe(422);
    assertMatchesContract('changeRequester', noName);
    expect(noName.json().errors).toEqual([{ field: 'name', code: 'required' }]);
    expect(unregistered.statusCode).toBe(422);
    assertMatchesContract('changeRequester', unregistered);
    expect(unregistered.json().errors).toEqual([{ field: 'email', code: 'domain_not_registered' }]);
  });

  it('answers 409 on a closed request', async () => {
    const id = await waiting();
    await send('POST', `/requests/${id}/withdraw`, sara.email);

    const res = await change(id, acme.gc.email, { email: noura.email, name: null });

    expect(res.statusCode).toBe(409);
    assertMatchesContract('changeRequester', res);
    expect(res.json().code).toBe('invalid_transition');
  });

  it('answers 403 to the requester, 404 to another tenant, and 401 with no session', async () => {
    const id = await waiting();

    const requester = await change(id, sara.email, { email: noura.email, name: null });
    const other = await change(id, globex.gc.email, { email: globex.gc.email, name: null });
    const anonymous = await change(id, null, { email: noura.email, name: null });

    expect(requester.statusCode).toBe(403);
    assertMatchesContract('changeRequester', requester);
    expect(other.statusCode).toBe(404);
    assertMatchesContract('changeRequester', other);
    expect(anonymous.statusCode).toBe(401);
  });

  it('answers 422 for a body that is not an email', async () => {
    const id = await waiting();

    const res = await send('POST', `/requests/${id}/change-requester`, acme.gc.email, {
      email: 'not-an-email',
      name: null,
    });

    expect(res.statusCode).toBe(422);
    assertMatchesContract('changeRequester', res);
  });
});

describe('DELETE /requests/{id}', () => {
  let acme: Awaited<ReturnType<typeof makeTenant>>;
  let globex: Awaited<ReturnType<typeof makeTenant>>;
  let noura: Awaited<ReturnType<typeof addRequester>>;

  beforeAll(async () => {
    acme = await makeTenant(t.deps, { domain: `delete-${randomUUID()}.sa` });
    globex = await makeTenant(t.deps, { domain: `delete-other-${randomUUID()}.sa` });
    noura = await addRequester(t.deps, acme, 'Noura');
  });

  const send = async (method: 'GET' | 'POST' | 'DELETE', url: string, email: string | null) =>
    app.inject({
      method,
      url: `/api${url}`,
      headers: {
        origin: t.deps.config.APP_BASE_URL,
        ...(email ? { cookie: await cookieFor(email) } : {}),
      },
    });

  /** Noura's legal_opinion, waiting for triage, or withdrawn by her. */
  async function submitted(withdrawn: boolean) {
    const created = await app.inject({
      method: 'POST',
      url: '/api/requests',
      payload: {
        serviceType: 'legal_opinion',
        priority: 'normal',
        urgentReason: null,
        subject: 'Overtime policy for Ramadan',
        description: 'Does the new overtime policy comply with the labour law?',
        attachmentIds: [],
        onBehalfOf: null,
        acceptNow: null,
      },
      headers: { origin: t.deps.config.APP_BASE_URL, cookie: await cookieFor(noura.email) },
    });
    const id = created.json().id as string;
    if (withdrawn) await send('POST', `/requests/${id}/withdraw`, noura.email);
    return id;
  }

  it('answers 204 with no body, and the request is then 404 for everyone', async () => {
    const id = await submitted(true);

    const res = await send('DELETE', `/requests/${id}`, acme.gc.email);

    expect(res.statusCode).toBe(204);
    assertMatchesContract('deleteRequest', res);
    expect(res.body).toBe('');
    expect((await send('GET', `/requests/${id}`, acme.gc.email)).statusCode).toBe(404);
    expect((await send('GET', `/requests/${id}`, noura.email)).statusCode).toBe(404);
  });

  it('lists delete for the GC on a closed request only', async () => {
    const closed = await submitted(true);
    const waiting = await submitted(false);

    const onClosed = await send('GET', `/requests/${closed}`, acme.gc.email);
    const onWaiting = await send('GET', `/requests/${waiting}`, acme.gc.email);
    const asRequester = await send('GET', `/requests/${closed}`, noura.email);

    expect(onClosed.json().allowedActions).toContain('delete');
    expect(onWaiting.json().allowedActions).not.toContain('delete');
    expect(asRequester.json().allowedActions).not.toContain('delete');
  });

  it('answers 409 on a request that is not closed', async () => {
    const id = await submitted(false);

    const res = await send('DELETE', `/requests/${id}`, acme.gc.email);

    expect(res.statusCode).toBe(409);
    assertMatchesContract('deleteRequest', res);
    expect(res.json().code).toBe('invalid_transition');
  });

  it('answers 403 to the requester and a handler, 404 to another tenant, and 401 with no session', async () => {
    const id = await submitted(true);

    const requester = await send('DELETE', `/requests/${id}`, noura.email);
    const handler = await send('DELETE', `/requests/${id}`, acme.handlerOne.email);
    const other = await send('DELETE', `/requests/${id}`, globex.gc.email);
    const anonymous = await send('DELETE', `/requests/${id}`, null);

    expect(requester.statusCode).toBe(403);
    assertMatchesContract('deleteRequest', requester);
    expect(handler.statusCode).toBe(404);
    assertMatchesContract('deleteRequest', handler);
    expect(other.statusCode).toBe(404);
    assertMatchesContract('deleteRequest', other);
    expect(anonymous.statusCode).toBe(401);
  });
});

describe('POST /requests/{id}/close', () => {
  let acme: Awaited<ReturnType<typeof makeTenant>>;
  let globex: Awaited<ReturnType<typeof makeTenant>>;
  let noura: Awaited<ReturnType<typeof addRequester>>;

  beforeAll(async () => {
    acme = await makeTenant(t.deps, { domain: `close-${randomUUID()}.sa` });
    globex = await makeTenant(t.deps, { domain: `close-other-${randomUUID()}.sa` });
    noura = await addRequester(t.deps, acme, 'Noura');
  });

  /** Noura's legal_opinion, accepted for handler one, so it is open at Assigned. */
  async function assigned() {
    const created = await app.inject({
      method: 'POST',
      url: '/api/requests',
      payload: {
        serviceType: 'legal_opinion',
        priority: 'normal',
        urgentReason: null,
        subject: 'Overtime policy for Ramadan',
        description: 'Does the new overtime policy comply with the labour law?',
        attachmentIds: [],
        onBehalfOf: null,
        acceptNow: null,
      },
      headers: { origin: t.deps.config.APP_BASE_URL, cookie: await cookieFor(noura.email) },
    });
    const id = created.json().id as string;
    await app.inject({
      method: 'POST',
      url: `/api/requests/${id}/accept`,
      payload: { handlerId: acme.handlerOne.id },
      headers: { origin: t.deps.config.APP_BASE_URL, cookie: await cookieFor(acme.gc.email) },
    });
    return id;
  }

  const close = async (id: string, email: string | null, payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: `/api/requests/${id}/close`,
      payload,
      headers: {
        origin: t.deps.config.APP_BASE_URL,
        ...(email ? { cookie: await cookieFor(email) } : {}),
      },
    });

  it('answers 200 with the closed request, no clock, and the outcome', async () => {
    const id = await assigned();

    const res = await close(id, acme.handlerOne.email, { outcome: 'withdrawn' });

    expect(res.statusCode).toBe(200);
    assertMatchesContract('closeRequest', res);
    expect(res.json()).toMatchObject({
      id,
      state: 'closed',
      stageKey: 'closed',
      outcome: 'withdrawn',
      closedAt: expect.any(String),
      clock: null,
      allowedActions: [],
    });
  });

  it('answers 409 invalid_transition to completed from a stage that does not allow it', async () => {
    const id = await assigned();

    const res = await close(id, acme.handlerOne.email, { outcome: 'completed' });

    expect(res.statusCode).toBe(409);
    assertMatchesContract('closeRequest', res);
    expect(res.json().code).toBe('invalid_transition');
  });

  it('answers 409 invalid_transition to a request that is already closed', async () => {
    const id = await assigned();
    await close(id, acme.handlerOne.email, { outcome: 'withdrawn' });

    const res = await close(id, acme.handlerOne.email, { outcome: 'withdrawn' });

    expect(res.statusCode).toBe(409);
    assertMatchesContract('closeRequest', res);
  });

  it('answers 400 to an outcome the contract does not list', async () => {
    const id = await assigned();

    const res = await close(id, acme.handlerOne.email, { outcome: 'cancelled' });

    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(res.statusCode).toBeLessThan(500);
    assertMatchesContract('closeRequest', res);
  });

  it('answers 403 to the GC, who can see the request but is not its handler', async () => {
    const id = await assigned();

    const res = await close(id, acme.gc.email, { outcome: 'withdrawn' });

    expect(res.statusCode).toBe(403);
    assertMatchesContract('closeRequest', res);
    expect(res.json().code).toBe('forbidden');
  });

  it("answers 404 to another tenant's GC", async () => {
    const id = await assigned();

    const res = await close(id, globex.gc.email, { outcome: 'withdrawn' });

    expect(res.statusCode).toBe(404);
    assertMatchesContract('closeRequest', res);
    expect(res.json().code).toBe('not_found');
  });

  it('answers 401 with no session', async () => {
    const id = await assigned();

    const res = await close(id, null, { outcome: 'withdrawn' });

    expect(res.statusCode).toBe(401);
  });
});

describe('POST /requests/{id}/withdraw', () => {
  let acme: Awaited<ReturnType<typeof makeTenant>>;
  let globex: Awaited<ReturnType<typeof makeTenant>>;
  let noura: Awaited<ReturnType<typeof addRequester>>;

  beforeAll(async () => {
    acme = await makeTenant(t.deps, { domain: `withdraw-${randomUUID()}.sa` });
    globex = await makeTenant(t.deps, { domain: `withdraw-other-${randomUUID()}.sa` });
    noura = await addRequester(t.deps, acme, 'Noura');
  });

  /** Noura's legal_opinion, waiting for triage; with `handlerId`, accepted so it is open. */
  async function submitted(handlerId: string | null) {
    const created = await app.inject({
      method: 'POST',
      url: '/api/requests',
      payload: {
        serviceType: 'legal_opinion',
        priority: 'normal',
        urgentReason: null,
        subject: 'Overtime policy for Ramadan',
        description: 'Does the new overtime policy comply with the labour law?',
        attachmentIds: [],
        onBehalfOf: null,
        acceptNow: null,
      },
      headers: { origin: t.deps.config.APP_BASE_URL, cookie: await cookieFor(noura.email) },
    });
    const id = created.json().id as string;
    if (handlerId)
      await app.inject({
        method: 'POST',
        url: `/api/requests/${id}/accept`,
        payload: { handlerId },
        headers: { origin: t.deps.config.APP_BASE_URL, cookie: await cookieFor(acme.gc.email) },
      });
    return id;
  }

  const withdraw = async (id: string, email: string | null) =>
    app.inject({
      method: 'POST',
      url: `/api/requests/${id}/withdraw`,
      headers: {
        origin: t.deps.config.APP_BASE_URL,
        ...(email ? { cookie: await cookieFor(email) } : {}),
      },
    });

  it('answers 200 with the closed request, no clock, and the outcome, from an open stage', async () => {
    const id = await submitted(acme.handlerOne.id);

    const res = await withdraw(id, noura.email);

    expect(res.statusCode).toBe(200);
    assertMatchesContract('withdrawRequest', res);
    expect(res.json()).toMatchObject({
      id,
      state: 'closed',
      stageKey: 'closed',
      outcome: 'withdrawn',
      closedAt: expect.any(String),
      clock: null,
      allowedActions: [],
    });
  });

  it('answers 200 from triage, with the request never accepted', async () => {
    const id = await submitted(null);

    const res = await withdraw(id, noura.email);

    expect(res.statusCode).toBe(200);
    assertMatchesContract('withdrawRequest', res);
    expect(res.json()).toMatchObject({
      state: 'closed',
      stageKey: 'closed',
      outcome: 'withdrawn',
      acceptedAt: null,
      handler: null,
      clock: null,
    });
  });

  it('answers 409 invalid_transition to a request that is already closed', async () => {
    const id = await submitted(acme.handlerOne.id);
    await withdraw(id, noura.email);

    const res = await withdraw(id, noura.email);

    expect(res.statusCode).toBe(409);
    assertMatchesContract('withdrawRequest', res);
    expect(res.json().code).toBe('invalid_transition');
  });

  it('answers 409 invalid_transition to a rejected request', async () => {
    const id = await submitted(null);
    await app.inject({
      method: 'POST',
      url: `/api/requests/${id}/reject`,
      payload: { reason: 'Out of scope for the legal team' },
      headers: { origin: t.deps.config.APP_BASE_URL, cookie: await cookieFor(acme.gc.email) },
    });

    const res = await withdraw(id, noura.email);

    expect(res.statusCode).toBe(409);
    assertMatchesContract('withdrawRequest', res);
    expect(res.json().code).toBe('invalid_transition');
  });

  it('answers 403 to the handler, who can see the request but is not its requester', async () => {
    const id = await submitted(acme.handlerOne.id);

    const res = await withdraw(id, acme.handlerOne.email);

    expect(res.statusCode).toBe(403);
    assertMatchesContract('withdrawRequest', res);
    expect(res.json().code).toBe('forbidden');
  });

  it("answers 404 to another tenant's GC", async () => {
    const id = await submitted(null);

    const res = await withdraw(id, globex.gc.email);

    expect(res.statusCode).toBe(404);
    assertMatchesContract('withdrawRequest', res);
    expect(res.json().code).toBe('not_found');
  });

  it('answers 401 with no session', async () => {
    const id = await submitted(null);

    const res = await withdraw(id, null);

    expect(res.statusCode).toBe(401);
  });
});

describe('POST /requests/{id}/court-wait and /court-resume', () => {
  let acme: Awaited<ReturnType<typeof makeTenant>>;
  let globex: Awaited<ReturnType<typeof makeTenant>>;
  let noura: Awaited<ReturnType<typeof addRequester>>;

  beforeAll(async () => {
    acme = await makeTenant(t.deps, { domain: `court-${randomUUID()}.sa` });
    globex = await makeTenant(t.deps, { domain: `court-other-${randomUUID()}.sa` });
    noura = await addRequester(t.deps, acme, 'Noura');
  });

  const headers = async (email: string | null) => ({
    origin: t.deps.config.APP_BASE_URL,
    ...(email ? { cookie: await cookieFor(email) } : {}),
  });

  /** Noura's request of `serviceType`, confirmed by the GC and accepted for handler one. */
  async function assigned(serviceType: 'litigation_case' | 'legal_opinion' = 'litigation_case') {
    const created = await app.inject({
      method: 'POST',
      url: '/api/requests',
      payload: {
        serviceType: 'legal_opinion',
        priority: 'normal',
        urgentReason: null,
        subject: 'Overtime policy for Ramadan',
        description: 'Does the new overtime policy comply with the labour law?',
        attachmentIds: [],
        onBehalfOf: null,
        acceptNow: null,
      },
      headers: await headers(noura.email),
    });
    const id = created.json().id as string;
    if (serviceType !== 'legal_opinion')
      await app.inject({
        method: 'POST',
        url: `/api/requests/${id}/edit`,
        payload: {
          serviceType,
          priority: 'normal',
          urgentReason: null,
          subject: 'Overtime policy for Ramadan',
          description: 'Does the new overtime policy comply with the labour law?',
        },
        headers: await headers(acme.gc.email),
      });
    await app.inject({
      method: 'POST',
      url: `/api/requests/${id}/accept`,
      payload: { handlerId: acme.handlerOne.id },
      headers: await headers(acme.gc.email),
    });
    return id;
  }

  const wait = async (id: string, email: string | null, payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: `/api/requests/${id}/court-wait`,
      payload,
      headers: await headers(email),
    });

  const resume = async (id: string, email: string | null) =>
    app.inject({
      method: 'POST',
      url: `/api/requests/${id}/court-resume`,
      headers: await headers(email),
    });

  const HEARING = { nextHearingDate: '2099-12-14' };

  it('court-wait answers 200 with the clock paused on the court and both court actions offered', async () => {
    const id = await assigned();

    const res = await wait(id, acme.handlerOne.email, HEARING);

    expect(res.statusCode).toBe(200);
    assertMatchesContract('startCourtWait', res);
    const body = res.json();
    expect(body.clock).toMatchObject({
      deadlineAt: null,
      pause: { kind: 'court', since: expect.any(String), nextHearingDate: '2099-12-14' },
    });
    expect(body.allowedActions).toEqual(expect.arrayContaining(['court_wait', 'court_resume']));
  });

  it('court-wait again answers 200, moving the date and keeping since', async () => {
    const id = await assigned();
    const first = await wait(id, acme.handlerOne.email, HEARING);

    const res = await wait(id, acme.handlerOne.email, { nextHearingDate: '2100-01-20' });

    expect(res.statusCode).toBe(200);
    assertMatchesContract('startCourtWait', res);
    expect(res.json().clock.pause).toEqual({
      ...first.json().clock.pause,
      nextHearingDate: '2100-01-20',
    });
  });

  it('allowedActions offers court_wait on a litigation_case and not on a legal_opinion', async () => {
    const litigation = await assigned();
    const opinion = await assigned('legal_opinion');
    const detail = async (id: string) =>
      (
        await app.inject({
          method: 'GET',
          url: `/api/requests/${id}`,
          headers: await headers(acme.handlerOne.email),
        })
      ).json();

    expect((await detail(litigation)).allowedActions).toContain('court_wait');
    expect((await detail(litigation)).allowedActions).not.toContain('court_resume');
    expect((await detail(opinion)).allowedActions).not.toContain('court_wait');
  });

  it('court-wait answers 409 invalid_transition on a legal_opinion', async () => {
    const id = await assigned('legal_opinion');

    const res = await wait(id, acme.handlerOne.email, HEARING);

    expect(res.statusCode).toBe(409);
    assertMatchesContract('startCourtWait', res);
    expect(res.json().code).toBe('invalid_transition');
  });

  it('court-wait answers 409 already_paused while a question is open', async () => {
    const id = await assigned();
    await app.inject({
      method: 'POST',
      url: `/api/requests/${id}/messages`,
      payload: {
        kind: 'question',
        body: 'Which court?',
        attachmentIds: [],
        answersMessageId: null,
      },
      headers: await headers(acme.handlerOne.email),
    });

    const res = await wait(id, acme.handlerOne.email, HEARING);

    expect(res.statusCode).toBe(409);
    assertMatchesContract('startCourtWait', res);
    expect(res.json().code).toBe('already_paused');
  });

  it.each([
    ['a missing date', {}, 'required'],
    ['a badly formed date', { nextHearingDate: '14/12/2099' }, 'invalid_format'],
    ['a date before today', { nextHearingDate: '2000-01-01' }, 'invalid_value'],
  ])('court-wait answers 422 for %s', async (_label, payload, code) => {
    const id = await assigned();

    const res = await wait(id, acme.handlerOne.email, payload);

    expect(res.statusCode).toBe(422);
    assertMatchesContract('startCourtWait', res);
    expect(res.json().errors).toEqual([{ field: 'nextHearingDate', code }]);
  });

  it('court-wait answers 403 to the GC, who can see the request but is not its handler', async () => {
    const id = await assigned();

    const res = await wait(id, acme.gc.email, HEARING);

    expect(res.statusCode).toBe(403);
    assertMatchesContract('startCourtWait', res);
    expect(res.json().code).toBe('forbidden');
  });

  it("court-wait answers 404 to another tenant's GC", async () => {
    const id = await assigned();

    const res = await wait(id, globex.gc.email, HEARING);

    expect(res.statusCode).toBe(404);
    assertMatchesContract('startCourtWait', res);
  });

  it('court-wait answers 401 with no session', async () => {
    const id = await assigned();

    expect((await wait(id, null, HEARING)).statusCode).toBe(401);
  });

  it('court-resume answers 200 with the clock running again', async () => {
    const id = await assigned();
    await wait(id, acme.handlerOne.email, HEARING);

    const res = await resume(id, acme.handlerOne.email);

    expect(res.statusCode).toBe(200);
    assertMatchesContract('endCourtWait', res);
    expect(res.json().clock.pause).toBeNull();
    expect(res.json().clock.deadlineAt).not.toBeNull();
    expect(res.json().allowedActions).not.toContain('court_resume');
  });

  it('court-resume answers 409 invalid_transition with no court wait open', async () => {
    const id = await assigned();

    const res = await resume(id, acme.handlerOne.email);

    expect(res.statusCode).toBe(409);
    assertMatchesContract('endCourtWait', res);
    expect(res.json().code).toBe('invalid_transition');
  });

  it('court-resume answers 403 to the GC, whether or not a court wait is open', async () => {
    const id = await assigned();
    await wait(id, acme.handlerOne.email, HEARING);

    const res = await resume(id, acme.gc.email);

    expect(res.statusCode).toBe(403);
    assertMatchesContract('endCourtWait', res);
    expect(res.json().code).toBe('forbidden');
  });

  it("court-resume answers 404 to another tenant's GC", async () => {
    const id = await assigned();

    const res = await resume(id, globex.gc.email);

    expect(res.statusCode).toBe(404);
    assertMatchesContract('endCourtWait', res);
  });

  it('court-resume answers 401 with no session', async () => {
    const id = await assigned();

    expect((await resume(id, null)).statusCode).toBe(401);
  });
});

describe('messages routes', () => {
  let acme: Awaited<ReturnType<typeof makeTenant>>;
  let globex: Awaited<ReturnType<typeof makeTenant>>;
  let noura: Awaited<ReturnType<typeof addRequester>>;
  let requestId: string;

  const headers = async (email: string | null) => ({
    origin: t.deps.config.APP_BASE_URL,
    ...(email ? { cookie: await cookieFor(email) } : {}),
  });

  const postAs = async (id: string, email: string | null, payload: object) =>
    app.inject({
      method: 'POST',
      url: `/api/requests/${id}/messages`,
      payload,
      headers: await headers(email),
    });

  const listAs = async (id: string, email: string | null, query = '') =>
    app.inject({
      method: 'GET',
      url: `/api/requests/${id}/messages${query}`,
      headers: await headers(email),
    });

  const thread = (body: string, attachmentIds: string[] = []) => ({
    kind: 'thread',
    body,
    attachmentIds,
    answersMessageId: null,
  });
  const note = (body: string) => ({ ...thread(body), kind: 'internal_note' });

  async function submitAssigned() {
    const created = await app.inject({
      method: 'POST',
      url: '/api/requests',
      payload: {
        serviceType: 'legal_opinion',
        priority: 'normal',
        urgentReason: null,
        subject: 'Overtime policy for Ramadan',
        description: 'Does the new overtime policy comply with the labour law?',
        attachmentIds: [],
        onBehalfOf: null,
        acceptNow: null,
      },
      headers: await headers(noura.email),
    });
    const id = created.json().id as string;
    await app.inject({
      method: 'POST',
      url: `/api/requests/${id}/accept`,
      payload: { handlerId: acme.handlerOne.id },
      headers: await headers(acme.gc.email),
    });
    return id;
  }

  beforeAll(async () => {
    acme = await makeTenant(t.deps, { domain: `messages-${randomUUID()}.sa` });
    globex = await makeTenant(t.deps, { domain: `messages-other-${randomUUID()}.sa` });
    noura = await addRequester(t.deps, acme, 'Noura');
    requestId = await submitAssigned();
  });

  it('POST answers 201 with the message, its file, and a null sendBack', async () => {
    const file = await insertAttachment(t.deps.db, {
      tenantId: acme.tenantId,
      uploadedBy: noura.id,
      filename: 'offer.pdf',
      contentType: 'application/pdf',
      sizeBytes: 1024,
      storageKey: randomUUID(),
      uploadedAt: new Date('2026-11-25T08:00:00Z'),
    });

    const res = await postAs(requestId, noura.email, thread('The signed offer.', [file.id]));

    expect(res.statusCode).toBe(201);
    assertMatchesContract('postMessage', res);
    expect(res.json()).toMatchObject({
      kind: 'thread',
      body: 'The signed offer.',
      author: { id: noura.id },
      sendBack: null,
      answersMessageId: null,
      attachments: [{ id: file.id, filename: 'offer.pdf' }],
    });
    const detail = await app.inject({
      method: 'GET',
      url: `/api/requests/${requestId}`,
      headers: await headers(noura.email),
    });
    expect(detail.json().attachments).toEqual([]);
  });

  it('POST answers 403 to a requester posting an internal note or a question', async () => {
    for (const payload of [note('Not for me'), { ...thread('Why?'), kind: 'question' }]) {
      const res = await postAs(requestId, noura.email, payload);
      expect(res.statusCode).toBe(403);
      assertMatchesContract('postMessage', res);
      expect(res.json().code).toBe('forbidden');
    }
  });

  it('POST lets the handler ask a question: 201, then 409 question_already_open, and the requester sees it', async () => {
    const question = { ...thread('Please send the offer'), kind: 'question' };
    const first = await postAs(requestId, acme.handlerOne.email, question);
    expect(first.statusCode).toBe(201);
    assertMatchesContract('postMessage', first);
    expect(first.json()).toMatchObject({ kind: 'question', answersMessageId: null });

    const second = await postAs(requestId, acme.handlerOne.email, question);
    expect(second.statusCode).toBe(409);
    assertMatchesContract('postMessage', second);
    expect(second.json().code).toBe('question_already_open');

    const seen = await app.inject({
      method: 'GET',
      url: `/api/requests/${requestId}`,
      headers: await headers(noura.email),
    });
    expect(seen.json().openQuestion).toMatchObject({ messageId: first.json().id });
    expect(seen.json().clock).toBeNull();
  });

  it('POST lets the requester answer the open question: 201, the question closes, and a second answer is 409', async () => {
    const requestId = await submitAssigned();
    const asked = await postAs(requestId, acme.handlerOne.email, {
      ...thread('Please send the offer'),
      kind: 'question',
    });
    const questionId = asked.json().id;

    const answered = await postAs(requestId, noura.email, {
      ...thread('Attached'),
      kind: 'answer',
      answersMessageId: questionId,
    });
    expect(answered.statusCode).toBe(201);
    assertMatchesContract('postMessage', answered);
    expect(answered.json()).toMatchObject({
      kind: 'answer',
      answersMessageId: questionId,
      author: { id: noura.id },
    });
    const seen = await app.inject({
      method: 'GET',
      url: `/api/requests/${requestId}`,
      headers: await headers(noura.email),
    });
    expect(seen.json().openQuestion).toBeNull();

    const again = await postAs(requestId, noura.email, {
      ...thread('Again'),
      kind: 'answer',
      answersMessageId: questionId,
    });
    expect(again.statusCode).toBe(409);
    assertMatchesContract('postMessage', again);
    expect(again.json().code).toBe('invalid_transition');
  });

  it('POST answers 403 to the handler answering, and 422 for an answer naming another message', async () => {
    const requestId = await submitAssigned();
    const asked = await postAs(requestId, acme.handlerOne.email, {
      ...thread('Please send the offer'),
      kind: 'question',
    });
    const forbidden = await postAs(requestId, acme.handlerOne.email, {
      ...thread('Self'),
      kind: 'answer',
      answersMessageId: asked.json().id,
    });
    expect(forbidden.statusCode).toBe(403);
    assertMatchesContract('postMessage', forbidden);

    const wrong = await postAs(requestId, noura.email, {
      ...thread('Hi'),
      kind: 'answer',
      answersMessageId: randomUUID(),
    });
    expect(wrong.statusCode).toBe(422);
    assertMatchesContract('postMessage', wrong);
    expect(wrong.json().errors).toEqual([{ field: 'answersMessageId', code: 'invalid_value' }]);
  });

  it('POST answers 422 for a blank body, a bad attachment, and an answersMessageId', async () => {
    const blank = await postAs(requestId, noura.email, thread('   '));
    expect(blank.statusCode).toBe(422);
    assertMatchesContract('postMessage', blank);
    expect(blank.json().errors).toEqual([{ field: 'body', code: 'required' }]);

    const empty = await postAs(requestId, noura.email, thread(''));
    expect(empty.statusCode).toBe(422);
    assertMatchesContract('postMessage', empty);
    expect(empty.json().errors).toEqual([{ field: 'body', code: 'too_short' }]);

    const bad = await postAs(requestId, noura.email, thread('Hi', [randomUUID()]));
    expect(bad.statusCode).toBe(422);
    assertMatchesContract('postMessage', bad);
    expect(bad.json().errors).toEqual([
      { field: 'attachmentIds.0', code: 'attachment_not_usable' },
    ]);

    const answers = await postAs(requestId, noura.email, {
      ...thread('Hi'),
      answersMessageId: randomUUID(),
    });
    expect(answers.statusCode).toBe(422);
    assertMatchesContract('postMessage', answers);
    expect(answers.json().errors).toEqual([{ field: 'answersMessageId', code: 'invalid_value' }]);
  });

  it('POST answers 409 on a closed request', async () => {
    const id = await submitAssigned();
    await app.inject({
      method: 'POST',
      url: `/api/requests/${id}/withdraw`,
      headers: await headers(noura.email),
    });

    const res = await postAs(id, noura.email, thread('Too late'));

    expect(res.statusCode).toBe(409);
    assertMatchesContract('postMessage', res);
    expect(res.json().code).toBe('invalid_transition');
  });

  it("POST and GET answer 404 to another tenant's GC, and 401 with no session", async () => {
    const posted = await postAs(requestId, globex.gc.email, thread('Hello'));
    expect(posted.statusCode).toBe(404);
    assertMatchesContract('postMessage', posted);
    const listed = await listAs(requestId, globex.gc.email);
    expect(listed.statusCode).toBe(404);
    assertMatchesContract('listMessages', listed);
    expect((await postAs(requestId, null, thread('Hello'))).statusCode).toBe(401);
    expect((await listAs(requestId, null)).statusCode).toBe(401);
  });

  it('GET gives the requester the thread without notes and the handler both, across two pages', async () => {
    const id = await submitAssigned();
    await postAs(id, noura.email, thread('One'));
    await postAs(id, acme.handlerOne.email, note('Internal two'));
    await postAs(id, acme.handlerOne.email, thread('Three'));
    await postAs(id, acme.gc.email, note('Internal four'));
    await postAs(id, noura.email, thread('Five'));

    const mine = await listAs(id, noura.email);
    expect(mine.statusCode).toBe(200);
    assertMatchesContract('listMessages', mine);
    expect(mine.json().items.map((m: { body: string }) => m.body)).toEqual([
      'One',
      'Three',
      'Five',
    ]);

    const first = await listAs(id, acme.handlerOne.email, '?limit=3');
    assertMatchesContract('listMessages', first);
    expect(first.json().items.map((m: { body: string }) => m.body)).toEqual([
      'One',
      'Internal two',
      'Three',
    ]);
    const second = await listAs(
      id,
      acme.handlerOne.email,
      `?limit=3&cursor=${first.json().nextCursor}`,
    );
    assertMatchesContract('listMessages', second);
    expect(second.json().items.map((m: { body: string }) => m.body)).toEqual([
      'Internal four',
      'Five',
    ]);
    expect(second.json().nextCursor).toBeNull();

    const badCursor = await listAs(id, acme.handlerOne.email, '?cursor=nonsense');
    expect(badCursor.statusCode).toBe(422);
    assertMatchesContract('listMessages', badCursor);
  });

  it.each(['-010000-01-01T00:00:00.000Z', '2020'])(
    'answers 422, not 500, for a cursor of the right list with the date %s',
    async (at) => {
      const forged = Buffer.from(JSON.stringify({ o: 'messages', at, id: randomUUID() })).toString(
        'base64url',
      );

      const res = await listAs(requestId, acme.gc.email, `?cursor=${forged}`);

      expect(res.statusCode).toBe(422);
      assertMatchesContract('listMessages', res);
      expect(res.json().errors).toEqual([{ field: 'cursor', code: 'invalid_value' }]);
    },
  );
});

describe('POST /requests/{id}/approve', () => {
  let acme: Awaited<ReturnType<typeof makeTenant>>;
  let globex: Awaited<ReturnType<typeof makeTenant>>;
  let noura: Awaited<ReturnType<typeof addRequester>>;
  let outgoing: Awaited<ReturnType<typeof addUser>>;

  beforeAll(async () => {
    acme = await makeTenant(t.deps, { domain: `approve-${randomUUID()}.sa` });
    globex = await makeTenant(t.deps, { domain: `approve-other-${randomUUID()}.sa` });
    noura = await addRequester(t.deps, acme, 'Noura');
    // An outgoing GC is a GC whose grant has an end date (FR-8.10); a handler stands in for the base role.
    outgoing = await addUser(t.deps, acme, 'Salma', 'handler');
    await t.deps.db
      .insertInto('role_grants')
      .values({
        tenant_id: acme.tenantId,
        user_id: outgoing.id,
        role: 'outgoing_gc',
        granted_at: new Date(),
        ends_at: new Date(Date.now() + 24 * 3_600_000),
      })
      .execute();
  });

  /**
   * Noura's request, accepted for `handlerId`, made a contract_review and put at `stageKey`.
   * A contract_review needs an attachment to submit, so it starts as a legal_opinion.
   */
  async function reviewAt(stageKey: string, handlerId = acme.handlerOne.id) {
    const created = await app.inject({
      method: 'POST',
      url: '/api/requests',
      payload: {
        serviceType: 'legal_opinion',
        priority: 'normal',
        urgentReason: null,
        subject: 'Supply contract with Najd Foods',
        description: 'Please review the liability clause before we sign.',
        attachmentIds: [],
        onBehalfOf: null,
        acceptNow: null,
      },
      headers: { origin: t.deps.config.APP_BASE_URL, cookie: await cookieFor(noura.email) },
    });
    const id = created.json().id as string;
    await app.inject({
      method: 'POST',
      url: `/api/requests/${id}/accept`,
      payload: { handlerId },
      headers: { origin: t.deps.config.APP_BASE_URL, cookie: await cookieFor(acme.gc.email) },
    });
    await t.deps.db
      .updateTable('requests')
      .set({ service_type: 'contract_review', stage_key: stageKey })
      .where('tenant_id', '=', acme.tenantId)
      .where('id', '=', id)
      .execute();
    return id;
  }

  const approve = async (id: string, email: string | null) =>
    app.inject({
      method: 'POST',
      url: `/api/requests/${id}/approve`,
      headers: {
        origin: t.deps.config.APP_BASE_URL,
        ...(email ? { cookie: await cookieFor(email) } : {}),
      },
    });

  it('answers 200 with the closed, completed request and no clock', async () => {
    const id = await reviewAt('approval');

    const res = await approve(id, acme.gc.email);

    expect(res.statusCode).toBe(200);
    assertMatchesContract('approveRequest', res);
    expect(res.json()).toMatchObject({
      id,
      state: 'closed',
      stageKey: 'closed',
      outcome: 'completed',
      closedAt: expect.any(String),
      clock: null,
      allowedActions: ['delete'],
    });
  });

  it('offers the GC approve in Approval, and the handler not', async () => {
    const id = await reviewAt('approval');
    const detail = async (email: string) =>
      (
        await app.inject({
          method: 'GET',
          url: `/api/requests/${id}`,
          headers: { cookie: await cookieFor(email) },
        })
      ).json().allowedActions as string[];

    expect(await detail(acme.gc.email)).toContain('approve');
    expect(await detail(acme.handlerOne.email)).not.toContain('approve');
  });

  it('lets the GC approve a request they handle themselves', async () => {
    const id = await reviewAt('approval', acme.gc.id);

    const res = await approve(id, acme.gc.email);

    expect(res.statusCode).toBe(200);
    assertMatchesContract('approveRequest', res);
  });

  it('answers 409 not_in_approval to a request at another stage', async () => {
    const id = await reviewAt('negotiation');

    const res = await approve(id, acme.gc.email);

    expect(res.statusCode).toBe(409);
    assertMatchesContract('approveRequest', res);
    expect(res.json().code).toBe('not_in_approval');
  });

  it('answers 403 to the assigned handler', async () => {
    const id = await reviewAt('approval');

    const res = await approve(id, acme.handlerOne.email);

    expect(res.statusCode).toBe(403);
    assertMatchesContract('approveRequest', res);
    expect(res.json().code).toBe('forbidden');
  });

  it('answers 403 to the requester', async () => {
    const id = await reviewAt('approval');

    const res = await approve(id, noura.email);

    expect(res.statusCode).toBe(403);
    assertMatchesContract('approveRequest', res);
  });

  it('answers 403 to the outgoing GC', async () => {
    const id = await reviewAt('approval');

    const res = await approve(id, outgoing.email);

    expect(res.statusCode).toBe(403);
    assertMatchesContract('approveRequest', res);
    expect(res.json().code).toBe('forbidden');
  });

  it("answers 404 to another tenant's GC", async () => {
    const id = await reviewAt('approval');

    const res = await approve(id, globex.gc.email);

    expect(res.statusCode).toBe(404);
    assertMatchesContract('approveRequest', res);
    expect(res.json().code).toBe('not_found');
  });

  it('answers 401 with no session', async () => {
    const id = await reviewAt('approval');

    const res = await approve(id, null);

    expect(res.statusCode).toBe(401);
  });
});

describe('POST /requests/{id}/send-back', () => {
  let acme: Awaited<ReturnType<typeof makeTenant>>;
  let globex: Awaited<ReturnType<typeof makeTenant>>;
  let noura: Awaited<ReturnType<typeof addRequester>>;
  let outgoing: Awaited<ReturnType<typeof addUser>>;

  beforeAll(async () => {
    acme = await makeTenant(t.deps, { domain: `send-back-${randomUUID()}.sa` });
    globex = await makeTenant(t.deps, { domain: `send-back-other-${randomUUID()}.sa` });
    noura = await addRequester(t.deps, acme, 'Noura');
    // An outgoing GC is a GC whose grant has an end date (FR-8.10); a handler stands in for the base role.
    outgoing = await addUser(t.deps, acme, 'Salma', 'handler');
    await t.deps.db
      .insertInto('role_grants')
      .values({
        tenant_id: acme.tenantId,
        user_id: outgoing.id,
        role: 'outgoing_gc',
        granted_at: new Date(),
        ends_at: new Date(Date.now() + 24 * 3_600_000),
      })
      .execute();
  });

  /**
   * Noura's request, accepted for `handlerId`, made a contract_review and put at `stageKey`.
   * A contract_review needs an attachment to submit, so it starts as a legal_opinion.
   */
  async function reviewAt(stageKey: string, handlerId = acme.handlerOne.id) {
    const created = await app.inject({
      method: 'POST',
      url: '/api/requests',
      payload: {
        serviceType: 'legal_opinion',
        priority: 'normal',
        urgentReason: null,
        subject: 'Supply contract with Najd Foods',
        description: 'Please review the liability clause before we sign.',
        attachmentIds: [],
        onBehalfOf: null,
        acceptNow: null,
      },
      headers: { origin: t.deps.config.APP_BASE_URL, cookie: await cookieFor(noura.email) },
    });
    const id = created.json().id as string;
    await app.inject({
      method: 'POST',
      url: `/api/requests/${id}/accept`,
      payload: { handlerId },
      headers: { origin: t.deps.config.APP_BASE_URL, cookie: await cookieFor(acme.gc.email) },
    });
    await t.deps.db
      .updateTable('requests')
      .set({ service_type: 'contract_review', stage_key: stageKey })
      .where('tenant_id', '=', acme.tenantId)
      .where('id', '=', id)
      .execute();
    return id;
  }

  const REASON = 'The liability clause still needs a cap.';
  const sendBack = async (
    id: string,
    email: string | null,
    payload: unknown = { reason: REASON },
  ) =>
    app.inject({
      method: 'POST',
      url: `/api/requests/${id}/send-back`,
      payload: payload as Record<string, unknown>,
      headers: {
        origin: t.deps.config.APP_BASE_URL,
        ...(email ? { cookie: await cookieFor(email) } : {}),
      },
    });

  it('answers 200 with the request back at Negotiation, still open, with its clock', async () => {
    const id = await reviewAt('approval');

    const res = await sendBack(id, acme.gc.email);

    expect(res.statusCode).toBe(200);
    assertMatchesContract('sendBackRequest', res);
    expect(res.json()).toMatchObject({
      id,
      state: 'open',
      stageKey: 'negotiation',
      outcome: null,
      closedAt: null,
    });
  });

  it('offers the GC send_back in Approval, and the handler not', async () => {
    const id = await reviewAt('approval');
    const detail = async (email: string) =>
      (
        await app.inject({
          method: 'GET',
          url: `/api/requests/${id}`,
          headers: { cookie: await cookieFor(email) },
        })
      ).json().allowedActions as string[];

    expect(await detail(acme.gc.email)).toContain('send_back');
    expect(await detail(acme.handlerOne.email)).not.toContain('send_back');
  });

  it('lets the GC send back a request they handle themselves', async () => {
    const id = await reviewAt('approval', acme.gc.id);

    const res = await sendBack(id, acme.gc.email);

    expect(res.statusCode).toBe(200);
    assertMatchesContract('sendBackRequest', res);
  });

  it('shows the handler the note with its sendBack stages, and the requester a thread without it', async () => {
    const id = await reviewAt('approval');
    await sendBack(id, acme.gc.email);
    const messages = async (email: string) =>
      app.inject({
        method: 'GET',
        url: `/api/requests/${id}/messages`,
        headers: { cookie: await cookieFor(email) },
      });

    const forHandler = await messages(acme.handlerOne.email);
    const forRequester = await messages(noura.email);

    assertMatchesContract('listMessages', forHandler);
    assertMatchesContract('listMessages', forRequester);
    expect(forHandler.json().items).toMatchObject([
      {
        kind: 'internal_note',
        body: REASON,
        sendBack: { fromStageKey: 'approval', toStageKey: 'negotiation' },
      },
    ]);
    expect(forRequester.json().items).toEqual([]);
  });

  it.each([
    ['a missing reason', {}, 'required'],
    ['an empty reason', { reason: '' }, 'too_short'],
    ['a reason of only spaces', { reason: '   ' }, 'required'],
    ['a reason over 10000 characters', { reason: 'x'.repeat(10001) }, 'too_long'],
  ])('answers 422 for %s and changes nothing', async (_name, payload, code) => {
    const id = await reviewAt('approval');

    const res = await sendBack(id, acme.gc.email, payload);

    expect(res.statusCode).toBe(422);
    assertMatchesContract('sendBackRequest', res);
    expect(res.json().code).toBe('validation_failed');
    expect(res.json().errors).toEqual([{ field: 'reason', code }]);
    const row = await t.deps.db
      .selectFrom('requests')
      .select('stage_key')
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(row.stage_key).toBe('approval');
  });

  it('answers 409 not_in_approval to a request at another stage', async () => {
    const id = await reviewAt('negotiation');

    const res = await sendBack(id, acme.gc.email);

    expect(res.statusCode).toBe(409);
    assertMatchesContract('sendBackRequest', res);
    expect(res.json().code).toBe('not_in_approval');
  });

  it('answers 403 to the assigned handler', async () => {
    const id = await reviewAt('approval');

    const res = await sendBack(id, acme.handlerOne.email);

    expect(res.statusCode).toBe(403);
    assertMatchesContract('sendBackRequest', res);
    expect(res.json().code).toBe('forbidden');
  });

  it('answers 403 to the requester', async () => {
    const id = await reviewAt('approval');

    const res = await sendBack(id, noura.email);

    expect(res.statusCode).toBe(403);
    assertMatchesContract('sendBackRequest', res);
  });

  it('answers 403 to the outgoing GC', async () => {
    const id = await reviewAt('approval');

    const res = await sendBack(id, outgoing.email);

    expect(res.statusCode).toBe(403);
    assertMatchesContract('sendBackRequest', res);
    expect(res.json().code).toBe('forbidden');
  });

  it("answers 404 to another tenant's GC", async () => {
    const id = await reviewAt('approval');

    const res = await sendBack(id, globex.gc.email);

    expect(res.statusCode).toBe(404);
    assertMatchesContract('sendBackRequest', res);
    expect(res.json().code).toBe('not_found');
  });

  it('answers 401 with no session', async () => {
    const id = await reviewAt('approval');

    const res = await sendBack(id, null);

    expect(res.statusCode).toBe(401);
  });
});

describe('GET /requests/{id}/history', () => {
  let acme: Awaited<ReturnType<typeof makeTenant>>;
  let globex: Awaited<ReturnType<typeof makeTenant>>;
  let noura: Awaited<ReturnType<typeof addRequester>>;
  let outgoing: Awaited<ReturnType<typeof addUser>>;
  // The same app, with a clock the test moves, so each event has its own time.
  let clock: Date;
  let timedApp: ReturnType<typeof buildApp>;

  beforeAll(async () => {
    acme = await makeTenant(t.deps, { domain: `history-${randomUUID()}.sa` });
    globex = await makeTenant(t.deps, { domain: `history-other-${randomUUID()}.sa` });
    noura = await addRequester(t.deps, acme, 'Noura');
    // An outgoing GC is a GC whose grant has an end date (FR-8.10); a handler stands in for the base role.
    outgoing = await addUser(t.deps, acme, 'Salma', 'handler');
    await t.deps.db
      .insertInto('role_grants')
      .values({
        tenant_id: acme.tenantId,
        user_id: outgoing.id,
        role: 'outgoing_gc',
        granted_at: new Date(),
        ends_at: new Date(Date.now() + 24 * 3_600_000),
      })
      .execute();
    clock = t.deps.now();
    timedApp = buildApp({ ...t.deps, now: () => clock });
  });
  afterAll(() => timedApp.close());

  /** One call as `email`, one minute after the last, so events are told apart by time. */
  async function act(
    email: string,
    method: 'GET' | 'POST',
    url: string,
    payload?: Record<string, unknown>,
  ) {
    const login = await timedApp.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email, password: TEST_PASSWORD },
      headers: { origin: t.deps.config.APP_BASE_URL },
    });
    const session = login.cookies[0];
    clock = new Date(clock.getTime() + 60_000);
    const res = await timedApp.inject({
      method,
      url: `/api${url}`,
      ...(payload ? { payload } : {}),
      headers: {
        origin: t.deps.config.APP_BASE_URL,
        cookie: `${session?.name}=${session?.value}`,
      },
    });
    expect(res.statusCode, `${method} ${url}: ${res.body}`).toBeLessThan(300);
    return res;
  }

  /**
   * Noura's legal_opinion through its whole life: submit, accept, three moves into Approval, a
   * send-back to Drafting, a second move into Approval, and approve.
   */
  async function lifeOfARequest() {
    const created = await act(noura.email, 'POST', '/requests', {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: 'Overtime policy for Ramadan',
      description: 'Does the new overtime policy comply with the labour law?',
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    });
    const id = created.json().id as string;
    await act(acme.gc.email, 'POST', `/requests/${id}/accept`, { handlerId: acme.handlerOne.id });
    for (const stageKey of ['research', 'drafting', 'approval']) {
      await act(acme.handlerOne.email, 'POST', `/requests/${id}/move`, { toStageKey: stageKey });
    }
    await act(acme.gc.email, 'POST', `/requests/${id}/send-back`, {
      reason: 'The opinion needs a section on end-of-service pay.',
    });
    await act(acme.handlerOne.email, 'POST', `/requests/${id}/move`, { toStageKey: 'approval' });
    await act(acme.gc.email, 'POST', `/requests/${id}/approve`);
    return id;
  }

  const historyAs = async (id: string, email: string | null, query = '') =>
    app.inject({
      method: 'GET',
      url: `/api/requests/${id}/history${query}`,
      headers: {
        origin: t.deps.config.APP_BASE_URL,
        ...(email ? { cookie: await cookieFor(email) } : {}),
      },
    });

  it('lists a request life in order, each event with its actor and its time (FR-5.3)', async () => {
    const id = await lifeOfARequest();

    const res = await historyAs(id, acme.gc.email);

    expect(res.statusCode).toBe(200);
    assertMatchesContract('getRequestHistory', res);
    const { items, nextCursor } = res.json();
    expect(nextCursor).toBeNull();
    expect(
      items.map((e: { action: string; actor: { id: string } }) => [e.action, e.actor.id]),
    ).toEqual([
      ['request.submitted', noura.id],
      ['request.accepted', acme.gc.id],
      ['request.moved', acme.handlerOne.id],
      ['request.moved', acme.handlerOne.id],
      ['request.moved', acme.handlerOne.id],
      ['request.sent_back', acme.gc.id],
      ['request.moved', acme.handlerOne.id],
      ['request.approved', acme.gc.id],
    ]);
    expect(items.map((e: { actorKind: string }) => e.actorKind)).toEqual(items.map(() => 'user'));
    const times = items.map((e: { at: string }) => e.at);
    expect(new Set(times).size).toBe(items.length);
    expect(times).toEqual([...times].sort());
    expect(items[0]).toMatchObject({
      actor: { id: noura.id, erased: false },
      targetType: 'request',
      targetId: id,
    });
    // The stored event holds only the handler's ID (ADR 0005); the reply names them, as it does the
    // actor, so a handler who cannot read GET /users/{id} still sees who was assigned (FR-4.9).
    const handler = await t.deps.db
      .selectFrom('users')
      .select('name')
      .where('id', '=', acme.handlerOne.id)
      .executeTakeFirstOrThrow();
    expect(items[1].data).toEqual({
      handler: { id: acme.handlerOne.id, name: handler.name, erased: false },
      slaMinutes: expect.any(Number),
    });
    expect(items[5].data).toEqual({
      fromStageKey: 'approval',
      toStageKey: 'drafting',
      messageId: expect.any(String),
    });
    expect(items[7].data).toEqual({ selfApproval: false });
  });

  it('answers 200 to the assigned handler and to the outgoing GC, who reads and writes nothing', async () => {
    const id = await lifeOfARequest();

    for (const email of [acme.handlerOne.email, outgoing.email]) {
      const res = await historyAs(id, email);
      expect(res.statusCode, email).toBe(200);
      assertMatchesContract('getRequestHistory', res);
      expect(res.json().items).toHaveLength(8);
    }
  });

  it('answers 403 to the requester, who sees the request', async () => {
    const id = await lifeOfARequest();

    const res = await historyAs(id, noura.email);

    expect(res.statusCode).toBe(403);
    assertMatchesContract('getRequestHistory', res);
    expect(res.json().code).toBe('forbidden');
  });

  it('answers 403 to a lawyer on their own request, and 404 to an unassigned handler on another', async () => {
    // Handler two files a request of their own: they hold request.work, but are its requester.
    const created = await act(acme.handlerTwo.email, 'POST', '/requests', {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: 'Our own office lease',
      description: 'Can we sublet part of the office?',
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    });
    const own = created.json().id as string;
    const others = await lifeOfARequest();

    const forbidden = await historyAs(own, acme.handlerTwo.email);
    const notFound = await historyAs(others, acme.handlerTwo.email);

    expect(forbidden.statusCode).toBe(403);
    assertMatchesContract('getRequestHistory', forbidden);
    expect(forbidden.json().code).toBe('forbidden');
    expect(notFound.statusCode).toBe(404);
    assertMatchesContract('getRequestHistory', notFound);
    expect(notFound.json().code).toBe('not_found');
  });

  it('pages across a boundary with the cursor, with no event twice or missed', async () => {
    const id = await lifeOfARequest();
    const everything = (await historyAs(id, acme.gc.email)).json().items;

    const first = await historyAs(id, acme.gc.email, '?limit=3');
    const second = await historyAs(id, acme.gc.email, `?limit=3&cursor=${first.json().nextCursor}`);
    const third = await historyAs(id, acme.gc.email, `?limit=3&cursor=${second.json().nextCursor}`);

    for (const page of [first, second, third]) {
      expect(page.statusCode).toBe(200);
      assertMatchesContract('getRequestHistory', page);
    }
    expect(first.json().items).toHaveLength(3);
    expect(second.json().items).toHaveLength(3);
    expect(third.json().items).toHaveLength(2);
    expect(third.json().nextCursor).toBeNull();
    expect([...first.json().items, ...second.json().items, ...third.json().items]).toEqual(
      everything,
    );
  });

  it('breaks a tie of the same instant by event ID, also across a page boundary', async () => {
    const id = await lifeOfARequest();
    const sameInstant = new Date('2030-01-01T00:00:00Z');
    for (let i = 0; i < 3; i++) {
      await insertAuditEvent(t.deps.db, {
        tenantId: acme.tenantId,
        actorId: acme.gc.id,
        actorKind: 'user',
        action: 'request.moved',
        targetType: 'request',
        targetId: id,
        data: { fromStageKey: 'research', toStageKey: 'drafting' },
        at: sameInstant,
      });
    }
    const all = (await historyAs(id, acme.gc.email)).json().items as { id: string; at: string }[];
    const tied = all.filter((e) => e.at === sameInstant.toISOString());

    const page = await historyAs(id, acme.gc.email, `?limit=${all.length - 1}`);
    const rest = await historyAs(
      id,
      acme.gc.email,
      `?limit=${all.length - 1}&cursor=${page.json().nextCursor}`,
    );

    expect(tied).toHaveLength(3);
    expect(tied.map((e) => e.id)).toEqual([...tied.map((e) => e.id)].sort());
    expect(rest.json().items).toEqual(all.slice(-1));
  });

  it('answers 422 to a cursor that was not made by this list', async () => {
    const id = await lifeOfARequest();

    const res = await historyAs(id, acme.gc.email, '?cursor=not-a-cursor');

    expect(res.statusCode).toBe(422);
    assertMatchesContract('getRequestHistory', res);
    expect(res.json().errors).toEqual([{ field: 'cursor', code: 'invalid_value' }]);
  });

  it("answers 404 to another tenant's GC", async () => {
    const id = await lifeOfARequest();

    const res = await historyAs(id, globex.gc.email);

    expect(res.statusCode).toBe(404);
    assertMatchesContract('getRequestHistory', res);
    expect(res.json().code).toBe('not_found');
  });

  it('answers 401 with no session', async () => {
    const id = await lifeOfARequest();

    const res = await historyAs(id, null);

    expect(res.statusCode).toBe(401);
  });

  // Last in the history block: erasing handler one removes their email, so no later test could
  // log in as them.
  it('shows an erased actor as { id, name: null, erased: true }, keeping the event', async () => {
    const id = await lifeOfARequest();
    await t.deps.db
      .updateTable('users')
      .set({ name: null, email: null, password_hash: null, erased_at: new Date() })
      .where('tenant_id', '=', acme.tenantId)
      .where('id', '=', acme.handlerOne.id)
      .execute();

    const res = await historyAs(id, acme.gc.email);

    expect(res.statusCode).toBe(200);
    assertMatchesContract('getRequestHistory', res);
    const moved = res.json().items.filter((e: { action: string }) => e.action === 'request.moved');
    expect(moved).toHaveLength(4);
    for (const event of moved) {
      expect(event.actor).toEqual({ id: acme.handlerOne.id, name: null, erased: true });
    }
    // Erasure reaches people inside `data` too, since they are resolved at read time like the actor.
    const accepted = res
      .json()
      .items.find((e: { action: string }) => e.action === 'request.accepted');
    expect(accepted.data.handler).toEqual({ id: acme.handlerOne.id, name: null, erased: true });
  });
});
