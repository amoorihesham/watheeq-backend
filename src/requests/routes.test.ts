import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { useTestDeps } from '../../test/support/deps.ts';
import { addRequester, makeTenant, TEST_PASSWORD } from '../../test/support/tenant.ts';
import { buildApp } from '../app.ts';
import { insertAttachment } from '../attachments/queries.ts';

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
    url: '/auth/login',
    payload: { email, password: TEST_PASSWORD },
    headers: { origin: t.deps.config.APP_BASE_URL },
  });
  const session = login.cookies[0];
  return `${session?.name}=${session?.value}`;
}

async function listFor(email: string) {
  return app.inject({
    method: 'GET',
    url: '/service-types',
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
    const res = await app.inject({ method: 'GET', url: '/service-types' });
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
      url: '/requests',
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

  it('answers 201 with the request detail, its file, and a null clock for the requester', async () => {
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
    expect(res.json()).toMatchObject({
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
      allowedActions: [],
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
