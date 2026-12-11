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
import { addRequester, makeBareTenant, makeTenant, TEST_PASSWORD } from '../support/tenant.ts';

/**
 * The phase 7 exit demos (phase-7.md T17b), against a listening server with the clock pinned and
 * no Acme seed (`seed: false`), so the demo adds `acme-demo.sa` itself. People act over HTTP; the
 * sweep's pass, which sends the queued emails and fires the alerts, is called from here with its
 * own pinned clock, and the server runs without a sweep so nothing else holds the pass lock.
 *
 * Demo 1 is the first week of a tenant holding only a Tenant-Admin (FR-1.10).
 *
 * Demo 2: the default calendar is Sunday to Thursday, 08:00 to 17:00, 540 working minutes a day.
 * A contract_review of normal priority has 5 working days = 2700 counted minutes. Filed and
 * accepted on Sunday 2026-11-08 08:00 Riyadh (+03:00):
 *   Sunday to Wednesday is 4 x 540 = 2160 minutes; 70% = 1890 minutes = Wednesday 12:30.
 *   Without a holiday the deadline is Thursday 2026-11-12 17:00 = 14:00Z.
 *   With Thursday 2026-11-12 a holiday, Thursday counts nothing, the weekend counts nothing, and
 *   the last 540 minutes are Sunday 2026-11-15, so the deadline is Sunday 17:00 = 14:00Z: one working day later.
 *   The escalation comes one working day (540 counted minutes) after the deadline: without the
 *   holiday Sunday 2026-11-15 17:00, with it Monday 2026-11-16 17:00.
 * An alert is strictly after its instant (breach from 17:00:00.001).
 *
 * Demo 2b, the exit line itself: a legal_opinion of normal priority has 10 working days = 5400
 * counted minutes, accepted Sunday 2026-11-08 08:00 Riyadh. The days counted are
 *   Sun 8, Mon 9, Tue 10, Wed 11, Thu 12 (5), Sun 15, Mon 16, Tue 17, Wed 18, Thu 19 (10),
 * so the deadline is Thursday 2026-11-19 17:00 = 2026-11-19T14:00:00.000Z. At Sunday 10:00 the
 * IT-Admin adds Tuesday 2026-11-17 as a holiday: it counts nothing, so the tenth day is the next
 * working day, Sunday 2026-11-22 (Fri 20 and Sat 21 are the weekend), and the deadline is
 * 2026-11-22T14:00:00.000Z, exactly one working day later. A new tenant is seeded with the default
 * calendar (src/organization/core/default-calendar.ts): National Day 2026-09-23, then Ramadan and
 * both Eids of Hijri 1448 in 2027, and Founding Day 2027-02-22, so none falls from 8 to 22 November.
 */
const SUN_0800 = '2026-11-08T08:00:00+03:00';
const SUN_1000 = '2026-11-08T10:00:00+03:00'; // demo 2b: the IT-Admin adds Tuesday 2026-11-17
const WED_1231 = '2026-11-11T12:31:00+03:00'; // one minute after 70%
const WED_1300 = '2026-11-11T13:00:00+03:00'; // the IT-Admin adds the holiday
const THU_1701 = '2026-11-12T17:01:00+03:00'; // one minute after the old deadline
const SUN_1659 = '2026-11-15T16:59:00+03:00'; // one minute before the new deadline
const SUN_1701 = '2026-11-15T17:01:00+03:00'; // one minute after it, and after the old escalation instant
const MON_1659 = '2026-11-16T16:59:00+03:00'; // one minute before the moved escalation
const MON_1701 = '2026-11-16T17:01:00+03:00'; // one minute after it

const t = useTestDeps();
let server: DemoServer | undefined;

async function serverAt(pinned: string) {
  await server?.stop();
  server = await startDemoServer(t.url, pinned, { sweep: false, seed: false });
}

afterAll(() => server?.stop());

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

function anonymous() {
  if (!server) throw new Error('No server');
  return browserOn(server.base);
}

