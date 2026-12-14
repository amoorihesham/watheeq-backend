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
import { localEnv, useTestDeps } from '../support/deps.ts';
import { clearMailTo, mailTo } from '../support/mailpit.ts';
import { NOT_BUILT } from '../support/operations.ts';
import {
  EXPECTED_OVERSIGHT,
  OVERSIGHT_NOW,
  OVERSIGHT_PERIOD,
  type SeedKey,
  seedOversight,
} from '../support/oversight-seed.ts';
import { addRequester, makeTenantWithoutSection, TEST_PASSWORD } from '../support/tenant.ts';

/**
 * The phase 6 exit demos (phase-6.md T13), against a seeded server with the clock pinned
 * (`test/support/demo-server.ts`). People act over HTTP after logging in.
 *
 * Two clocks move, as in phase 4: a request is filed, paused, answered, or reassigned on a server
 * pinned at that instant (restarted with a later `WATHEEQ_NOW`, as an owner would), and the sweep's
 * pass is called from here with its own pinned clock, as many times as a step needs. The server runs
 * without a sweep, so nothing else holds the pass lock and every `tick` runs.
 *
 * Each demo makes its own tenant, so its GC has an address no other test or earlier run wrote to,
 * and the mailbox holds only what this demo's passes sent. Every demo files on Sunday 2026-11-08
 * at 08:00 Riyadh, the opening minute of the default calendar (Sunday to Thursday, 08:00 to 17:00,
 * 540 working minutes a day; no holiday in November 2026). Instants below are Riyadh time.
 *
 * A contract_review of normal priority has 5 working days = 2700 counted minutes. From Sunday 08:00:
 *   Sunday, Monday, and Tuesday are 3 x 540 = 1620 minutes, ending Tuesday 17:00.
 *   70% = 1890 minutes = 1620 + 270, so Wednesday 08:00 + 4 h 30 = Wednesday 12:30.
 *   100% = 2700 minutes = 5 x 540, so Thursday 17:00; breach is strictly after, from 17:00:00.001.
 *   100% plus one working day = 3240 minutes, so Friday and Saturday count nothing and it is
 *   Sunday 2026-11-15 17:00.
 * A legal_opinion waiting in triage has a notice time of 8 working hours = 480 minutes:
 *   70% = 336 minutes = Sunday 13:36, and the notice runs out at Sunday 16:00 (strictly after).
 */
const SUN_0800 = '2026-11-08T08:00:00+03:00';
const WED_1203 = '2026-11-11T12:03:00+03:00'; // 1620 + 243 = 1863 minutes = 69% of 2700
const WED_1229 = '2026-11-11T12:29:00+03:00'; // one minute before 70%
const WED_1231 = '2026-11-11T12:31:00+03:00'; // one minute after 70%
const WED_1300 = '2026-11-11T13:00:00+03:00'; // 1620 + 300 = 1920 minutes = 71%, past 70%
const THU_1200 = '2026-11-12T12:00:00+03:00'; // 1620 + 540 + 240 = 2400 minutes = 89%: at risk, not yet late
const THU_1659 = '2026-11-12T16:59:00+03:00'; // one minute before the deadline instant
const THU_1701 = '2026-11-12T17:01:00+03:00'; // one minute after it
const SAT_1200 = '2026-11-14T12:00:00+03:00'; // a weekend adds no working time
const SUN_1659 = '2026-11-15T16:59:00+03:00'; // one minute before 100% plus a working day
const SUN_1701 = '2026-11-15T17:01:00+03:00'; // one minute after it
const SUN_15_0800 = '2026-11-15T08:00:00+03:00'; // the day the paused request is answered
const SUN_15_0826 = '2026-11-15T08:26:00+03:00'; // 1863 + 26 = 1889 minutes, one before 70%
const SUN_15_0828 = '2026-11-15T08:28:00+03:00'; // 1863 + 28 = 1891 minutes, one after
const SUN_1335 = '2026-11-08T13:35:00+03:00'; // one minute before 70% of the notice time
const SUN_1337 = '2026-11-08T13:37:00+03:00'; // one minute after it
const SUN_1559 = '2026-11-08T15:59:00+03:00'; // one minute before the notice runs out
const SUN_1601 = '2026-11-08T16:01:00+03:00'; // one minute after it

const t = useTestDeps();
let server: DemoServer | undefined;

