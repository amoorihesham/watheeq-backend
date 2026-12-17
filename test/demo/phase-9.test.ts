import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { loadContract } from '../../src/platform/contract/contract.ts';
import { fixedNow } from '../../src/platform/time/now.ts';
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
import { addRequester, makeTenant, TEST_PASSWORD } from '../support/tenant.ts';

/**
 * The phase 9 exit demos (phase-9.md T21), against a listening server with the clock pinned and
 * no Acme seed: each demo builds its own tenant with `makeTenant()`, and People act over HTTP.
 * The sweep's pass, which sends the queued emails, is called from here; the server runs without
 * a sweep so nothing else holds the pass lock.
 *
 * Demo 1 (FR-8.4, FR-8.5): an IT-Admin deactivates a handler with an open session and two open
 *   requests; her next call is 401 and the GC holds both requests, with the notification and email.
 * Demo 2 (FR-8.13): the GC erases a deactivated requester; a `pg_dump` of this file's own
 *   database holds neither her name nor her email, and her requests read back `erased: true`.
 */
const PINNED = '2026-11-08T08:00:00+03:00';
const EARLY = new Date('2026-11-01T00:00:00+03:00');
/**
 * The dump and the HTTP calls leave the process; each fails the test when it passes. The dump's
 * timeout kills the `docker compose` client, not necessarily the `pg_dump` inside the container,
 * which may run on until its output pipe closes.
 */
const DUMP_TIMEOUT_MS = 20_000;
const FETCH_TIMEOUT_MS = 10_000;

const t = useTestDeps();
let server: DemoServer | undefined;

afterAll(() => server?.stop());

type Person = ReturnType<typeof browserOn>;

async function loggedIn(email: string): Promise<Person> {
  if (!server) throw new Error('No server');
  const person = browserOn(server.base);
  const res = await person.call(
    'login',
    '/auth/login',
    person.json('POST', { email, password: TEST_PASSWORD }),
  );
  expect(res.status).toBe(200);
  return person;
}

/** One pass of the sweep with the clock at the pinned instant; the email send is part of it. */
async function sweepOnce() {
  const sweep = createSweep(
    { ...t.deps, now: fixedNow(new Date(PINNED)) },
    { log: { info: () => {}, warn: () => {}, error: () => {} } },
  );
  if (!(await sweep.tick()).ran) throw new Error('The sweep lock was taken');
}

async function world() {
  await server?.stop();
  server = await startDemoServer(t.url, PINNED, { sweep: false, seed: false });
  const deps = { db: t.deps.db, now: () => EARLY };
  const tenant = await makeTenant(deps, { domain: `demo9-${randomUUID()}.sa` });
  await clearMailTo(tenant.gc.email);
  return tenant;
}

/** A contract_review the requester files and the GC accepts for `handlerId`. */
async function acceptedRequest(
  requester: Person,
  gc: Person,
  handlerId: string,
  subject: string,
): Promise<string> {
  const form = new FormData();
  form.append(
    'file',
    new Blob([`%PDF-1.7\n${'Contract text '.repeat(100)}\n%%EOF\n`], { type: 'application/pdf' }),
    'Supply contract.pdf',
  );
  const uploaded = await requester.call('uploadAttachment', '/attachments', {
    method: 'POST',
    body: form,
  });
  expect(uploaded.status).toBe(201);
  const filed = await requester.call(
    'createRequest',
    '/requests',
    requester.json('POST', {
      serviceType: 'contract_review',
      priority: 'normal',
      urgentReason: null,
      subject,
      description: 'Created by the phase 9 demo.',
      attachmentIds: [uploaded.json().id],
      onBehalfOf: null,
      acceptNow: null,
    }),
  );
  expect(filed.status).toBe(201);
  const { id } = filed.json() as { id: string };
  const accepted = await gc.call(
    'acceptRequest',
    `/requests/${id}/accept`,
    gc.json('POST', { handlerId }),
  );
  expect(accepted.status).toBe(200);
  return id;
}