/** The token in the newest email to `address`, from its link `${APP_BASE_URL}<path>?token=...`. */
async function tokenEmailedTo(address: string, path: string): Promise<string> {
  const mails = (await mailTo(address)).sort((a, b) => b.created.localeCompare(a.created));
  const link = mails.map((m) => m.text).find((text) => text.includes(`${path}?token=`));
  const token = link?.match(new RegExp(`${path}\\?token=([^\\s&"<>]+)`))?.[1];
  if (!token) throw new Error(`No ${path} link emailed to ${address}`);
  expect(link).toContain(`${localEnv.APP_BASE_URL}${path}?token=`);
  return token;
}

const submission = (subject: string) => ({
  serviceType: 'legal_opinion',
  priority: 'normal',
  urgentReason: null,
  subject,
  description: 'Created by the phase 7 demo.',
  attachmentIds: [],
  onBehalfOf: null,
  acceptNow: null,
});

describe('phase 7 exit demos, against a running server with the clock pinned', {
  timeout: DEMO_TEST_TIMEOUT,
}, () => {
  it('a tenant holding only a Tenant-Admin adds its domain, invites a GC who accepts, appoints them, and a new requester signs up and submits (FR-1.10)', async () => {
    await serverAt(SUN_0800);
    const early = { db: t.deps.db, now: () => new Date('2026-11-01T00:00:00+03:00') };
    const bare = await makeBareTenant(early, { name: `Demo 7 ${randomUUID()}` });
    const domain = 'acme-demo.sa';
    const invitee = `farah@${domain}`;
    const requesterEmail = `sara@${domain}`;
    await clearMailTo(invitee);
    await clearMailTo(requesterEmail);

    // The tenant holds one person and no domain: no one can sign up yet.
    const admin = await loggedIn(bare.tenantAdmin.email);
    const stranger = anonymous();
    const before = await stranger.call(
      'signup',
      '/auth/signup',
      stranger.json('POST', { email: requesterEmail, name: 'Sara', locale: 'en' }),
    );
    expect(before.status).toBe(422);

    // The Tenant-Admin adds the domain.
    const added = await admin.call(
      'addEmailDomain',
      '/email-domains',
      admin.json('POST', { domain }),
    );
    expect(added.status).toBe(201);
    expect(added.json().domain).toBe(domain);

    // The Tenant-Admin invites a person; the invitation email carries the link.
    const invited = await admin.call(
      'inviteUser',
      '/users/invitations',
      admin.json('POST', { email: invitee, name: 'Farah Al-Otaibi', roles: [] }),
    );
    expect(invited.status).toBe(201);
    expect(invited.json().status).toBe('invited');
    await sweepAt(SUN_0800);
    const inviteToken = await tokenEmailedTo(invitee, '/accept-invite');

    // The invitee accepts through the link and logs in.
    const guest = anonymous();
    const accepted = await guest.call(
      'acceptInvite',
      '/auth/accept-invite',
      guest.json('POST', {
        token: inviteToken,
        name: 'Farah Al-Otaibi',
        password: TEST_PASSWORD,
        locale: 'en',
      }),
    );
    expect(accepted.status).toBe(204);
    await loggedIn(invitee);

    // A new requester signs up and verifies; the tenant has no GC, so the submit is refused.
    const newcomer = anonymous();
    const signedUp = await newcomer.call(
      'signup',
      '/auth/signup',
      newcomer.json('POST', { email: requesterEmail, name: 'Sara Al-Qahtani', locale: 'en' }),
    );
    expect(signedUp.status).toBe(202);
    await sweepAt(SUN_0800);
    const verified = await newcomer.call(
      'verifyEmail',
      '/auth/verify-email',
      newcomer.json('POST', {
        token: await tokenEmailedTo(requesterEmail, '/verify-email'),
        password: TEST_PASSWORD,
      }),
    );
    expect(verified.status).toBe(204);
    const requester = await loggedIn(requesterEmail);
    const refused = await requester.call(
      'createRequest',
      '/requests',
      requester.json('POST', submission('Before the GC')),
    );
    expect(refused.status).toBe(409);
    expect(refused.json().code).toBe('tenant_not_ready');

    // The Tenant-Admin appoints the invitee GC; the same submit now succeeds.
    const appointed = await admin.call(
      'appointGc',
      '/gc-appointment',
      admin.json('POST', { userId: invited.json().id }),
    );
    expect(appointed.status).toBe(200);
    expect(appointed.json().roles.map((r: { role: string }) => r.role)).toContain('gc');
    const filed = await requester.call(
      'createRequest',
      '/requests',
      requester.json('POST', submission('After the GC')),
    );
    expect(filed.status).toBe(201);

    // The new GC sees it in triage.
    const gc = await loggedIn(invitee);
    const triage = await gc.call('listRequests', '/requests?queue=triage');
    expect(triage.status).toBe(200);
    expect(triage.json().items.map((i: { id: string }) => i.id)).toEqual([filed.json().id]);
  }, 60_000);

  it('the IT-Admin adds a holiday and an open request keeps its 70% alert, its deadline moves one working day, and its escalation fires one working day later', async () => {
    await serverAt(SUN_0800);
    const tenant = await makeTenant(
      { db: t.deps.db, now: () => new Date('2026-11-01T00:00:00+03:00') },
      { domain: `demo7-${randomUUID()}.sa` },
    );
    const requesterUser = await addRequester(
      { db: t.deps.db, now: () => new Date('2026-11-01T00:00:00+03:00') },
      tenant,
      'requester',
    );
    await clearMailTo(tenant.gc.email);

    const requester = await loggedIn(requesterUser.email);
    const form = new FormData();
    form.append(
      'file',
      new Blob([`%PDF-1.7\n${'Contract text '.repeat(100)}\n%%EOF\n`], { type: 'application/pdf' }),
      'Supply contract.pdf',
    );
    const upload = await requester.call('uploadAttachment', '/attachments', {
      method: 'POST',
      body: form,
    });
    expect(upload.status).toBe(201);
    const filed = await requester.call(
      'createRequest',
      '/requests',
      requester.json('POST', {
        ...submission('Demo contract_review'),
        serviceType: 'contract_review',
        attachmentIds: [upload.json().id],
      }),
    );
    expect(filed.status).toBe(201);
    const { id } = filed.json() as { id: string };
    const gc = await loggedIn(tenant.gc.email);
    const accepted = await gc.call(
      'acceptRequest',
      `/requests/${id}/accept`,
      gc.json('POST', { handlerId: tenant.handlerOne.id }),
    );
    expect(accepted.status).toBe(200);

    const deadline = async () => {
      const person = await loggedIn(tenant.gc.email);
      const res = await person.call('getRequest', `/requests/${id}`);
      expect(res.status).toBe(200);
      return res.json().clock.deadlineAt as string;
    };
    const alerts = async (email: string) => {
      const person = await loggedIn(email);
      const res = await person.call('listNotifications', '/notifications?limit=100');
      expect(res.status).toBe(200);
      return res
        .json()
        .items.filter((n: { requestId: string | null }) => n.requestId === id)
        .reverse()
        .map((n: { kind: string }) => n.kind);
    };
    const handler = tenant.handlerOne.email;

    // No holiday yet: the deadline is Thursday 17:00 (14:00Z); 70% passed Wednesday 12:30.
    expect(new Date(await deadline()).toISOString()).toBe('2026-11-12T14:00:00.000Z');
    await sweepAt(WED_1231);
    expect(await alerts(handler)).toEqual(['assigned', 'sla_at_risk']);

    // The IT-Admin adds Thursday 2026-11-12 as a holiday.
    await serverAt(WED_1300);
    const itAdmin = await loggedIn(tenant.itAdmin.email);
    const added = await itAdmin.call(
      'addCalendarDay',
      '/calendar/days',
      itAdmin.json('POST', {
        kind: 'holiday',
        label: 'company_day',
        startDate: '2026-11-12',
        endDate: '2026-11-12',
        hours: null,
      }),
    );
    expect(added.status).toBe(201);

    // The deadline moves by exactly one working day, to Sunday 2026-11-15 17:00 (14:00Z).
    expect(new Date(await deadline()).toISOString()).toBe('2026-11-15T14:00:00.000Z');

    // The 70% alert already sent is neither sent again nor taken back, however often the pass runs.
    await sweepAt(WED_1300);
    await sweepAt(WED_1300);
    expect(await alerts(handler)).toEqual(['assigned', 'sla_at_risk']);

    // The old deadline passes quietly: the request is not late on Thursday.
    await sweepAt(THU_1701);
    expect(await alerts(tenant.gc.email)).toEqual([]);

    // Breach is Sunday 17:00 (strictly after), once.
    await sweepAt(SUN_1659);
    expect(await alerts(tenant.gc.email)).toEqual([]);
    await sweepAt(SUN_1701);
    await sweepAt(SUN_1701);
    expect(await alerts(tenant.gc.email)).toEqual(['sla_breached']);

    // Without the holiday the escalation was Sunday 17:00; with it, Monday 17:00, once.
    await sweepAt(MON_1659);
    expect(await alerts(tenant.gc.email)).toEqual(['sla_breached']);
    await sweepAt(MON_1701);
    await sweepAt(MON_1701);
    expect(await alerts(tenant.gc.email)).toEqual(['sla_breached', 'sla_breached_escalated']);
    expect(await alerts(handler)).toEqual(['assigned', 'sla_at_risk']);
  }, 90_000);

  it('the IT-Admin adds a holiday next week and the deadline of an open request whose SLA crosses it moves by exactly one working day', async () => {
    await serverAt(SUN_0800);
    const early = { db: t.deps.db, now: () => new Date('2026-11-01T00:00:00+03:00') };
    const tenant = await makeTenant(early, { domain: `demo7b-${randomUUID()}.sa` });
    const requesterUser = await addRequester(early, tenant, 'requester');
    const requester = await loggedIn(requesterUser.email);
    const filed = await requester.call(
      'createRequest',
      '/requests',
      requester.json('POST', submission('Demo legal_opinion')),
    );
    expect(filed.status).toBe(201);
    const { id } = filed.json() as { id: string };
    const gc = await loggedIn(tenant.gc.email);
    const accepted = await gc.call(
      'acceptRequest',
      `/requests/${id}/accept`,
      gc.json('POST', { handlerId: tenant.handlerOne.id }),
    );
    expect(accepted.status).toBe(200);
    const deadline = async () => {
      const res = await gc.call('getRequest', `/requests/${id}`);
      expect(res.status).toBe(200);
      return res.json().clock.deadlineAt as string;
    };
    expect(new Date(await deadline()).toISOString()).toBe('2026-11-19T14:00:00.000Z');

    await serverAt(SUN_1000);
    const itAdmin = await loggedIn(tenant.itAdmin.email);
    const added = await itAdmin.call(
      'addCalendarDay',
      '/calendar/days',
      itAdmin.json('POST', {
        kind: 'holiday',
        label: 'company_day',
        startDate: '2026-11-17',
        endDate: '2026-11-17',
        hours: null,
      }),
    );
    expect(added.status).toBe(201);

    const after = await loggedIn(tenant.gc.email);
    const moved = await after.call('getRequest', `/requests/${id}`);
    expect(moved.status).toBe(200);
    expect(new Date(moved.json().clock.deadlineAt).toISOString()).toBe('2026-11-22T14:00:00.000Z');
  }, 60_000);

  // contract-coverage (test/contract-coverage.test.ts) already fails when a built operation keeps
  // its mark or a marked one has a route; this names the phase 7 operations as well.
  it('NOT_BUILT holds no phase 7 operation', () => {
    for (const operation of [
      'listEmailDomains',
      'addEmailDomain',
      'removeEmailDomain',
      'getCalendar',
      'updateCalendar',
      'listCalendarDays',
      'addCalendarDay',
      'updateCalendarDay',
      'removeCalendarDay',
      'listSlaPolicies',
      'updateSlaPolicy',
      'inviteUser',
      'getUser',
      'grantRole',
      'removeRole',
      'appointGc',
      'listAuditEvents',
    ]) {
      expect(loadContract().operationIds, operation).toContain(operation);
      expect(NOT_BUILT.has(operation), operation).toBe(false);
    }
  });
});
