import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { login as loginCommand } from '../src/auth/commands/login.ts';
import { signup } from '../src/auth/commands/signup.ts';
import { hashToken } from '../src/auth/verification-token.ts';
import { addEmailDomain } from '../src/organization/commands/add-email-domain.ts';
import { removeEmailDomain } from '../src/organization/commands/remove-email-domain.ts';
import { addDays, riyadhDate } from '../src/organization/core/tenant-lifecycle.ts';
import { loadContract } from '../src/platform/contract/contract.ts';
import type { Db } from '../src/platform/db/db.ts';
import { fixedNow, type Now } from '../src/platform/time/now.ts';
import { createRequest } from '../src/requests/commands/create-request.ts';
import { testActor } from './support/actors.ts';
import { assertMatchesContract } from './support/contract-response.ts';
import { DEMO_INSTANT, useTestDeps } from './support/deps.ts';
import { NOT_BUILT } from './support/operations.ts';
import {
  addRequester,
  makeTenant,
  makeTenantWithoutSection,
  TEST_PASSWORD,
} from './support/tenant.ts';
import { dateOfDay, deletionDay } from './support/tenant-lifecycle.ts';

/**
 * ADR 0017, FR-O5.1, FR-O6.2: a suspended tenant and an ended one (read-only from its end date
 * through its last read-only day) refuse every operation that changes something with 409
 * `tenant_suspended` or `tenant_ended` and write nothing, while every read, download, and operation
 * marked `x-when-read-only: allowed` answers.
 *
 * The walk starts from the contract: every built operation must be in exactly one list below,
 * and the list must agree with the contract's method and mark, so a new operation fails
 * `every built operation is classified` until a person decides which side it is on.
 * A refused operation is called with an empty body and made-up IDs: the gate comes before
 * validation, 404, and 403, so a missing gate shows as a 404 or 422 instead of the 409.
 *
 * Mutations (each removed alone, restored after; results in docs/phases/phase-11.md notes):
 * - the state check of src/organization/read-only-gate.ts: the walks go red;
 * - `access === 'closed'` in src/auth/session.ts: deletion day session case goes red;
 * - the closed check in src/auth/commands/login.ts: deletion day sign-in case goes red;
 * - the `isOpen` check at the top of src/auth/commands/signup.ts: the sign-up case goes red;
 * - each `isOpen` check on the tenant that holds the address in `signupOnce` (prepared or invited,
 *   pending, existing account): its own case of "an address that moved" goes red;
 * - `requireOpenTenant` in src/auth/commands/verify-email.ts and accept-invite.ts: their cases go red.
 * The password reset case is a live path with no guard of its own: the gate must let it through.
 */
const t = useTestDeps();
const contract = loadContract();

type Cookies = { gc: string; admin: string; requester: string; spare: string };
type Seeded = {
  tenantId: string;
  domain: string;
  handlerEmail: string;
  resetEmail: string;
  gcId: string;
  requesterId: string;
  requestId: string;
  attachmentId: string;
  pendingToken: string;
  pendingEmail: string;
  inviteToken: string;
  cookies: Cookies;
};

const apps: ReturnType<typeof buildApp>[] = [];
function appAt(now: Date) {
  const app = buildApp({ ...t.deps, now: fixedNow(now) });
  apps.push(app);
  return app;
}
let app: ReturnType<typeof buildApp>;

async function call(
  a: typeof app,
  method: string,
  path: string,
  cookie: string | null,
  json?: object,
) {
  const res = await a.inject({
    method: method as 'GET',
    url: `/api${path}`,
    headers: {
      origin: t.deps.config.APP_BASE_URL,
      ...(cookie ? { cookie } : {}),
      ...(json ? { 'content-type': 'application/json' } : {}),
    },
    ...(json ? { payload: JSON.stringify(json) } : {}),
  });
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null, raw: res };
}