async function deactivate(admin: Person, userId: string) {
  const res = await admin.call('deactivateUser', `/users/${userId}/deactivate`, {
    method: 'POST',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  expect(res.status).toBe(200);
  expect(res.json().status).toBe('deactivated');
}

/** `pg_dump` of one database, from the `db-test` container, not of the whole cluster. */
async function dumpOf(databaseUrl: string): Promise<string> {
  const database = decodeURIComponent(new URL(databaseUrl).pathname.slice(1));
  const { stdout } = await promisify(execFile)(
    'docker',
    ['compose', 'exec', '-T', 'db-test', 'pg_dump', '-U', 'watheeq', '--inserts', database],
    { timeout: DUMP_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 * 1024 },
  );
  return stdout;
}

describe('phase 9 exit demos, against a running server', { timeout: DEMO_TEST_TIMEOUT }, () => {
  it('deactivating a handler ends her session and hands her two open requests to the GC, with a notification and an email', async () => {
    const tenant = await world();
    const requesterUser = await addRequester(
      { db: t.deps.db, now: () => EARLY },
      tenant,
      'requester',
    );
    const handlerEmail = tenant.handlerOne.email;
    const handler = await loggedIn(handlerEmail);
    expect((await handler.call('getMe', '/me')).status).toBe(200);

    const requester = await loggedIn(requesterUser.email);
    const gc = await loggedIn(tenant.gc.email);
    const first = await acceptedRequest(requester, gc, tenant.handlerOne.id, 'First deal');
    const second = await acceptedRequest(requester, gc, tenant.handlerOne.id, 'Second deal');
    for (const id of [first, second]) {
      const seen = await handler.call('getRequest', `/requests/${id}`);
      expect(seen.json().handler.id).toBe(tenant.handlerOne.id);
    }
    await clearMailTo(tenant.gc.email);

    await deactivate(await loggedIn(tenant.itAdmin.email), tenant.handlerOne.id);

    // Her open session is dead: the next call is 401.
    expect((await handler.call('getMe', '/me')).status).toBe(401);

    // Both requests are the GC's now, in the GC's own queue.
    for (const id of [first, second]) {
      const moved = await gc.call('getRequest', `/requests/${id}`);
      expect(moved.status).toBe(200);
      expect(moved.json().handler.id).toBe(tenant.gc.id);
    }
    const mine = await gc.call('listRequests', '/requests?queue=assigned_to_me&limit=100');
    expect(
      mine
        .json()
        .items.map((i: { id: string }) => i.id)
        .sort(),
    ).toEqual([first, second].sort());

    // One notification in-app and one email for the whole move.
    const notes = await gc.call('listNotifications', '/notifications?limit=100');
    const kinds = notes.json().items.map((n: { kind: string }) => n.kind);
    expect(kinds.filter((k: string) => k === 'work_reassigned_to_gc')).toHaveLength(1);
    await sweepOnce();
    const mails = await mailTo(tenant.gc.email);
    // The GC's locale is Arabic.
    expect(mails.filter((m) => m.subject === 'سُلّمت إليك طلبات - وثيق')).toHaveLength(1);
  });

  it('erasing a deactivated requester leaves neither her name nor her email in a pg_dump, and her requests read back erased', async () => {
    const tenant = await world();
    // Unique to this run, so no other file's data in the dump can hold them by accident.
    const name = `Zerasable${randomBytes(6).toString('hex')}`;
    const requesterUser = await addRequester({ db: t.deps.db, now: () => EARLY }, tenant, name);
    const requester = await loggedIn(requesterUser.email);
    const gc = await loggedIn(tenant.gc.email);
    const requestId = await acceptedRequest(requester, gc, tenant.handlerOne.id, 'Supply deal');
    const posted = await requester.call(
      'postMessage',
      `/requests/${requestId}/messages`,
      requester.json('POST', {
        kind: 'thread',
        body: `Please call ${name} on ${requesterUser.email} about the offer.`,
        attachmentIds: [],
        answersMessageId: null,
      }),
    );
    expect(posted.status).toBe(201);

    // The dump sees real input: before the erasure it holds both, so the later absence means something.
    const before = (await dumpOf(t.url)).toLowerCase();
    expect(before).toContain(name.toLowerCase());
    expect(before).toContain(requesterUser.email);

    await deactivate(await loggedIn(tenant.itAdmin.email), requesterUser.id);
    const decided = await gc.call(
      'decideErasureRequest',
      '/erasure-requests',
      gc.json('POST', { userId: requesterUser.id, decision: 'carry_out', reason: null }),
    );
    expect(decided.status).toBe(201);
    expect(decided.json().subject).toEqual({ id: requesterUser.id, name: null, erased: true });

    const after = (await dumpOf(t.url)).toLowerCase();
    expect(after).not.toContain(name.toLowerCase());
    expect(after).not.toContain(requesterUser.email);

    const read = await gc.call('getRequest', `/requests/${requestId}`);
    expect(read.status).toBe(200);
    expect(read.json().requester).toEqual({ id: requesterUser.id, name: null, erased: true });
    const thread = await gc.call('listMessages', `/requests/${requestId}/messages`);
    expect(thread.json().items.map((m: { body: string | null }) => m.body)).toEqual([null]);
  });

  // contract-coverage (test/contract-coverage.test.ts) already fails when a built operation keeps
  // its mark or a marked one has a route; this names the phase 9 operations as well.
  it('NOT_BUILT holds no phase 9 operation', () => {
    for (const operation of [
      'deactivateUser',
      'reactivateUser',
      'appointGc',
      'endOutgoingGc',
      'changeRequester',
      'deleteRequest',
      'listErasureRequests',
      'decideErasureRequest',
    ]) {
      expect(loadContract().operationIds, operation).toContain(operation);
      expect(NOT_BUILT.has(operation), operation).toBe(false);
    }
  });
});
