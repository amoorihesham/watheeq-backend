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
 * The phase 2 exit demos (phase-2.md), against a seeded server with the clock pinned
 * (`test/support/demo-server.ts`). As in phase 1, only the email send is driven from here: the
 * test runs the sweep's pass once instead of waiting up to a minute for the server's own.
 */
const PINNED = '2026-11-08T10:00:00+03:00'; // Sunday, 10:00 Riyadh
const t = useTestDeps();
let server: DemoServer;

beforeAll(async () => {
  server = await startDemoServer(t.url, PINNED);
}, 30_000);

afterAll(() => server?.stop());

const browser = () => browserOn(server.base);
const sendEmails = () =>
  createSweep(t.deps, { log: { info: () => {}, warn: () => {}, error: () => {} } }).tick();

/** The one link in the newest email to `email`, after the sweep has sent what is pending. */
async function linkMailedTo(email: string) {
  await sendEmails();
  const [message, ...more] = await mailTo(email);
  expect(more).toEqual([]);
  return new URL(message?.text.match(/https?:\/\/\S+/)?.[0] ?? '');
}

async function loggedIn(email: string, password = DEMO_PASSWORD) {
  const person = browser();
  const res = await person.call('login', '/auth/login', person.json('POST', { email, password }));
  expect(res.status).toBe(200);
  return person;
}

describe('phase 2 exit demos, against a running server with the clock pinned', {
  timeout: DEMO_TEST_TIMEOUT,
}, () => {
  it('pins the server clock to Sunday 2026-11-08 10:00 Riyadh', () => {
    expect(new Date(PINNED)).toEqual(DEMO_INSTANT);
    expect(server.log()).toContain('clock pinned by WATHEEQ_NOW');
  });

  it('the GC downgrades the phase 1 request to normal and accepts it for a handler, who sees the SLA due in 5 working days', async () => {
    // The phase 1 demo request: a new requester on acme.sa submits an urgent contract_review.
    const requester = browser();
    const email = `sara-${randomUUID()}@acme.sa`;
    await clearMailTo(email);
    await requester.call(
      'signup',
      '/auth/signup',
      requester.json('POST', { email, name: 'Sara Al-Qahtani', locale: 'en' }),
    );
    const verifyLink = await linkMailedTo(email);
    await requester.call(
      'verifyEmail',
      '/auth/verify-email',
      requester.json('POST', {
        token: verifyLink.searchParams.get('token'),
        password: 'correct-horse-battery',
      }),
    );
    await requester.call(
      'login',
      '/auth/login',
      requester.json('POST', { email, password: 'correct-horse-battery' }),
    );
    const form = new FormData();
    form.append(
      'file',
      new Blob([`%PDF-1.7\n${'NDA text '.repeat(200)}\n%%EOF\n`], { type: 'application/pdf' }),
      'NDA - Gulf Logistics.pdf',
    );
    const upload = await requester.call('uploadAttachment', '/attachments', {
      method: 'POST',
      body: form,
    });
    const submitted = await requester.call(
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
    expect(submitted.status).toBe(201);
    const id: string = submitted.json().id;

    // The GC downgrades it: nothing about it is urgent. The requester's values are kept.
    const gc = await loggedIn('gc@acme.sa');
    const edited = await gc.call(
      'editRequestInTriage',
      `/requests/${id}/edit`,
      gc.json('POST', {
        serviceType: 'contract_review',
        priority: 'normal',
        urgentReason: null,
        subject: 'NDA with Gulf Logistics',
        description: 'Please review the attached NDA before we sign.',
      }),
    );
    expect(edited.status).toBe(200);
    expect(edited.json()).toMatchObject({
      priority: 'normal',
      requested: { priority: 'urgent', urgentReason: 'Supplier signs on Thursday.' },
      // The notice clock keeps the requested urgency (FR-4.7): due at 12:00 Riyadh.
      clock: { kind: 'notice', deadlineAt: '2026-11-08T09:00:00.000Z' },
    });

    // The handler picker, filled the way the frontend fills it.
    const picker = await gc.call('listUsers', '/users?assignable=true');
    expect(picker.status).toBe(200);
    const handler = picker
      .json()
      .items.find((u: { email: string }) => u.email === 'handler1@acme.sa');
    expect(handler).toBeDefined();

    const accepted = await gc.call(
      'acceptRequest',
      `/requests/${id}/accept`,
      gc.json('POST', { handlerId: handler.id }),
    );
    expect(accepted.status).toBe(200);
    expect(accepted.json()).toMatchObject({
      state: 'open',
      acceptedAt: DEMO_INSTANT.toISOString(),
    });

    // Normal contract_review: 5 working days, 2700 working minutes, from Sunday 10:00 Riyadh ends
    // at 10:00 Riyadh the next Sunday.
    const handlerView = await (await loggedIn('handler1@acme.sa')).call(
      'getRequest',
      `/requests/${id}`,
    );
    expect(handlerView.json()).toMatchObject({
      state: 'open',
      stageKey: 'assigned',
      handler: { id: handler.id, name: 'Acme Handler 1' },
      clock: { kind: 'sla', deadlineAt: '2026-11-15T07:00:00.000Z' },
    });

    const requesterView = await requester.call('getRequest', `/requests/${id}`);
    expect(requesterView.json()).toMatchObject({
      state: 'open',
      handler: { id: handler.id, name: 'Acme Handler 1' },
      clock: null,
    });
  });

  it('the reset link from Mailpit sets a new password once, and a session opened before it ends', async () => {
    const email = 'handler2@acme.sa';
    await clearMailTo(email);
    const before = await loggedIn(email);
    expect((await before.call('getMe', '/me')).status).toBe(200);

    const anyone = browser();
    const asked = await anyone.call(
      'requestPasswordReset',
      '/auth/password-reset/request',
      anyone.json('POST', { email }),
    );
    expect(asked.status).toBe(202);
    const link = await linkMailedTo(email);
    expect(`${link.origin}${link.pathname}`).toBe(`${localEnv.APP_BASE_URL}/reset-password`);
    const token = link.searchParams.get('token');

    const confirm = (password: string) =>
      anyone.call(
        'confirmPasswordReset',
        '/auth/password-reset/confirm',
        anyone.json('POST', { token, password }),
      );
    expect((await confirm('another-long-passphrase')).status).toBe(204);

    const again = await confirm('a-third-long-passphrase');
    expect(again.status).toBe(400);
    expect(again.json().code).toBe('token_invalid');

    expect((await before.call('getMe', '/me')).status).toBe(401);
    await loggedIn(email, 'another-long-passphrase');
  });
});
