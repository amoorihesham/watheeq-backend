import { randomUUID } from 'node:crypto';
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
import { addRequester, addUser, makeTenant, TEST_PASSWORD } from '../support/tenant.ts';

/**
 * The phase 8 exit demos (phase-8.md T18), against a listening server with the clock pinned and
 * no Acme seed (`seed: false`): each demo builds its own tenant with `makeTenant()`, which seeds
 * the section "Commercial" with its manager and handler, and People act over HTTP. The sweep's
 * pass, which fires the alerts and sends the queued emails, is called from here with its own
 * pinned clock; the server runs without a sweep so nothing else holds the pass lock.
 *
 * Demo 1 (FR-5.9 to FR-5.11, FR-R11): the stamp is the section of the handler at acceptance.
 * Demo 2 (FR-6.8): a request filed and accepted on Sunday 2026-11-08 08:00 Riyadh (+03:00).
 *   A contract_review of normal priority has 5 working days: its deadline is Thursday
 *   2026-11-12 17:00. An investigation of normal priority has 20 working days: Sunday to Thursday
 *   for four weeks, so its deadline is Thursday 2026-12-03 17:00. A pass on Sunday 2026-12-06
 *   10:00 is past both deadlines and before the investigation's escalation (Sunday 17:00).
 */
const SUN_0800 = '2026-11-08T08:00:00+03:00';
const SUN_DEC_6_1000 = '2026-12-06T10:00:00+03:00';
const EARLY = new Date('2026-11-01T00:00:00+03:00');

const t = useTestDeps();
let server: DemoServer | undefined;

async function serverAt(pinned: string) {
  await server?.stop();
  server = await startDemoServer(t.url, pinned, { sweep: false, seed: false });
}

afterAll(() => server?.stop());

type Person = ReturnType<typeof browserOn>;

/** One pass of the sweep with the clock at `at`; the email send is part of the pass. */
async function sweepAt(at: string) {
  const sweep = createSweep(
    { ...t.deps, now: fixedNow(new Date(at)) },
    { log: { info: () => {}, warn: () => {}, error: () => {} } },
  );
  if (!(await sweep.tick()).ran) throw new Error('The sweep lock was taken');
}

/** Logs in on every call: a pass purges the sessions that are dead at its own, later clock. */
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

async function upload(person: Person): Promise<string> {
  const form = new FormData();
  form.append(
    'file',
    new Blob([`%PDF-1.7\n${'Contract text '.repeat(100)}\n%%EOF\n`], { type: 'application/pdf' }),
    'Supply contract.pdf',
  );
  const res = await person.call('uploadAttachment', '/attachments', { method: 'POST', body: form });
  expect(res.status).toBe(201);
  return res.json().id;
}

type World = Awaited<ReturnType<typeof world>>;

/**
 * "Commercial" (the seeded manager and handler) and "Disputes" (a manager and a handler the GC
 * adds over HTTP), a requester, and the GC.
 */
async function world() {
  const deps = { db: t.deps.db, now: () => EARLY };
  const tenant = await makeTenant(deps, { domain: `demo8-${randomUUID()}.sa` });
  const requester = await addRequester(deps, tenant, 'requester');
  const disputesManager = await addUser(deps, tenant, 'Lina', 'section_manager');
  const disputesHandler = await addUser(deps, tenant, 'Ivan', 'handler');
  await clearMailTo(tenant.sectionManager.email);
  await clearMailTo(tenant.gc.email);

  const gc = await loggedIn(tenant.gc.email);
  const created = await gc.call(
    'createSection',
    '/sections',
    gc.json('POST', {
      name: 'Disputes',
      managerId: disputesManager.id,
      handlerIds: [disputesHandler.id],
    }),
  );
  expect(created.status).toBe(201);
  return { tenant, requester, disputesManager, disputesHandler };
}

