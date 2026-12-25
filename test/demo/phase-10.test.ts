import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fixedNow } from '../../src/platform/time/now.ts';
import { createSweep } from '../../src/sweep/sweep.ts';
import {
  browser as browserOn,
  DEMO_TEST_TIMEOUT,
  type DemoServer,
  operatorBrowser,
  runScript,
  startDemoServer,
} from '../support/demo-server.ts';
import { localEnv, useTestDeps } from '../support/deps.ts';
import { clearMailTo, mailTo } from '../support/mailpit.ts';
import { authenticatorCode, secretOfUri } from '../support/operators.ts';
import { TEST_PASSWORD } from '../support/tenant.ts';

/**
 * The phase 10 exit demo (phase-10.md T19), against a listening server with the clock pinned, at
 * full password cost, with no Acme seed. The first Owner is made by the `operator:create-owner`
 * script, as the owner would run it; everything after is HTTP on one origin: the operator API
 * under `/op` and the tenant API under `/api`. The sweep's pass, which sends the queued
 * emails, is called from here; the server runs without a sweep so nothing else holds the pass lock.
 *
 * Authenticator codes: the clock is pinned, so every code is for the same 30-second step unless
 * moved. The server accepts one step either side and refuses a step at or before the last used,
 * so each sign-in of one operator types the code one step later than the one before.
 */
const PINNED = '2026-11-08T08:00:00+03:00';
const AT = new Date(PINNED);
const OWNER_EMAIL = 'first-owner@watheeq.sa';
const SUPPORT_EMAIL = 'support-operator@watheeq.sa';
const ADMIN_EMAIL = 'admin@nakheel.sa';
const DOMAIN = 'nakheel.sa';

const t = useTestDeps();
let server: DemoServer | undefined;

beforeAll(async () => {
  await Promise.all([OWNER_EMAIL, SUPPORT_EMAIL, ADMIN_EMAIL].map(clearMailTo));
  server = await startDemoServer(t.url, PINNED, { sweep: false, seed: false });
}, 30_000);
afterAll(() => server?.stop());

function base() {
  if (!server) throw new Error('No server');
  return server.base;
}

async function sweepOnce() {
  const sweep = createSweep(
    { ...t.deps, now: fixedNow(AT) },
    { log: { info: () => {}, warn: () => {}, error: () => {} } },
  );
  if (!(await sweep.tick()).ran) throw new Error('The sweep lock was taken');
}

