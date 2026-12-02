import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEMO_PASSWORD } from '../../src/scripts/demo-tenant.ts';
import { createSweep } from '../../src/sweep/sweep.ts';
import {
  browser as browserOn,
  DEMO_TEST_TIMEOUT,
  type DemoServer,
  startDemoServer,
} from '../support/demo-server.ts';
import { DEMO_INSTANT, localEnv, useTestDeps } from '../support/deps.ts';
import { clearMailTo, mailTo } from '../support/mailpit.ts';

/**
 * The phase 1 exit demos (phase-1.md), against a seeded server with the clock pinned
 * (`test/support/demo-server.ts`). Only the email send is driven from here: the server's sweep
 * passes once at start and then every 60 seconds, so the test runs that same pass once instead
 * of waiting up to a minute.
 */
const PINNED = '2026-11-08T10:00:00+03:00'; // Sunday, 10:00 Riyadh
const t = useTestDeps();
let server: DemoServer;

beforeAll(async () => {
  server = await startDemoServer(t.url, PINNED);
}, 30_000);

afterAll(() => server?.stop());

const browser = () => browserOn(server.base);

describe('phase 1 exit demos, against a running server with the clock pinned', {
  timeout: DEMO_TEST_TIMEOUT,
}, () => {
  it('pins the server clock to Sunday 2026-11-08 10:00 Riyadh', () => {
    expect(new Date(PINNED)).toEqual(DEMO_INSTANT);
    expect(server.log()).toContain('clock pinned by WATHEEQ_NOW');
  });

  it('a new requester on acme.sa signs up, verifies, uploads a PDF, and submits an urgent contract_review the GC sees due at 12:00', async () => {
    const requester = browser();
    const email = `sara-${randomUUID()}@acme.sa`;
    await clearMailTo(email);

    const signup = await requester.call(
      'signup',
      '/auth/signup',
      requester.json('POST', {
        email,
        name: 'Sara Al-Qahtani',
        locale: 'en',
      }),
    );
    expect(signup.status).toBe(202);

    await createSweep(t.deps, { log: { info: () => {}, warn: () => {}, error: () => {} } }).tick();
    const [message] = await mailTo(email);
    const link = new URL(message?.text.match(/https?:\/\/\S+/)?.[0] ?? '');
    expect(`${link.origin}${link.pathname}`).toBe(`${localEnv.APP_BASE_URL}/verify-email`);

    const verify = await requester.call(
      'verifyEmail',
      '/auth/verify-email',
      requester.json('POST', {
        token: link.searchParams.get('token'),
        password: 'correct-horse-battery',
      }),
    );
    expect(verify.status).toBe(204);

    const login = await requester.call(
      'login',
      '/auth/login',
      requester.json('POST', { email, password: 'correct-horse-battery' }),
    );
    expect(login.status).toBe(200);

    const form = new FormData();
    const pdf = new Blob([`%PDF-1.7\n${'NDA text '.repeat(200)}\n%%EOF\n`], {
      type: 'application/pdf',
    });
    form.append('file', pdf, 'NDA - Gulf Logistics.pdf');
    const upload = await requester.call('uploadAttachment', '/attachments', {
      method: 'POST',
      body: form,
    });
    expect(upload.status).toBe(201);

    const submit = await requester.call(
      'createRequest',
      '/requests',
      requester.json('POST', {
        serviceType: 'contract_review',
        priority: 'urgent',
        urgentReason: 'Supplier signs on Thursday.',
        subject: 'NDA with Gulf Logistics',
        description: 'Please review the attached NDA before we sign.',
        attachmentIds: [upload.json().id],
        onBehalfOf: null,
        acceptNow: null,
      }),
    );
    expect(submit.status).toBe(201);
    expect(submit.json()).toEqual({ id: expect.any(String), reference: expect.any(String) });
    const detail = await requester.call('getRequest', `/requests/${submit.json().id}`);
    expect(detail.json().submittedAt).toBe('2026-11-08T07:00:00.000Z');

    const gc = browser();
    const gcLogin = await gc.call(
      'login',
      '/auth/login',
      gc.json('POST', { email: 'gc@acme.sa', password: DEMO_PASSWORD }),
    );
    expect(gcLogin.status).toBe(200);

    const triage = await gc.call('listRequests', '/requests?queue=triage');
    expect(triage.status).toBe(200);
    const seen = triage.json().items.find((i: { id: string }) => i.id === submit.json().id);
    expect(seen).toMatchObject({
      reference: submit.json().reference,
      serviceType: 'contract_review',
      priority: 'urgent',
      clock: { kind: 'notice', deadlineAt: '2026-11-08T09:00:00.000Z' }, // 12:00 Riyadh
    });
  });

  it('a sign-up on gmail.com is refused with domain_not_registered', async () => {
    const stranger = browser();

    const res = await stranger.call(
      'signup',
      '/auth/signup',
      stranger.json('POST', {
        email: `sara-${randomUUID()}@gmail.com`,
        name: 'Sara',
        locale: 'ar',
      }),
    );

    expect(res.status).toBe(422);
    expect(res.json().errors).toEqual([{ field: 'email', code: 'domain_not_registered' }]);
  });
});