async function serverAt(pinned: string) {
  await server?.stop();
  server = await startDemoServer(t.url, pinned, { sweep: false });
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

async function loggedIn(email: string) {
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

/** A tenant of its own with no section (FR-1.8), a GC, two handlers, and one requester, all created before the server is pinned. */
async function newWorld() {
  const early = { db: t.deps.db, now: () => new Date('2026-11-01T00:00:00+03:00') };
  const tenant = await makeTenantWithoutSection(early, { domain: `demo6-${randomUUID()}.sa` });
  const requester = await addRequester(early, tenant, 'requester');
  await clearMailTo(tenant.gc.email);
  return { tenant, requester };
}
type World = Awaited<ReturnType<typeof newWorld>>;

async function upload(person: Person): Promise<string> {
  const form = new FormData();
  const pdf = new Blob([`%PDF-1.7\n${'Contract text '.repeat(100)}\n%%EOF\n`], {
    type: 'application/pdf',
  });
  form.append('file', pdf, 'Supply contract.pdf');
  const res = await person.call('uploadAttachment', '/attachments', { method: 'POST', body: form });
  expect(res.status).toBe(201);
  return res.json().id;
}

/** The requester files a request of `serviceType`, normal priority, on the running server. */
async function file(world: World, serviceType: string) {
  const person = await loggedIn(world.requester.email);
  const res = await person.call(
    'createRequest',
    '/requests',
    person.json('POST', {
      serviceType,
      priority: 'normal',
      urgentReason: null,
      subject: `Demo ${serviceType}`,
      description: 'Created by the phase 6 demo.',
      attachmentIds: serviceType === 'contract_review' ? [await upload(person)] : [],
      onBehalfOf: null,
      acceptNow: null,
    }),
  );
  expect(res.status).toBe(201);
  return res.json() as { id: string; reference: string };
}

const accept = (gc: Person, id: string, handlerId: string) =>
  gc.call('acceptRequest', `/requests/${id}/accept`, gc.json('POST', { handlerId }));

/**
 * The kinds of the address's in-app alerts about one request, oldest first. It logs in on every
 * read: a pass purges the sessions that are dead at its own, later clock, so a session made on the
 * pinned server before a pass would be gone after it.
 */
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

/** The emails to `address` that name `reference`, oldest first, as Mailpit holds them. */
async function emailsAbout(address: string, reference: string) {
  return (await mailTo(address))
    .filter((m) => m.subject.includes(reference))
    .sort((a, b) => a.created.localeCompare(b.created));
}

describe('phase 6 exit demos, against a running server with the clock pinned', {
  timeout: DEMO_TEST_TIMEOUT,
}, () => {
  it('one contract_review alerts its handler at 70%, the GC at breach, and the GC again a working day later, each once across repeated passes, in-app and by email for the GC', async () => {
    await serverAt(SUN_0800);
    const world = await newWorld();
    const { id, reference } = await file(world, 'contract_review');
    const gc = await loggedIn(world.tenant.gc.email);
    expect((await accept(gc, id, world.tenant.handlerOne.id)).status).toBe(200);
    const handler = world.tenant.handlerOne.email;
    const link = `${localEnv.APP_BASE_URL}/requests/${id}`;
    const gcAlerts = () => alertsAbout(world.tenant.gc.email, id);
    const handlerAlerts = () => alertsAbout(handler, id);
    const gcEmails = () => emailsAbout(world.tenant.gc.email, reference);

    // Accepted Sunday 08:00, nothing is late yet: a pass at once and at Wednesday 12:29 alerts nobody.
    await sweepAt(SUN_0800);
    await sweepAt(WED_1229);
    expect(await handlerAlerts()).toEqual(['assigned']);
    expect(await gcAlerts()).toEqual([]);

    // 70% (Wednesday 12:30): the handler, in-app only, once however many passes run.
    await sweepAt(WED_1231);
    await sweepAt(WED_1231);
    await sweepAt(THU_1200);
    expect(await handlerAlerts()).toEqual(['assigned', 'sla_at_risk']);
    expect(await gcAlerts()).toEqual([]);
    expect(await gcEmails()).toEqual([]);

    // Breach (Thursday 17:00): one minute before is quiet, one minute after tells the GC once.
    await sweepAt(THU_1659);
    expect(await gcAlerts()).toEqual([]);
    await sweepAt(THU_1701);
    await sweepAt(THU_1701);
    expect(await gcAlerts()).toEqual(['sla_breached']);
    const breach = await gcEmails();
    expect(breach).toHaveLength(1);
    expect(breach[0]?.text).toContain(link);

    // The weekend counts no working time, so Saturday adds nothing; the handler is not told again.
    await sweepAt(SAT_1200);
    await sweepAt(SUN_1659);
    expect(await gcAlerts()).toEqual(['sla_breached']);
    expect(await gcEmails()).toHaveLength(1);

    // One working day later (Sunday 17:00): the GC again, once, with a second, different email.
    await sweepAt(SUN_1701);
    await sweepAt(SUN_1701);
    await sweepAt(SUN_1701);
    expect(await gcAlerts()).toEqual(['sla_breached', 'sla_breached_escalated']);
    expect(await handlerAlerts()).toEqual(['assigned', 'sla_at_risk']);
    const both = await gcEmails();
    expect(both).toHaveLength(2);
    expect(both[1]?.text).toContain(link);
    expect(both[1]?.subject).not.toBe(both[0]?.subject);
    // NFR-2: only the reference and a link, never the subject or the description.
    for (const mail of both) {
      expect(mail.text).not.toContain('Demo contract_review');
      expect(mail.text).not.toContain('phase 6 demo');
    }
  }, 90_000);

  it('the two triage alerts reach the GC at 70% of the notice time, in-app, and at notice breach, in-app and by email', async () => {
    await serverAt(SUN_0800);
    const world = await newWorld();
    const { id, reference } = await file(world, 'legal_opinion');
    const gcAlerts = () => alertsAbout(world.tenant.gc.email, id);
    const gcEmails = () => emailsAbout(world.tenant.gc.email, reference);

    // Filed Sunday 08:00 with 480 notice minutes: 70% is 13:36, the notice runs out at 16:00.
    await sweepAt(SUN_1335);
    expect(await gcAlerts()).toEqual([]);

    await sweepAt(SUN_1337);
    await sweepAt(SUN_1337);
    expect(await gcAlerts()).toEqual(['notice_at_risk']);
    expect(await gcEmails()).toEqual([]);

    await sweepAt(SUN_1559);
    expect(await gcAlerts()).toEqual(['notice_at_risk']);

    await sweepAt(SUN_1601);
    await sweepAt(SUN_1601);
    expect(await gcAlerts()).toEqual(['notice_at_risk', 'notice_breached']);
    const mails = await gcEmails();
    expect(mails).toHaveLength(1);
    expect(mails[0]?.text).toContain(`${localEnv.APP_BASE_URL}/requests/${id}`);
  }, 60_000);

  it('a pass one minute after a threshold fires and one minute before does not (NFR-8), for the 70% alert and for breach', async () => {
    await serverAt(SUN_0800);
    const world = await newWorld();
    const { id } = await file(world, 'contract_review');
    const gc = await loggedIn(world.tenant.gc.email);
    expect((await accept(gc, id, world.tenant.handlerOne.id)).status).toBe(200);
    const handler = world.tenant.handlerOne.email;

    // 70% is Wednesday 12:30.
    await sweepAt(WED_1229);
    expect(await alertsAbout(handler, id)).toEqual(['assigned']);
    await sweepAt(WED_1231);
    expect(await alertsAbout(handler, id)).toEqual(['assigned', 'sla_at_risk']);

    // Breach is Thursday 17:00 (strictly after).
    await sweepAt(THU_1659);
    expect(await alertsAbout(world.tenant.gc.email, id)).toEqual([]);
    await sweepAt(THU_1701);
    expect(await alertsAbout(world.tenant.gc.email, id)).toEqual(['sla_breached']);
  }, 60_000);

  it('a request paused at 69% does not alert, and alerts once after it resumes and crosses 70% (FR-6.4)', async () => {
    await serverAt(SUN_0800);
    const world = await newWorld();
    const { id } = await file(world, 'contract_review');
    const gc = await loggedIn(world.tenant.gc.email);
    expect((await accept(gc, id, world.tenant.handlerOne.id)).status).toBe(200);

    // Wednesday 12:03 is 1863 of 2700 counted minutes, 69%: the handler asks, so the clock stops.
    await serverAt(WED_1203);
    const handler = await loggedIn(world.tenant.handlerOne.email);
    const asked = await handler.call(
      'postMessage',
      `/requests/${id}/messages`,
      handler.json('POST', {
        kind: 'question',
        body: 'Which entity signed?',
        attachmentIds: [],
        answersMessageId: null,
      }),
    );
    expect(asked.status).toBe(201);
    const questionId: string = asked.json().id;

    // Days of waiting pass 70% on the calendar but not on the clock: nothing fires, however often.
    await sweepAt(THU_1200);
    await sweepAt(SAT_1200);
    expect(await alertsAbout(world.tenant.handlerOne.email, id)).toEqual(['assigned']);

    // Sunday 08:00 the requester answers and the clock runs: 27 minutes remain to 1890, so 08:27.
    await serverAt(SUN_15_0800);
    const requester = await loggedIn(world.requester.email);
    const answered = await requester.call(
      'postMessage',
      `/requests/${id}/messages`,
      requester.json('POST', {
        kind: 'answer',
        body: 'Acme Holding signed it.',
        attachmentIds: [],
        answersMessageId: questionId,
      }),
    );
    expect(answered.status).toBe(201);

    await sweepAt(SUN_15_0826);
    expect(await alertsAbout(world.tenant.handlerOne.email, id)).toEqual([
      'assigned',
      'question_answered',
    ]);
    await sweepAt(SUN_15_0828);
    await sweepAt(SUN_15_0828);
    expect(await alertsAbout(world.tenant.handlerOne.email, id)).toEqual([
      'assigned',
      'question_answered',
      'sla_at_risk',
    ]);
    expect(await alertsAbout(world.tenant.gc.email, id)).toEqual([]);
  }, 120_000);

  it('a request reassigned past 70% alerts its new handler once, and no pass adds a second (FR-6.6)', async () => {
    await serverAt(SUN_0800);
    const world = await newWorld();
    const { id } = await file(world, 'contract_review');
    const gc = await loggedIn(world.tenant.gc.email);
    expect((await accept(gc, id, world.tenant.handlerOne.id)).status).toBe(200);

    // Wednesday 13:00 is 1620 + 300 = 1920 of 2700 minutes, 71%, and no pass has run.
    await serverAt(WED_1300);
    const manager = await loggedIn(world.tenant.gc.email);
    const moved = await manager.call(
      'reassignRequest',
      `/requests/${id}/reassign`,
      manager.json('POST', { handlerId: world.tenant.handlerTwo.id }),
    );
    expect(moved.status).toBe(200);

    const newHandler = world.tenant.handlerTwo.email;
    const oldHandler = world.tenant.handlerOne.email;
    // The alert is written with the reassignment itself, before any pass.
    expect(await alertsAbout(newHandler, id)).toEqual(['assigned', 'sla_at_risk']);

    await sweepAt(WED_1300);
    await sweepAt(WED_1300);
    expect(await alertsAbout(newHandler, id)).toEqual(['assigned', 'sla_at_risk']);
    expect(await alertsAbout(oldHandler, id)).toEqual(['assigned', 'unassigned']);
  }, 90_000);

  it('GET /oversight as the GC over the 20-request seed answers the written table, and each count is the length of its queue', async () => {
    const seed = await seedOversight(t.deps);
    await serverAt(OVERSIGHT_NOW.toISOString());
    const gc = await loggedIn(seed.tenant.gc.email);
    const period = `from=${OVERSIGHT_PERIOD.from}&to=${OVERSIGHT_PERIOD.to}`;
    const oversight = async (bucket: string) => {
      const res = await gc.call('getOversight', `/oversight?${period}&bucket=${bucket}`);
      expect(res.status).toBe(200);
      return res.json();
    };

    async function queue(name: string) {
      const items: { id: string; clock: { status: string } | null }[] = [];
      let cursor: string | undefined;
      do {
        const res = await gc.call(
          'listRequests',
          `/requests?queue=${name}&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
        );
        expect(res.status, name).toBe(200);
        const page = res.json();
        items.push(...page.items);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      return items;
    }

    const week = await oversight('week');
    expect(week.counts).toEqual(EXPECTED_OVERSIGHT.counts);
    expect(week.loggedOnBehalf).toEqual(EXPECTED_OVERSIGHT.loggedOnBehalf);
    expect(week.timeToAccept).toEqual(EXPECTED_OVERSIGHT.timeToAcceptByWeek);
    const handlers = { one: seed.tenant.handlerOne.id, two: seed.tenant.handlerTwo.id };
    expect(
      week.workload.map(({ handler, ...figures }: { handler: { id: string } }) => ({
        handler: handler.id,
        ...figures,
      })),
    ).toEqual(
      EXPECTED_OVERSIGHT.workload.map(({ handler, ...figures }) => ({
        handler: handlers[handler],
        ...figures,
      })),
    );
    expect((await oversight('month')).timeToAccept).toEqual(EXPECTED_OVERSIGHT.timeToAcceptByMonth);

    // Each count opens the list behind it, and the list holds exactly the requests the table names.
    const { counts } = week;
    const queues = {
      triage: counts.waitingTriage,
      open: counts.open,
      at_risk: counts.atRisk,
      overdue: counts.overdue,
      paused_requester: counts.pausedOnRequester,
      paused_court: counts.pausedOnCourt,
      closed: counts.closedCompleted + counts.closedWithdrawn,
    };
    for (const [name, figure] of Object.entries(queues)) {
      const items = await queue(name);
      expect(items.length, name).toBe(figure);
      const keys = EXPECTED_OVERSIGHT.queues[name as keyof typeof EXPECTED_OVERSIGHT.queues];
      expect(items.map((i) => i.id).sort(), name).toEqual(
        keys.map((key: SeedKey) => seed.ids[key]).sort(),
      );
    }
    expect((await queue('triage')).filter((item) => item.clock?.status === 'overdue').length).toBe(
      counts.triageOverdue,
    );
  }, 90_000);

  it('NOT_BUILT holds no phase 6 operation', () => {
    for (const operation of [
      'getOversight',
      'listRequests',
      'listNotifications',
      'reassignRequest',
    ]) {
      expect(loadContract().operationIds).toContain(operation);
      expect(NOT_BUILT.has(operation), operation).toBe(false);
    }
  });
});