/** The token in the newest email to `address`, from its link `${origin}<path>?token=...`. */
async function tokenEmailedTo(address: string, origin: string, path: string): Promise<string> {
  const mails = (await mailTo(address)).sort((a, b) => b.created.localeCompare(a.created));
  const text = mails.map((m) => m.text).find((body) => body.includes(`${origin}${path}?token=`));
  const link = text?.split(/[\s"<>]+/).find((part) => part.startsWith(`${origin}${path}?token=`));
  const token = link ? new URL(link).searchParams.get('token') : null;
  if (!token) throw new Error(`No ${path} link emailed to ${address}`);
  return token;
}

/** Links an authenticator from the emailed link and returns its secret and the signed-in browser. */
async function enrol(email: string) {
  const ops = operatorBrowser(base());
  const token = await tokenEmailedTo(email, `${localEnv.APP_BASE_URL}/operator`, '/enrol');
  const started = await ops.call(
    'startOperatorEnrolment',
    '/auth/enrol/start',
    ops.json('POST', { token }),
  );
  expect(started.status).toBe(200);
  expect(started.json().purpose).toBe('enrol');
  const secret = secretOfUri(started.json().otpauthUri);
  const finished = await ops.call(
    'finishOperatorEnrolment',
    '/auth/enrol/finish',
    ops.json('POST', { token, password: TEST_PASSWORD, code: authenticatorCode(secret, AT) }),
  );
  expect(finished.status).toBe(200);
  expect(finished.json().email).toBe(email);
  return { secret, ops };
}

async function signIn(email: string, secret: string, steps: number) {
  const ops = operatorBrowser(base());
  const res = await ops.call(
    'operatorLogin',
    '/auth/login',
    ops.json('POST', {
      email,
      password: TEST_PASSWORD,
      code: authenticatorCode(secret, AT, steps),
    }),
  );
  return { ops, res };
}

describe('phase 10 exit demo, against a running server with the clock pinned', {
  timeout: DEMO_TEST_TIMEOUT,
}, () => {
  it('the first Owner creates Nakheel, its Tenant-Admin accepts the invite, and the tenant sees Watheeq did it', async () => {
    // The first Owner is made by the script; the enrol link goes to the mailbox, not the shell.
    const printed = await runScript(t.url, PINNED, 'create-owner', [OWNER_EMAIL, 'First Owner']);
    expect(printed).toContain(OWNER_EMAIL);
    await sweepOnce();

    // The Owner links an authenticator from the emailed link and is signed in by it.
    const enrolled = await enrol(OWNER_EMAIL);
    const me = await enrolled.ops.call('getOperatorMe', '/me');
    expect(me.json()).toMatchObject({ email: OWNER_EMAIL, role: 'owner' });

    // Operator sign-in needs the password and a fresh code: the code used to enrol
    // is refused, a missing code is refused, and the next step's code is accepted.
    const reused = await signIn(OWNER_EMAIL, enrolled.secret, 0);
    expect(reused.res.status).toBe(401);
    const bare = operatorBrowser(base());
    const noCode = await bare.call(
      'operatorLogin',
      '/auth/login',
      bare.json('POST', { email: OWNER_EMAIL, password: TEST_PASSWORD }),
    );
    expect(noCode.status).toBe(422);
    const owner = await signIn(OWNER_EMAIL, enrolled.secret, 1);
    expect(owner.res.status).toBe(200);

    // The Owner invites a Support operator, who links an authenticator and may not list operators.
    const invitedOperator = await owner.ops.call(
      'inviteOperator',
      '/operators',
      owner.ops.json('POST', { email: SUPPORT_EMAIL, name: 'Reem Support', role: 'support' }),
    );
    expect(invitedOperator.status).toBe(201);
    await sweepOnce();
    const support = await enrol(SUPPORT_EMAIL);
    const refusedList = await support.ops.call('listOperators', '/operators');
    expect(refusedList.status).toBe(403);

    // The Owner creates Nakheel with its domain and Tenant-Admin.
    const created = await owner.ops.call(
      'createTenant',
      '/tenants',
      owner.ops.json('POST', {
        name: 'Nakheel',
        adminEmail: ADMIN_EMAIL,
        adminName: 'Layla Al-Otaibi',
        domain: DOMAIN,
      }),
    );
    expect(created.status).toBe(201);
    expect(created.json()).toMatchObject({
      name: 'Nakheel',
      domains: [DOMAIN],
      adminInvite: expect.anything(),
    });
    const tenantId = created.json().id as string;
    const shown = await owner.ops.call('getTenant', `/tenants/${tenantId}`);
    expect(shown.json().userCounts).toMatchObject({ invited: 1, active: 0 });

    // The Tenant-Admin accepts the emailed invite and signs in.
    await sweepOnce();
    const token = await tokenEmailedTo(ADMIN_EMAIL, localEnv.APP_BASE_URL, '/accept-invite');
    const admin = browserOn(base());
    const accepted = await admin.call(
      'acceptInvite',
      '/auth/accept-invite',
      admin.json('POST', {
        token,
        name: 'Layla Al-Otaibi',
        password: TEST_PASSWORD,
        locale: 'en',
      }),
    );
    expect(accepted.status).toBe(204);
    const loggedIn = await admin.call(
      'login',
      '/auth/login',
      admin.json('POST', { email: ADMIN_EMAIL, password: TEST_PASSWORD }),
    );
    expect(loggedIn.status).toBe(200);
    expect(loggedIn.json().roles).toContain('tenant_admin');

    // Each side refuses the other's session, under its own cookie name or moved to the other's.
    const [, operatorValue] = owner.ops.sessionCookie().split('=');
    const [, tenantValue] = admin.sessionCookie().split('=');
    for (const [path, cookie] of [
      ['/api/me', `watheeq_ops_session=${operatorValue}`],
      ['/api/me', `watheeq_session=${operatorValue}`],
      ['/op/me', `watheeq_session=${tenantValue}`],
      ['/op/me', `watheeq_ops_session=${tenantValue}`],
    ] as const) {
      const res = await fetch(`${base()}${path}`, {
        headers: { cookie },
        signal: AbortSignal.timeout(10_000),
      });
      expect(res.status, `${path} with ${cookie.split('=')[0]}`).toBe(401);
    }

    // The tenant's record of changes shows the creation as done by Watheeq, with no person.
    const audit = await admin.call('listAuditEvents', '/audit-events');
    expect(audit.status).toBe(200);
    const events = audit.json().items as {
      action: string;
      actor: unknown;
      actorKind: string;
      data: Record<string, unknown>;
    }[];
    const byWatheeq = events.filter((e) => e.actorKind === 'watheeq');
    expect(byWatheeq.map((e) => e.action).sort()).toEqual(['tenant.created', 'user.invited']);
    for (const event of byWatheeq) expect(event.actor).toBeNull();
    expect(events.find((e) => e.action === 'tenant.created')?.data).toMatchObject({
      name: 'Nakheel',
      domain: DOMAIN,
    });

    // The operator record holds the same creation, by the Owner, and the Owner's own steps.
    const record = await owner.ops.call('listOperatorEvents', '/operator-events');
    expect(record.status).toBe(200);
    const actions = (record.json().items as { action: string }[]).map((e) => e.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'operator.created',
        'operator.enrolled',
        'operator.signed_in',
        'operator.invited',
        'tenant.created',
      ]),
    );
    const mine = await owner.ops.call('getOperatorMe', '/me');
    const createdEvent = (
      record.json().items as { action: string; operator: { id: string } | null }[]
    ).find((e) => e.action === 'tenant.created');
    expect(createdEvent?.operator?.id).toBe(mine.json().id);
  });
});