async function login(a: typeof app, email: string): Promise<string> {
  const res = await call(a, 'POST', '/auth/login', null, { email, password: TEST_PASSWORD });
  const cookie = res.raw.cookies[0];
  if (res.status !== 200 || !cookie) throw new Error(`Login as ${email}: ${res.status}`);
  return `${cookie.name}=${cookie.value}`;
}

const tokenOf = (linkPath: string | null) =>
  new URL(linkPath ?? '', 'http://x').searchParams.get('token') ?? '';

/** A full tenant with the data every read needs, signed in at the pinned instant. */
async function seed(): Promise<Seeded> {
  const tenant = await makeTenant(t.deps, { domain: `read-only-${randomUUID()}.sa` });
  const sami = await addRequester(t.deps, tenant, 'Sami');
  const asGc = testActor(tenant.tenantId, tenant.gc.id, ['gc']);
  const asSami = testActor(tenant.tenantId, sami.id, ['requester']);
  const file = (actor: typeof asGc, onBehalfOf: { email: string; name: string } | null) =>
    createRequest(t.deps, actor, {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: 'Planted for the read-only walk',
      description: 'A request the read-only tenant still shows.',
      attachmentIds: [],
      onBehalfOf: onBehalfOf && { ...onBehalfOf, channel: 'call' },
      acceptNow: null,
    });
  const request = await file(asSami, null);
  const inviteEmail = `invitee-${randomUUID()}@${tenant.domain}`;
  await file(asGc, { email: inviteEmail, name: 'Khalid Al-Harbi' });
  const invite = await t.deps.db
    .selectFrom('users as u')
    .innerJoin('outbox_emails as e', (join) =>
      join.onRef('e.tenant_id', '=', 'u.tenant_id').onRef('e.user_id', '=', 'u.id'),
    )
    .select('e.link_path')
    .where('u.email', '=', inviteEmail)
    .executeTakeFirstOrThrow();
  const pendingEmail = `pending-${randomUUID()}@${tenant.domain}`;
  await signup(t.deps, { email: pendingEmail, name: 'Sara', locale: 'en' });
  const pending = await t.deps.db
    .selectFrom('users as u')
    .innerJoin('outbox_emails as e', (join) =>
      join.onRef('e.tenant_id', '=', 'u.tenant_id').onRef('e.user_id', '=', 'u.id'),
    )
    .select('e.link_path')
    .where('u.email', '=', pendingEmail)
    .executeTakeFirstOrThrow();
  const attachment = await t.deps.db
    .insertInto('attachments')
    .values({
      tenant_id: tenant.tenantId,
      uploaded_by: sami.id,
      request_id: request.id,
      filename: 'planted.pdf',
      content_type: 'application/pdf',
      size_bytes: 9,
      storage_key: `attachments/${tenant.tenantId}/${randomUUID()}`,
      uploaded_at: t.deps.now(),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return {
    tenantId: tenant.tenantId,
    domain: tenant.domain,
    handlerEmail: tenant.handlerOne.email,
    resetEmail: tenant.commercialHandler.email,
    gcId: tenant.gc.id,
    requesterId: sami.id,
    requestId: request.id,
    attachmentId: attachment.id,
    pendingToken: tokenOf(pending.link_path),
    pendingEmail,
    inviteToken: tokenOf(invite.link_path),
    cookies: {
      gc: await login(app, tenant.gc.email),
      admin: await login(app, tenant.tenantAdmin.email),
      requester: await login(app, sami.email),
      spare: await login(app, tenant.handlerTwo.email),
    },
  };
}

const suspend = (tenantId: string) =>
  t.deps.db
    .insertInto('tenant_suspensions')
    .values({ tenant_id: tenantId, started_at: t.deps.now() })
    .execute();
const endOn = (tenantId: string, endsOn: string) =>
  t.ownerDb.updateTable('tenants').set({ ends_on: endsOn }).where('id', '=', tenantId).execute();

/**
 * A hash of every table's rows (the sessions table by count only: each call touches its session),
 * so a changed, added, or removed row anywhere, an event in either record and an outbox email
 * included, changes the snapshot.
 */
async function snapshot(db: Db): Promise<Record<string, string>> {
  const { rows: tables } = await sql<{ table_name: string }>`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> 'schema_migrations'
    ORDER BY table_name`.execute(db);
  const out: Record<string, string> = {};
  for (const { table_name } of tables) {
    const body =
      table_name === 'sessions'
        ? sql`count(*)::text`
        : sql`md5(coalesce(string_agg(x::text, ',' ORDER BY x::text), ''))`;
    const { rows } = await sql<{ h: string }>`
      SELECT ${body} AS h FROM ${sql.table(table_name)} x`.execute(db);
    out[table_name] = rows[0]?.h ?? '';
  }
  return out;
}

const uuid = () => randomUUID();

/** Reads: every `GET` answers 200. `as` is the person whose permissions the read needs. */
const READS: Record<
  string,
  {
    path: (s: Seeded) => string;
    as?: keyof Cookies;
    /** What the read answers when it is not 200: the export exists only for an ended tenant. */
    answers?: Partial<Record<'open' | 'suspended', number>>;
  }
> = {
  getMe: { path: () => '/me' },
  listServiceTypes: { path: () => '/service-types' },
  listRequests: { path: () => '/requests' },
  lookupRequester: { path: () => '/requesters/lookup?email=someone@elsewhere.sa' },
  getRequest: { path: (s) => `/requests/${s.requestId}` },
  getRequestHistory: { path: (s) => `/requests/${s.requestId}/history` },
  listMessages: { path: (s) => `/requests/${s.requestId}/messages` },
  downloadAttachment: { path: (s) => `/attachments/${s.attachmentId}/download-link` },
  listNotifications: { path: () => '/notifications' },
  getOversight: { path: () => '/oversight' },
  listEmailDomains: { path: () => '/email-domains', as: 'admin' },
  getCalendar: { path: () => '/calendar', as: 'admin' },
  listCalendarDays: { path: () => '/calendar/days', as: 'admin' },
  listCalendarSuggestions: { path: () => '/calendar/suggestions', as: 'admin' },
  listSlaPolicies: { path: () => '/sla-policies', as: 'admin' },
  listSections: { path: () => '/sections', as: 'admin' },
  listUsers: { path: () => '/users', as: 'admin' },
  getUser: { path: (s) => `/users/${s.gcId}`, as: 'admin' },
  listAuditEvents: { path: () => '/audit-events', as: 'admin' },
  listErasureRequests: { path: () => '/erasure-requests' },
  getTenantExport: {
    path: () => '/tenant-export',
    answers: { open: 404, suspended: 404 },
  },
};

/** Marked `x-when-read-only: allowed`: answers, and the walk says what it answers. */
const ALLOWED: Record<string, (s: Seeded) => Promise<{ status: number; code?: string }>> = {
  login: async (s) => {
    const res = await call(app, 'POST', '/auth/login', null, {
      email: s.handlerEmail,
      password: TEST_PASSWORD,
    });
    return { status: res.status };
  },
  logout: async (s) => ({
    status: (await call(app, 'POST', '/auth/logout', s.cookies.spare)).status,
  }),
  requestPasswordReset: async (s) => ({
    status: (
      await call(app, 'POST', '/auth/password-reset/request', null, { email: s.handlerEmail })
    ).status,
  }),
  confirmPasswordReset: async () => {
    const res = await call(app, 'POST', '/auth/password-reset/confirm', null, {
      token: 'no-such-token',
      password: TEST_PASSWORD,
    });
    return { status: res.status, code: res.body.code };
  },
  verifyEmail: async () => {
    const res = await call(app, 'POST', '/auth/verify-email', null, {
      token: 'no-such-token',
      password: TEST_PASSWORD,
    });
    return { status: res.status, code: res.body.code };
  },
  resendVerification: async (s) => ({
    status: (await call(app, 'POST', '/auth/resend-verification', null, { email: s.pendingEmail }))
      .status,
  }),
};
const ALLOWED_ANSWERS: Record<string, { status: number; code?: string }> = {
  login: { status: 200 },
  logout: { status: 204 },
  requestPasswordReset: { status: 202 },
  confirmPasswordReset: { status: 400, code: 'token_invalid' },
  verifyEmail: { status: 400, code: 'token_invalid' },
  resendVerification: { status: 202 },
};

/** Changes behind a session: refused by the gate, whatever the body and the target. */
const REFUSED = [
  'updateMe',
  'createRequest',
  'deleteRequest',
  'acceptRequest',
  'rejectRequest',
  'editRequestInTriage',
  'reassignRequest',
  'moveRequestStage',
  'approveRequest',
  'sendBackRequest',
  'closeRequest',
  'withdrawRequest',
  'startCourtWait',
  'endCourtWait',
  'changeRequester',
  'postMessage',
  'uploadAttachment',
  'markNotificationRead',
  'addEmailDomain',
  'removeEmailDomain',
  'updateCalendar',
  'addCalendarDay',
  'updateCalendarDay',
  'removeCalendarDay',
  'changeCalendarDayYear',
  'resetCalendarDayYear',
  'acceptCalendarSuggestion',
  'updateSlaPolicy',
  'createSection',
  'updateSection',
  'deleteSection',
  'inviteUser',
  'resendInvitation',
  'deactivateUser',
  'reactivateUser',
  'grantRole',
  'removeRole',
  'appointGc',
  'endOutgoingGc',
  'decideErasureRequest',
];

/** No session, so the command judges the tenant it finds; each is proved in its own case below. */
const IN_COMMAND = ['signup', 'acceptInvite'];

const PATH_PARAMS: Record<string, () => string> = {
  serviceType: () => 'legal_opinion',
  priority: () => 'normal',
  role: () => 'handler',
  builtIn: () => 'national_day',
  repeatYear: () => '1448',
};
const pathFor = (operationId: string) =>
  contract
    .operation(operationId)
    .path.replaceAll(/\{([^}]+)\}/g, (_, name: string) => (PATH_PARAMS[name] ?? uuid)());

const built = () => contract.operationIds.filter((id) => !NOT_BUILT.has(id));

beforeAll(() => {
  app = appAt(DEMO_INSTANT);
});
afterAll(async () => {
  await Promise.all(apps.map((a) => a.close()));
});

describe('the walk reads the contract', () => {
  it('every built operation is classified, in the list its method and mark say', () => {
    const lists: [string, string[], (id: string) => boolean][] = [
      ['READS', Object.keys(READS), (id) => contract.operation(id).method === 'GET'],
      [
        'ALLOWED',
        Object.keys(ALLOWED),
        (id) =>
          contract.operation(id).method !== 'GET' && contract.operation(id).allowedWhenReadOnly,
      ],
      [
        'REFUSED',
        REFUSED,
        (id) => {
          const op = contract.operation(id);
          return op.method !== 'GET' && !op.allowedWhenReadOnly && !op.public;
        },
      ],
      [
        'IN_COMMAND',
        IN_COMMAND,
        (id) => {
          const op = contract.operation(id);
          return op.method !== 'GET' && !op.allowedWhenReadOnly && op.public;
        },
      ],
    ];
    const operations = built();
    expect(operations.length).toBeGreaterThanOrEqual(60);
    for (const [name, ids, belongs] of lists) {
      expect(ids.length, `${name} is empty`).toBeGreaterThan(0);
      // Each list holds exactly the built operations the contract puts there.
      expect(
        operations.filter(belongs).filter((id) => !ids.includes(id)),
        `built operations of ${name} that no list classifies`,
      ).toEqual([]);
      expect(
        ids.filter((id) => !operations.includes(id) || !belongs(id)),
        `${name} names an operation the contract does not put there`,
      ).toEqual([]);
    }
    const all = lists.flatMap(([, ids]) => ids);
    expect(new Set(all).size).toBe(all.length);
    expect(all.length).toBe(operations.length);
  });

  it('the data is real: a read answers 200 for each person while the tenant is open', async () => {
    const s = await seed();
    for (const [id, read] of Object.entries(READS)) {
      const res = await call(app, 'GET', read.path(s), s.cookies[read.as ?? 'gc']);
      expect(res.status, `${id}: ${JSON.stringify(res.body)}`).toBe(read.answers?.open ?? 200);
    }
  });
});

describe.each([
  ['suspended', 'tenant_suspended'],
  ['ended', 'tenant_ended'],
] as const)('a %s tenant', (label, code) => {
  let s: Seeded;
  beforeAll(async () => {
    s = await seed();
    if (label === 'suspended') await suspend(s.tenantId);
    else {
      await endOn(s.tenantId, riyadhDate(DEMO_INSTANT));
      // A stored row is enough: the walk signs a link and never fetches it.
      await t.deps.db
        .insertInto('tenant_exports')
        .values({
          tenant_id: s.tenantId,
          ends_on: riyadhDate(DEMO_INSTANT),
          status: 'ready',
          storage_key: `exports/${s.tenantId}/export.zip`,
          size_bytes: 1024,
          built_at: DEMO_INSTANT,
          next_attempt_at: DEMO_INSTANT,
          created_at: DEMO_INSTANT,
        })
        .execute();
    }
  });

  it('refuses every change with 409 and writes nothing, even to the GC with a made-up target', async () => {
    const before = await snapshot(t.deps.db);
    expect(Object.keys(before).length).toBeGreaterThan(30);
    for (const id of ['audit_events', 'operator_events', 'outbox_emails', 'requests'])
      expect(before[id], `${id} is in the snapshot`).toBeDefined();

    for (const id of REFUSED) {
      const operation = contract.operation(id);
      const res = await call(app, operation.method, pathFor(id), s.cookies.gc, {});
      expect(res.status, `${id}: ${JSON.stringify(res.body)}`).toBe(409);
      expect(res.body.code, id).toBe(code);
      assertMatchesContract(id, res.raw);
    }

    expect(await snapshot(t.deps.db)).toEqual(before);
  });

  it('answers every read with 200, a download included', async () => {
    for (const [id, read] of Object.entries(READS)) {
      const res = await call(app, 'GET', read.path(s), s.cookies[read.as ?? 'gc']);
      const expected = label === 'suspended' ? (read.answers?.suspended ?? 200) : 200;
      expect(res.status, `${id}: ${JSON.stringify(res.body)}`).toBe(expected);
      assertMatchesContract(id, res.raw);
    }
  });

  it('answers every marked operation', async () => {
    for (const [id, run] of Object.entries(ALLOWED)) {
      expect(await run(s), id).toEqual(ALLOWED_ANSWERS[id]);
    }
  });

  it('answers sign-up with the usual 202 and creates and sends nothing', async () => {
    const before = await snapshot(t.deps.db);
    const email = `stranger-${randomUUID()}@${s.domain}`;

    const res = await call(app, 'POST', '/auth/signup', null, {
      email,
      name: 'Stranger',
      locale: 'en',
    });
    const known = await call(app, 'POST', '/auth/signup', null, {
      email: s.pendingEmail,
      name: 'Sara',
      locale: 'en',
    });

    expect(res.status).toBe(202);
    expect(known.status).toBe(202);
    expect(await snapshot(t.deps.db)).toEqual(before);
  });

  it('completes a real password reset: the link from the request sets the new password', async () => {
    const asked = await call(app, 'POST', '/auth/password-reset/request', null, {
      email: s.resetEmail,
    });
    const link = await t.deps.db
      .selectFrom('outbox_emails as e')
      .innerJoin('users as u', (join) =>
        join.onRef('u.tenant_id', '=', 'e.tenant_id').onRef('u.id', '=', 'e.user_id'),
      )
      .select('e.link_path')
      .where('u.email', '=', s.resetEmail)
      .where('e.template', '=', 'reset_password')
      .executeTakeFirstOrThrow();
    const newPassword = 'a-new-passphrase-for-reset';

    const confirmed = await call(app, 'POST', '/auth/password-reset/confirm', null, {
      token: tokenOf(link.link_path),
      password: newPassword,
    });
    const signedIn = await call(app, 'POST', '/auth/login', null, {
      email: s.resetEmail,
      password: newPassword,
    });

    expect(asked.status).toBe(202);
    expect(confirmed.status).toBe(204);
    expect(signedIn.status).toBe(200);
  });

  it('refuses an invitation link with 409 and leaves the link unused', async () => {
    const before = await snapshot(t.deps.db);

    const res = await call(app, 'POST', '/auth/accept-invite', null, {
      token: s.inviteToken,
      name: 'Khalid Hassan',
      password: TEST_PASSWORD,
      locale: 'ar',
    });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe(code);
    expect(await snapshot(t.deps.db)).toEqual(before);
  });

  it('refuses verifying an account that is not yet active with 409 and leaves the link unused', async () => {
    const before = await snapshot(t.deps.db);

    const res = await call(app, 'POST', '/auth/verify-email', null, {
      token: s.pendingToken,
      password: TEST_PASSWORD,
    });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe(code);
    expect(await snapshot(t.deps.db)).toEqual(before);
  });

  it('keeps the 202 of a resend and sends nothing', async () => {
    const before = await snapshot(t.deps.db);

    const res = await call(app, 'POST', '/auth/resend-verification', null, {
      email: s.pendingEmail,
    });

    expect(res.status).toBe(202);
    const after = await snapshot(t.deps.db);
    // The hourly count is spent as for any address; the link and the emails are untouched.
    for (const table of ['email_verifications', 'outbox_emails', 'users'])
      expect(after[table], table).toBe(before[table]);
  });

  it('shows the request to its requester with no action, and refuses a new one', async () => {
    const detail = await call(app, 'GET', `/requests/${s.requestId}`, s.cookies.requester);
    expect(detail.status).toBe(200);
    expect(detail.body.allowedActions).toEqual([]);
    expect(detail.body.allowedMoveTargets).toEqual([]);
    expect(detail.body.allowedCloseOutcomes).toEqual([]);
    expect(detail.body.allowedEditServiceTypes).toEqual([]);
    const gcDetail = await call(app, 'GET', `/requests/${s.requestId}`, s.cookies.gc);
    expect(gcDetail.body.allowedActions).toEqual([]);

    const before = await snapshot(t.deps.db);
    const submitted = await call(app, 'POST', '/requests', s.cookies.requester, {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: 'One more',
      description: 'Filed in a read-only tenant.',
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    });
    expect(submitted.status).toBe(409);
    expect(submitted.body.code).toBe(code);
    expect(await snapshot(t.deps.db)).toEqual(before);
  });

  it('tells the client its state and deletion date in GET /me', async () => {
    const me = await call(app, 'GET', '/me', s.cookies.gc);

    assertMatchesContract('getMe', me.raw);
    expect(me.body.tenant).toEqual({
      id: s.tenantId,
      name: expect.any(String),
      state: label === 'suspended' ? 'suspended' : 'read_only',
      deletesOn: label === 'suspended' ? null : dateOfDay(riyadhDate(DEMO_INSTANT), deletionDay),
    });
    // Permissions describe roles only; the state decides what the client shows.
    expect(me.body.permissions.length).toBeGreaterThan(0);
  });
});

describe('a tenant that is both suspended and ended', () => {
  it('is refused as ended', async () => {
    const s = await seed();
    await suspend(s.tenantId);
    await endOn(s.tenantId, riyadhDate(DEMO_INSTANT));

    const res = await call(app, 'POST', '/requests', s.cookies.requester, {});
    const me = await call(app, 'GET', '/me', s.cookies.requester);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('tenant_ended');
    expect(me.body.tenant.state).toBe('read_only');
  });
});

describe('a tenant that works', () => {
  it('answers GET /me as active with no deletion date, and an end set for later with its date', async () => {
    const s = await seed();
    const open = await call(app, 'GET', '/me', s.cookies.gc);
    expect(open.body.tenant).toEqual({
      id: s.tenantId,
      name: expect.any(String),
      state: 'active',
      deletesOn: null,
    });

    await endOn(s.tenantId, addDays(riyadhDate(DEMO_INSTANT), 10));
    const later = await call(app, 'GET', '/me', s.cookies.gc);

    expect(later.body.tenant).toMatchObject({
      state: 'active',
      deletesOn: dateOfDay(addDays(riyadhDate(DEMO_INSTANT), 10), deletionDay),
    });
  });

  it('lets a resumed tenant change again, since the open suspension is what refuses', async () => {
    const s = await seed();
    await suspend(s.tenantId);
    const refused = await call(app, 'POST', '/requests', s.cookies.requester, {});
    await t.deps.db
      .updateTable('tenant_suspensions')
      .set({ ended_at: t.deps.now() })
      .where('tenant_id', '=', s.tenantId)
      .execute();

    const after = await call(app, 'POST', '/requests', s.cookies.requester, {});

    expect(refused.status).toBe(409);
    expect(after.status).toBe(422);
  });
});

describe('the day an ended tenant closes', () => {
  // The end date is day 1; the deletion day starts at 00:00 Riyadh, 21:00 UTC the evening before.
  // Written by hand: a date or instant computed as production computes it would agree with its bugs.
  const endsOn = '2026-11-08';
  let s: Seeded;
  beforeAll(async () => {
    s = await seed();
    await endOn(s.tenantId, endsOn);
  });
  const deletesOn = '2026-12-08';
  const lastReadOnlyLate = new Date('2026-12-07T20:50:00Z'); // 23:50 Riyadh, last read-only day
  const dueEarly = new Date('2026-12-07T21:10:00Z'); // 00:10 Riyadh, deletion day

  it('on the last read-only day reads and signs in; on the deletion day the same session and a new sign-in are refused', async () => {
    const readOnlyApp = appAt(lastReadOnlyLate);
    const dueApp = appAt(dueEarly);
    const cookie = await login(readOnlyApp, s.handlerEmail);
    const read = await call(readOnlyApp, 'GET', '/me', cookie);
    expect(read.status).toBe(200);
    expect(read.body.tenant).toMatchObject({ state: 'read_only', deletesOn });

    // Not `/me`: its own read answers 401 for a closed tenant too, which would hide the session hook.
    const session = await call(dueApp, 'GET', '/service-types', cookie);
    const signIn = await call(dueApp, 'POST', '/auth/login', null, {
      email: s.handlerEmail,
      password: TEST_PASSWORD,
    });
    const wrong = await call(dueApp, 'POST', '/auth/login', null, {
      email: s.handlerEmail,
      password: 'not-the-password',
    });

    expect(session.status).toBe(401);
    expect(session.body.code).toBe('unauthenticated');
    expect(signIn.status).toBe(401);
    expect(signIn.body.code).toBe('invalid_credentials');
    expect(wrong.status).toBe(401);
    expect(wrong.body.code).toBe('invalid_credentials');
  });

  it('signs in at 200 when the clock crosses midnight right after the sign-in judged the tenant', async () => {
    // The sign-in reads the clock `n` times; the call after that is the first one past midnight.
    let calls = 0;
    const counting: Now = () => {
      calls++;
      return lastReadOnlyLate;
    };
    await loginCommand(
      { ...t.deps, now: counting },
      { email: s.handlerEmail, password: TEST_PASSWORD, ip: '10.0.0.1' },
    );
    const n = calls;
    expect(n).toBeGreaterThan(0);
    let step = 0;
    const crossing: Now = () => new Date((++step <= n ? lastReadOnlyLate : dueEarly).getTime());
    const crossingApp = buildApp({ ...t.deps, now: crossing });
    apps.push(crossingApp);

    const res = await call(crossingApp, 'POST', '/auth/login', null, {
      email: s.handlerEmail,
      password: TEST_PASSWORD,
    });

    expect(res.status).toBe(200);
    expect(res.body.tenant).toMatchObject({ state: 'read_only', deletesOn });
  });

  it('refuses a session on the deletion day without touching it', async () => {
    const cookie = await login(appAt(lastReadOnlyLate), s.handlerEmail);
    const lastSeen = async () =>
      (
        await t.deps.db
          .selectFrom('sessions')
          .select('last_seen_at')
          .where('id_hash', '=', hashToken(cookie.split('=')[1] ?? ''))
          .executeTakeFirstOrThrow()
      ).last_seen_at;
    expect(await lastSeen()).toEqual(lastReadOnlyLate);

    const res = await call(appAt(dueEarly), 'GET', '/service-types', cookie);

    expect(res.status).toBe(401);
    expect(await lastSeen()).toEqual(lastReadOnlyLate);
  });
});

describe('an address that moved from a suspended tenant to an open one', () => {
  // B holds a prepared, a pending, and an active account on its domain, then drops the domain; A
  // adds it, and B is suspended. A signs-up on the domain are judged against A (open) at the top,
  // so only the holder checks inside `signupOnce` stop them.
  let domain: string;
  let preparedEmail: string;
  let pendingEmail: string;
  let activeEmail: string;
  beforeAll(async () => {
    const b = await makeTenantWithoutSection(t.deps, { domain: `moved-${randomUUID()}.sa` });
    domain = b.domain;
    preparedEmail = `prepared-${randomUUID()}@${domain}`;
    pendingEmail = `pending-${randomUUID()}@${domain}`;
    await createRequest(t.deps, testActor(b.tenantId, b.gc.id, ['gc']), {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: 'Logged for a person without an account',
      description: 'Leaves a prepared account behind.',
      attachmentIds: [],
      onBehalfOf: { email: preparedEmail, name: 'Prepared Person', channel: 'call' },
      acceptNow: null,
    });
    await signup(t.deps, { email: pendingEmail, name: 'Pending Person', locale: 'en' });
    activeEmail = (await addRequester(t.deps, b, 'Active')).email;

    const { id: domainId } = await t.deps.db
      .selectFrom('email_domains')
      .select('id')
      .where('domain', '=', domain)
      .where('tenant_id', '=', b.tenantId)
      .executeTakeFirstOrThrow();
    await removeEmailDomain(t.deps, testActor(b.tenantId, b.tenantAdmin.id, ['tenant_admin']), {
      domainId,
    });
    const a = await makeTenant(t.deps, { domain: `taker-${randomUUID()}.sa` });
    await addEmailDomain(t.deps, testActor(a.tenantId, a.tenantAdmin.id, ['tenant_admin']), {
      domain,
    });
    await suspend(b.tenantId);
  });

  it.each([
    ['prepared', () => preparedEmail],
    ['pending', () => pendingEmail],
    ['active', () => activeEmail],
  ] as const)('answers 202 for the %s account and writes nothing', async (_, emailOf) => {
    const before = await snapshot(t.deps.db);
    expect(Object.keys(before).length).toBeGreaterThan(30);

    const res = await call(app, 'POST', '/auth/signup', null, {
      email: emailOf(),
      name: 'Someone Else',
      locale: 'en',
    });

    expect(res.status).toBe(202);
    expect(await snapshot(t.deps.db)).toEqual(before);
  });
});