/** A contract_review the requester files and the GC accepts for `handlerId`. */
async function acceptedContractReview(w: World, handlerId: string, subject: string) {
  const requester = await loggedIn(w.requester.email);
  const filed = await requester.call(
    'createRequest',
    '/requests',
    requester.json('POST', {
      serviceType: 'contract_review',
      priority: 'normal',
      urgentReason: null,
      subject,
      description: 'Created by the phase 8 demo.',
      attachmentIds: [await upload(requester)],
      onBehalfOf: null,
      acceptNow: null,
    }),
  );
  expect(filed.status).toBe(201);
  const { id, reference } = filed.json() as { id: string; reference: string };
  const gc = await loggedIn(w.tenant.gc.email);
  const accepted = await gc.call(
    'acceptRequest',
    `/requests/${id}/accept`,
    gc.json('POST', { handlerId }),
  );
  expect(accepted.status).toBe(200);
  return { id, reference };
}

/** An investigation the GC logs, handled by `handlerId` from the start. */
async function loggedInvestigation(w: World, handlerId: string) {
  const gc = await loggedIn(w.tenant.gc.email);
  const logged = await gc.call(
    'createRequest',
    '/requests',
    gc.json('POST', {
      serviceType: 'investigation',
      priority: 'normal',
      urgentReason: null,
      subject: 'Demo investigation',
      description: 'Created by the phase 8 demo.',
      attachmentIds: [],
      onBehalfOf: { email: `witness@${w.tenant.domain}`, name: 'Omar Haddad', channel: 'call' },
      acceptNow: { handlerId },
    }),
  );
  expect(logged.status).toBe(201);
  return logged.json() as { id: string; reference: string };
}

/** The handler moves a request through the stages up to Approval, as they would. */
async function moveToApproval(handlerEmail: string, id: string, stages: string[]) {
  const handler = await loggedIn(handlerEmail);
  for (const toStageKey of stages) {
    const moved = await handler.call(
      'moveRequestStage',
      `/requests/${id}/move`,
      handler.json('POST', { toStageKey }),
    );
    expect(moved.status, toStageKey).toBe(200);
  }
}

const CONTRACT_REVIEW_STAGES = ['in_review', 'negotiation', 'approval'];

/** The kinds of the address's in-app alerts about one request, oldest first. */
async function alertsAbout(email: string, requestId: string): Promise<string[]> {
  const person = await loggedIn(email);
  const res = await person.call('listNotifications', '/notifications?limit=100');
  expect(res.status).toBe(200);
  return res
    .json()
    .items.filter((n: { requestId: string | null }) => n.requestId === requestId)
    .reverse()
    .map((n: { kind: string }) => n.kind);
}

const emailsAbout = async (address: string, reference: string) =>
  (await mailTo(address)).filter((m) => m.subject.includes(reference));

describe('phase 8 exit demos, against a running server with the clock pinned', {
  timeout: DEMO_TEST_TIMEOUT,
}, () => {
  it("a section manager approves their section's contract_review, gets 404 on another section's and on an investigation their handler holds", async () => {
    await serverAt(SUN_0800);
    const w = await world();
    const mine = await acceptedContractReview(w, w.tenant.commercialHandler.id, 'Commercial deal');
    const theirs = await acceptedContractReview(w, w.disputesHandler.id, 'Disputes deal');
    const investigation = await loggedInvestigation(w, w.tenant.commercialHandler.id);
    await moveToApproval(w.tenant.commercialHandler.email, mine.id, CONTRACT_REVIEW_STAGES);
    await moveToApproval(w.disputesHandler.email, theirs.id, CONTRACT_REVIEW_STAGES);

    const manager = await loggedIn(w.tenant.sectionManager.email);

    // The stamped request is visible with approve offered, and approving closes it.
    const seen = await manager.call('getRequest', `/requests/${mine.id}`);
    expect(seen.status).toBe(200);
    expect(seen.json().allowedActions).toContain('approve');
    const approved = await manager.call('approveRequest', `/requests/${mine.id}/approve`, {
      method: 'POST',
    });
    expect(approved.status).toBe(200);
    expect(approved.json()).toMatchObject({ state: 'closed', outcome: 'completed' });

    // Another section's request: 404 on the read and on the approval, and in no list.
    expect((await manager.call('getRequest', `/requests/${theirs.id}`)).status).toBe(404);
    const refused = await manager.call('approveRequest', `/requests/${theirs.id}/approve`, {
      method: 'POST',
    });
    expect(refused.status).toBe(404);

    // An investigation their own handler holds: 404 on the read, the approval, and in every queue.
    expect((await manager.call('getRequest', `/requests/${investigation.id}`)).status).toBe(404);
    const noInvestigation = await manager.call(
      'approveRequest',
      `/requests/${investigation.id}/approve`,
      { method: 'POST' },
    );
    expect(noInvestigation.status).toBe(404);
    for (const queue of ['open', 'assigned_to_me', 'closed']) {
      const list = await manager.call('listRequests', `/requests?queue=${queue}&limit=100`);
      expect(list.status).toBe(200);
      const ids = list.json().items.map((i: { id: string }) => i.id);
      expect(ids, queue).not.toContain(investigation.id);
      expect(ids, queue).not.toContain(theirs.id);
    }

    // The other section's request is still in Approval, untouched, for its own manager.
    const lina = await loggedIn(w.disputesManager.email);
    const still = await lina.call('getRequest', `/requests/${theirs.id}`);
    expect(still.status).toBe(200);
    expect(still.json().stageKey).toBe('approval');
  }, 90_000);

  it('a breach on a stamped contract_review alerts the section manager in-app and by email, and the same breach on an investigation alerts the GC (FR-6.8)', async () => {
    await serverAt(SUN_0800);
    const w = await world();
    const handler = w.tenant.commercialHandler;
    const review = await acceptedContractReview(w, handler.id, 'Commercial deal');
    const investigation = await loggedInvestigation(w, handler.id);
    const managerEmail = w.tenant.sectionManager.email;
    const gcEmail = w.tenant.gc.email;

    // Nothing has breached yet: neither the manager nor the GC has an alert about either.
    expect(await alertsAbout(managerEmail, review.id)).toEqual([]);
    expect(await alertsAbout(gcEmail, investigation.id)).toEqual([]);

    // Past both deadlines, the pass runs twice and each alert still comes once.
    await sweepAt(SUN_DEC_6_1000);
    await sweepAt(SUN_DEC_6_1000);

    // The contract_review: the stamped section's manager, in-app and by email, once. The GC hears
    // only of the escalation a working day later (Thursday 17:00 plus one day has passed), never of the breach.
    expect(await alertsAbout(managerEmail, review.id)).toEqual(['sla_breached']);
    expect(await emailsAbout(managerEmail, review.reference)).toHaveLength(1);
    expect(await alertsAbout(gcEmail, review.id)).toEqual(['sla_breached_escalated']);
    expect(await emailsAbout(gcEmail, review.reference)).toHaveLength(1);

    // The investigation: the GC, in-app and by email; the manager never hears of it.
    expect(await alertsAbout(gcEmail, investigation.id)).toEqual(['sla_breached']);
    expect(await emailsAbout(gcEmail, investigation.reference)).toHaveLength(1);
    expect(await alertsAbout(managerEmail, investigation.id)).toEqual([]);
    expect(await emailsAbout(managerEmail, investigation.reference)).toEqual([]);
  }, 90_000);

  // contract-coverage (test/contract-coverage.test.ts) already fails when a built operation keeps
  // its mark or a marked one has a route; this names the phase 8 operations as well.
  it('NOT_BUILT holds no phase 8 operation', () => {
    for (const operation of [
      'listSections',
      'createSection',
      'updateSection',
      'deleteSection',
      'approveRequest',
      'sendBackRequest',
      'moveRequestStage',
      'reassignRequest',
      'listRequests',
      'getOversight',
      'getMe',
    ]) {
      expect(loadContract().operationIds, operation).toContain(operation);
      expect(NOT_BUILT.has(operation), operation).toBe(false);
    }
  });
});
