import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { recordAuditEvent } from '../src/audit/commands/record-audit-event.ts';
import { permissionsOf } from '../src/core/permissions.ts';
import { addCalendarDay } from '../src/organization/commands/add-calendar-day.ts';
import { buildTenantExport } from '../src/organization/commands/build-tenant-export.ts';
import { changeCalendarDayYear } from '../src/organization/commands/change-calendar-day-year.ts';
import { removeCalendarDay } from '../src/organization/commands/remove-calendar-day.ts';
import { riyadhDate } from '../src/organization/core/tenant-lifecycle.ts';
import { loadContract } from '../src/platform/contract/contract.ts';
import { decideErasureRequest } from '../src/privacy/commands/decide-erasure-request.ts';
import { acceptRequest } from '../src/requests/commands/accept-request.ts';
import { createRequest } from '../src/requests/commands/create-request.ts';
import { withdrawRequest } from '../src/requests/commands/withdraw-request.ts';
import { appointGc } from '../src/users/commands/appoint-gc.ts';
import { testActor } from './support/actors.ts';
import { builtInDay, companyHoliday, insertDay } from './support/calendar-days.ts';
import { useTestDeps } from './support/deps.ts';
import { NOT_BUILT } from './support/operations.ts';
import { submitRequest } from './support/requests.ts';
import { seedSection } from './support/sections.ts';
import { addRequester, makeTenant, TEST_PASSWORD } from './support/tenant.ts';

/**
 * NFR-3, swept over the contract: one tenant's session and identifiers never reach another
 * tenant's data. Every built operation needs a case below; one without a case fails, so a new
 * endpoint cannot ship without its cross-tenant proof (codebase.md section 9).
 *
 * The cases run over real HTTP against a listening server, as the frontend calls it.
 * Each one is in tenant A's shoes, aiming at tenant B. Two kinds of case:
 * - operations behind a session: A's session given B's IDs is refused, or answers only A's data;
 * - public operations, which take no tenant at all: the tenant comes only from the email
 *   domain or token, so A's session cookie, sent along anyway, changes nothing.
 */
const t = useTestDeps();
let app: ReturnType<typeof buildApp>;
let base: string;

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
type Person = { id: string; email: string };
type Side = Tenant & { requester: Person; requestId: string; attachmentId: string };
let a: Side;
let b: Side;

/** One call as a browser on the frontend's page makes it: its Origin, and a cookie if logged in. */
async function call(
  method: string,
  path: string,
  { cookie, json, form }: { cookie?: string | undefined; json?: object; form?: FormData } = {},
) {
  const headers: Record<string, string> = { origin: t.deps.config.APP_BASE_URL };
  if (cookie) headers.cookie = cookie;
  if (json) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers,
    body: json ? JSON.stringify(json) : (form ?? null),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text ? JSON.parse(text) : null,
    cookie: res.headers.getSetCookie()[0]?.split(';')[0],
  };
}

/** A new session for this person; each call is its own session. */
async function sessionOf(person: { email: string }) {
  const res = await call('POST', '/auth/login', {
    json: { email: person.email, password: TEST_PASSWORD },
  });
  if (res.status !== 200 || !res.cookie) throw new Error(`Login as ${person.email}: ${res.status}`);
  return res.cookie;
}

const pdf = () => {
  const form = new FormData();
  form.append('file', new Blob(['%PDF-1.7\n'], { type: 'application/pdf' }), 'nda.pdf');
  return form;
};

/** A tenant with a requester who has submitted a request and uploaded a file not yet linked. */
async function side(label: string): Promise<Side> {
  const tenant = await makeTenant(t.deps, { domain: `iso-${label}-${randomUUID()}.sa` });
  const requester = await addRequester(t.deps, tenant, `Requester${label.toUpperCase()}`);
  const cookie = await sessionOf(requester);
  const upload = await call('POST', '/attachments', { cookie, form: pdf() });
  const submit = await call('POST', '/requests', {
    cookie,
    json: {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: `Request of tenant ${label}`,
      description: 'Does the overtime policy comply with the labour law?',
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    },
  });
  if (upload.status !== 201 || submit.status !== 201) throw new Error(`Setup of tenant ${label}`);
  return { ...tenant, requester, requestId: submit.body.id, attachmentId: upload.body.id };
}

/** Signs a new person up on this tenant's domain and returns them and their verification token. */
async function pendingUserOf(tenant: Tenant, cookie?: string) {
  const email = `pending-${randomUUID()}@${tenant.domain}`;
  const res = await call('POST', '/auth/signup', {
    cookie,
    json: { email, name: 'Pending Person', locale: 'en' },
  });
  expect(res.status).toBe(202);
  const row = await t.deps.db
    .selectFrom('users as u')
    .innerJoin('outbox_emails as e', (join) =>
      join.onRef('e.tenant_id', '=', 'u.tenant_id').onRef('e.user_id', '=', 'u.id'),
    )
    .select(['u.id', 'u.tenant_id', 'e.link_path'])
    .where('u.email', '=', email)
    .executeTakeFirstOrThrow();
  const token = new URL(row.link_path ?? '', 'http://x').searchParams.get('token') ?? '';
  return { id: row.id, email, tenantId: row.tenant_id, token };
}

const userRow = (id: string) =>
  t.deps.db
    .selectFrom('users')
    .select(['tenant_id', 'name', 'status'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();

const DAY = companyHoliday('2031-05-04');

/** A holiday of `side`, added straight to the table, and its ID. */
const addDayOf = (side: { tenantId: string }) =>
  insertDay(t.deps.db, side.tenantId, { startDate: '2031-05-04' });

const dayRow = (id: string) =>
  t.deps.db.selectFrom('calendar_days').selectAll().where('id', '=', id).executeTakeFirst();

/** A's call on a changed year of B's yearly holiday is 404 and leaves B's rows and events. */
async function refusedOnTheirYear(method: 'PUT' | 'DELETE', json?: object) {
  const actor = testActor(b.tenantId, b.tenantAdmin.id, ['tenant_admin']);
  const dayId = await addCalendarDay(t.deps, actor, { ...DAY, repeats: 'yearly' });
  await changeCalendarDayYear(t.deps, actor, {
    dayId,
    repeatYear: 2032,
    startDate: '2032-05-05',
    lengthDays: 1,
  });
  const theirs = async () => ({
    day: await dayRow(dayId),
    changes: await t.deps.db
      .selectFrom('calendar_day_changes')
      .selectAll()
      .where('calendar_day_id', '=', dayId)
      .execute(),
    events: await t.deps.db
      .selectFrom('audit_events')
      .select(['id', 'action'])
      .where('tenant_id', '=', b.tenantId)
      .orderBy('id')
      .execute(),
  });
  const before = await theirs();
  expect(before.changes).toHaveLength(1);

  const res = await call(method, `/calendar/days/${dayId}/years/2032`, {
    cookie: await sessionOf(a.tenantAdmin),
    ...(json ? { json } : {}),
  });

  expect(res.status).toBe(404);
  expect(res.body.code).toBe('not_found');
  expect(await theirs()).toEqual(before);
}

/** The cross-tenant case of each built operation, keyed by operationId. */
const CASES: Record<string, () => Promise<void>> = {
  async signup() {
    const pending = await pendingUserOf(b, await sessionOf(a.gc));

    expect(pending.tenantId).toBe(b.tenantId);
  },

  async verifyEmail() {
    const pending = await pendingUserOf(b);

    const res = await call('POST', '/auth/verify-email', {
      cookie: await sessionOf(a.gc),
      json: { token: pending.token, password: TEST_PASSWORD },
    });

    expect(res.status).toBe(204);
    expect(await userRow(pending.id)).toMatchObject({ tenant_id: b.tenantId, status: 'active' });
  },

  // The token is the only thing that names the tenant: A's session, sent along, completes B's
  // account inside B and touches nothing of A's.
  async acceptInvite() {
    const email = `invitee-${randomUUID()}@${b.domain}`;
    const logged = await call('POST', '/requests', {
      cookie: await sessionOf(b.gc),
      json: {
        serviceType: 'legal_opinion',
        priority: 'normal',
        urgentReason: null,
        subject: 'Logged for a new person',
        description: 'The person has no account yet.',
        attachmentIds: [],
        onBehalfOf: { email, name: 'Invitee', channel: 'call' },
        acceptNow: null,
      },
    });
    expect(logged.status).toBe(201);
    const row = await t.deps.db
      .selectFrom('users as u')
      .innerJoin('outbox_emails as e', (join) =>
        join.onRef('e.tenant_id', '=', 'u.tenant_id').onRef('e.user_id', '=', 'u.id'),
      )
      .select(['u.id', 'u.tenant_id', 'e.link_path'])
      .where('u.email', '=', email)
      .executeTakeFirstOrThrow();
    const token = new URL(row.link_path ?? '', 'http://x').searchParams.get('token') ?? '';
    const activeInA = async () =>
      (
        await t.deps.db
          .selectFrom('users')
          .select((eb) => eb.fn.countAll<string>().as('n'))
          .where('tenant_id', '=', a.tenantId)
          .where('status', '=', 'active')
          .executeTakeFirstOrThrow()
      ).n;
    const before = await activeInA();

    const res = await call('POST', '/auth/accept-invite', {
      cookie: await sessionOf(a.gc),
      json: { token, name: 'Invitee', password: TEST_PASSWORD, locale: 'en' },
    });

    expect(res.status).toBe(204);
    expect(await userRow(row.id)).toMatchObject({ tenant_id: b.tenantId, status: 'active' });
    expect(await activeInA()).toBe(before);
  },

  async resendVerification() {
    const pending = await pendingUserOf(b);

    const res = await call('POST', '/auth/resend-verification', {
      cookie: await sessionOf(a.gc),
      json: { email: pending.email },
    });

    expect(res.status).toBe(202);
    const emails = await t.deps.db
      .selectFrom('outbox_emails')
      .select('tenant_id')
      .where('user_id', '=', pending.id)
      .execute();
    expect(emails).toEqual([{ tenant_id: b.tenantId }, { tenant_id: b.tenantId }]);
  },

  async requestPasswordReset() {
    const res = await call('POST', '/auth/password-reset/request', {
      cookie: await sessionOf(a.gc),
      json: { email: b.gc.email },
    });

    expect(res.status).toBe(202);
    const resets = await t.deps.db
      .selectFrom('password_resets')
      .select('tenant_id')
      .where('user_id', '=', b.gc.id)
      .execute();
    expect(resets).toEqual([{ tenant_id: b.tenantId }]);
    const emails = await t.deps.db
      .selectFrom('outbox_emails')
      .select('tenant_id')
      .where('user_id', '=', b.gc.id)
      .where('template', '=', 'reset_password')
      .execute();
    expect(emails).toEqual([{ tenant_id: b.tenantId }]);
  },

  async confirmPasswordReset() {
    const user = await addRequester(t.deps, b, `Reset${randomUUID().slice(0, 8)}`);
    const theirs = await sessionOf(user);
    const mine = await sessionOf(a.gc);
    await call('POST', '/auth/password-reset/request', { json: { email: user.email } });
    const { link_path } = await t.deps.db
      .selectFrom('outbox_emails')
      .select('link_path')
      .where('user_id', '=', user.id)
      .where('template', '=', 'reset_password')
      .executeTakeFirstOrThrow();
    const token = new URL(link_path ?? '', 'http://x').searchParams.get('token');

    const res = await call('POST', '/auth/password-reset/confirm', {
      cookie: mine,
      json: { token, password: 'another-long-passphrase' },
    });

    // The token decides the tenant, never the caller's session: B's user is reset and signed
    // out, and the caller from A keeps their own session.
    expect(res.status).toBe(204);
    expect((await call('GET', '/me', { cookie: theirs })).status).toBe(401);
    expect((await call('GET', '/me', { cookie: mine })).status).toBe(200);
  },

  async login() {
    const res = await call('POST', '/auth/login', {
      cookie: await sessionOf(a.gc),
      json: { email: b.gc.email, password: TEST_PASSWORD },
    });

    expect(res.status).toBe(200);
    expect(res.body.tenant.id).toBe(b.tenantId);
    expect(res.body.user.id).toBe(b.gc.id);
  },

  async logout() {
    const bSession = await sessionOf(b.gc);

    const res = await call('POST', '/auth/logout', { cookie: await sessionOf(a.gc) });

    expect(res.status).toBe(204);
    expect((await call('GET', '/me', { cookie: bSession })).status).toBe(200);
  },

  async getMe() {
    const res = await call('GET', '/me', { cookie: await sessionOf(a.gc) });

    expect(res.status).toBe(200);
    expect(res.body.tenant.id).toBe(a.tenantId);
    expect(res.body.user.id).toBe(a.gc.id);
  },

  async updateMe() {
    const before = await userRow(b.gc.id);

    const res = await call('PATCH', '/me', {
      cookie: await sessionOf(a.gc),
      json: { name: 'Renamed In A', locale: 'en' },
    });

    expect(res.status).toBe(200);
    expect((await userRow(a.gc.id)).name).toBe('Renamed In A');
    expect(await userRow(b.gc.id)).toEqual(before);
  },

  // Service types are definitions in code, the same for every tenant: there is no tenant data to
  // leak, so the case pins that down, and a per-tenant setting arriving later must replace it.
  async listServiceTypes() {
    const fromA = await call('GET', '/service-types', { cookie: await sessionOf(a.gc) });
    const fromB = await call('GET', '/service-types', { cookie: await sessionOf(b.gc) });

    expect(fromA.status).toBe(200);
    expect(fromA.body).toEqual(fromB.body);
  },

  async uploadAttachment() {
    const res = await call('POST', '/attachments', {
      cookie: await sessionOf(a.requester),
      form: pdf(),
    });

    expect(res.status).toBe(201);
    const row = await t.deps.db
      .selectFrom('attachments')
      .select(['tenant_id', 'uploaded_by'])
      .where('id', '=', res.body.id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ tenant_id: a.tenantId, uploaded_by: a.requester.id });
  },

  async downloadAttachment() {
    // A file that really is linked to B's request, so the 404 is about the tenant and not about an unlinked upload.
    const linked = await t.deps.db
      .insertInto('attachments')
      .values({
        tenant_id: b.tenantId,
        uploaded_by: b.requester.id,
        request_id: b.requestId,
        filename: 'b-file.pdf',
        content_type: 'application/pdf',
        size_bytes: 9,
        storage_key: `attachments/${b.tenantId}/${randomUUID()}`,
        uploaded_at: new Date(),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const own = await call('GET', `/attachments/${linked.id}/download-link`, {
      cookie: await sessionOf(b.requester),
    });
    expect(own.status).toBe(200);

    for (const person of [a.gc, a.requester, a.handlerOne]) {
      const res = await call('GET', `/attachments/${linked.id}/download-link`, {
        cookie: await sessionOf(person),
      });

      expect(res.status).toBe(404);
      expect(res.body.code).toBe('not_found');
    }
  },

  // B's requester, B's GC (who cannot be a requester of A either), and a new address on B's
  // domain all answer exactly like an address on a domain nobody registered: A learns nothing.
  async lookupRequester() {
    const cookie = await sessionOf(a.handlerOne);
    const lookup = (email: string) =>
      call('GET', `/requesters/lookup?email=${encodeURIComponent(email)}`, { cookie });
    const unknown = await lookup(`nobody@unregistered-${randomUUID()}.sa`);
    expect(unknown).toMatchObject({ status: 200, body: { account: null, canBeLogged: false } });

    for (const email of [b.requester.email, b.gc.email, `new-${randomUUID()}@${b.domain}`]) {
      const res = await lookup(email);

      expect(res.status).toBe(200);
      expect(res.body).toEqual(unknown.body);
    }
    const own = await lookup(a.requester.email);
    expect(own.body.account.person.id).toBe(a.requester.id);
  },

  async createRequest() {
    const res = await call('POST', '/requests', {
      cookie: await sessionOf(a.requester),
      json: {
        serviceType: 'contract_review',
        priority: 'normal',
        urgentReason: null,
        subject: 'Using a file from another tenant',
        description: 'This must be refused.',
        attachmentIds: [b.attachmentId],
        onBehalfOf: null,
        acceptNow: null,
      },
    });

    expect(res.status).toBe(422);
    expect(res.body.errors).toEqual([{ field: 'attachmentIds.0', code: 'attachment_not_usable' }]);
    const file = await t.deps.db
      .selectFrom('attachments')
      .select('request_id')
      .where('id', '=', b.attachmentId)
      .executeTakeFirstOrThrow();
    expect(file.request_id).toBeNull();

    // Logging for B's people is refused with the answer an unregistered domain gets, and leaves
    // no account, request, or email in either tenant (the create reveals no more than the lookup).
    const cookieOfA = await sessionOf(a.handlerOne);
    const countRows = async () => {
      const count = async (table: 'users' | 'requests' | 'outbox_emails' | 'invitations') =>
        Number(
          (
            await t.deps.db
              .selectFrom(table)
              .select((eb) => eb.fn.countAll<string>().as('n'))
              .executeTakeFirstOrThrow()
          ).n,
        );
      return [
        await count('users'),
        await count('requests'),
        await count('outbox_emails'),
        await count('invitations'),
      ];
    };
    const before = await countRows();
    const log = (email: string) =>
      call('POST', '/requests', {
        cookie: cookieOfA,
        json: {
          serviceType: 'legal_opinion',
          priority: 'normal',
          urgentReason: null,
          subject: 'Logging for another tenant',
          description: 'This must be refused.',
          attachmentIds: [],
          onBehalfOf: { email, name: 'Someone', channel: 'call' },
          acceptNow: null,
        },
      });
    const unknown = await log(`nobody@unregistered-${randomUUID()}.sa`);
    expect(unknown.status).toBe(422);
    expect(unknown.body.errors).toEqual([
      { field: 'onBehalfOf.email', code: 'domain_not_registered' },
    ]);
    for (const email of [b.requester.email, b.gc.email, `new-${randomUUID()}@${b.domain}`]) {
      const refused = await log(email);

      expect(refused.status).toBe(422);
      expect(refused.body).toEqual(unknown.body);
    }
    expect(await countRows()).toEqual(before);
  },

  async getRequest() {
    for (const person of [a.gc, a.requester, a.handlerOne]) {
      const res = await call('GET', `/requests/${b.requestId}`, {
        cookie: await sessionOf(person),
      });

      expect(res.status).toBe(404);
      expect(res.body.code).toBe('not_found');
    }
  },

  async editRequestInTriage() {
    const before = await t.deps.db
      .selectFrom('requests')
      .selectAll()
      .where('id', '=', b.requestId)
      .executeTakeFirstOrThrow();

    const res = await call('POST', `/requests/${b.requestId}/edit`, {
      cookie: await sessionOf(a.gc),
      json: {
        serviceType: 'legal_opinion',
        priority: 'normal',
        urgentReason: null,
        subject: 'Edited from tenant A',
        description: 'This must be refused.',
      },
    });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('not_found');
    const after = await t.deps.db
      .selectFrom('requests')
      .selectAll()
      .where('id', '=', b.requestId)
      .executeTakeFirstOrThrow();
    expect(after).toEqual(before);
  },

  async acceptRequest() {
    const requestOf = (id: string) =>
      t.deps.db.selectFrom('requests').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    const before = { a: await requestOf(a.requestId), b: await requestOf(b.requestId) };
    const cookie = await sessionOf(a.gc);

    // B's request in A's session: invisible, so 404.
    const theirs = await call('POST', `/requests/${b.requestId}/accept`, {
      cookie,
      json: { handlerId: a.handlerOne.id },
    });
    expect(theirs.status).toBe(404);
    expect(theirs.body.code).toBe('not_found');

    // A's own request handed to B's handler: not a user A may assign, so 422, never a 500
    // from the composite foreign key.
    const foreignHandler = await call('POST', `/requests/${a.requestId}/accept`, {
      cookie,
      json: { handlerId: b.handlerOne.id },
    });
    expect(foreignHandler.status).toBe(422);
    expect(foreignHandler.body.errors).toEqual([
      { field: 'handlerId', code: 'handler_not_eligible' },
    ]);

    expect({ a: await requestOf(a.requestId), b: await requestOf(b.requestId) }).toEqual(before);
  },

  async rejectRequest() {
    const before = await t.deps.db
      .selectFrom('requests')
      .selectAll()
      .where('id', '=', b.requestId)
      .executeTakeFirstOrThrow();

    const res = await call('POST', `/requests/${b.requestId}/reject`, {
      cookie: await sessionOf(a.gc),
      json: { reason: 'Rejected from tenant A.' },
    });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('not_found');
    const after = await t.deps.db
      .selectFrom('requests')
      .selectAll()
      .where('id', '=', b.requestId)
      .executeTakeFirstOrThrow();
    expect(after).toEqual(before);
  },

  async moveRequestStage() {
    const before = await t.deps.db
      .selectFrom('requests')
      .selectAll()
      .where('id', '=', b.requestId)
      .executeTakeFirstOrThrow();

    const res = await call('POST', `/requests/${b.requestId}/move`, {
      cookie: await sessionOf(a.gc),
      json: { toStageKey: 'research' },
    });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('not_found');
    const after = await t.deps.db
      .selectFrom('requests')
      .selectAll()
      .where('id', '=', b.requestId)
      .executeTakeFirstOrThrow();
    expect(after).toEqual(before);
  },

  async changeRequester() {
    const requestOf = (id: string) =>
      t.deps.db.selectFrom('requests').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    const before = { a: await requestOf(a.requestId), b: await requestOf(b.requestId) };
    const cookie = await sessionOf(a.gc);

    // B's request in A's session: invisible, so 404, and a B address changes nothing.
    const theirs = await call('POST', `/requests/${b.requestId}/change-requester`, {
      cookie,
      json: { email: a.requester.email, name: null },
    });
    expect(theirs.status).toBe(404);
    expect(theirs.body.code).toBe('not_found');

    // A's own request given to a user of B: the address answers as an unknown one on an
    // unregistered domain (NFR-3), never as "another tenant holds it".
    const foreign = await call('POST', `/requests/${a.requestId}/change-requester`, {
      cookie,
      json: { email: b.requester.email, name: 'Someone' },
    });
    expect(foreign.status).toBe(422);
    expect(foreign.body.errors).toEqual([{ field: 'email', code: 'domain_not_registered' }]);

    expect({ a: await requestOf(a.requestId), b: await requestOf(b.requestId) }).toEqual(before);
  },

  async deleteRequest() {
    const requestsOf = () =>
      t.deps.db
        .selectFrom('requests')
        .select('id')
        .where('id', 'in', [a.requestId, b.requestId])
        .execute();
    const auditOf = () =>
      t.deps.db
        .selectFrom('audit_events')
        .select('id')
        .where('action', '=', 'request.deleted')
        .execute();
    const before = { requests: await requestsOf(), audit: await auditOf() };

    // B's request in A's session: invisible, so 404, and it stays.
    const theirs = await call('DELETE', `/requests/${b.requestId}`, {
      cookie: await sessionOf(a.gc),
    });

    expect(theirs.status).toBe(404);
    expect(theirs.body.code).toBe('not_found');
    expect({ requests: await requestsOf(), audit: await auditOf() }).toEqual(before);
  },

  async reassignRequest() {
    const requestOf = (id: string) =>
      t.deps.db.selectFrom('requests').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    const before = { a: await requestOf(a.requestId), b: await requestOf(b.requestId) };
    const cookie = await sessionOf(a.gc);

    // B's request in A's session: invisible, so 404, whoever the handler is.
    const theirs = await call('POST', `/requests/${b.requestId}/reassign`, {
      cookie,
      json: { handlerId: a.handlerOne.id },
    });
    expect(theirs.status).toBe(404);
    expect(theirs.body.code).toBe('not_found');

    // A's own open request handed to B's handler: not a user A may assign, so 422, never a 500
    // from the composite foreign key. A fresh request, since A's shared one still waits for triage.
    const submit = await call('POST', '/requests', {
      cookie: await sessionOf(a.requester),
      json: {
        serviceType: 'legal_opinion',
        priority: 'normal',
        urgentReason: null,
        subject: 'Open request of tenant A',
        description: 'Does the overtime policy comply with the labour law?',
        attachmentIds: [],
        onBehalfOf: null,
        acceptNow: null,
      },
    });
    const accepted = await call('POST', `/requests/${submit.body.id}/accept`, {
      cookie,
      json: { handlerId: a.handlerOne.id },
    });
    expect(accepted.status).toBe(200);
    const foreignHandler = await call('POST', `/requests/${submit.body.id}/reassign`, {
      cookie,
      json: { handlerId: b.handlerOne.id },
    });
    expect(foreignHandler.status).toBe(422);
    expect(foreignHandler.body.errors).toEqual([
      { field: 'handlerId', code: 'handler_not_eligible' },
    ]);

    expect({ a: await requestOf(a.requestId), b: await requestOf(b.requestId) }).toEqual(before);
  },

  // A's Tenant-Admin lists, adds, and removes with B's data in reach: the list shows only A's
  // domains, a domain of B's is 409 like any taken one, and B's domain ID is 404 and stays.
  async listEmailDomains() {
    const res = await call('GET', '/email-domains', { cookie: await sessionOf(a.tenantAdmin) });

    expect(res.status).toBe(200);
    expect(res.body.items.map((item: { domain: string }) => item.domain)).toEqual([a.domain]);
  },

  async addEmailDomain() {
    const res = await call('POST', '/email-domains', {
      cookie: await sessionOf(a.tenantAdmin),
      json: { domain: b.domain },
    });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('domain_taken');
    const holders = await t.deps.db
      .selectFrom('email_domains')
      .select('tenant_id')
      .where('domain', '=', b.domain)
      .execute();
    expect(holders).toEqual([{ tenant_id: b.tenantId }]);
  },

  async removeEmailDomain() {
    const theirs = await t.deps.db
      .selectFrom('email_domains')
      .select('id')
      .where('tenant_id', '=', b.tenantId)
      .executeTakeFirstOrThrow();

    const res = await call('DELETE', `/email-domains/${theirs.id}`, {
      cookie: await sessionOf(a.tenantAdmin),
    });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('not_found');
    const still = await t.deps.db
      .selectFrom('email_domains')
      .select('id')
      .where('id', '=', theirs.id)
      .execute();
    expect(still).toHaveLength(1);
  },

  // A's Tenant-Admin reads and changes the calendar with B's calendar in reach: the read is A's
  // own, the write touches A's row only, and B's calendar and record of changes stay as they were.
  async getCalendar() {
    await t.deps.db
      .updateTable('working_calendars')
      .set({ time_zone: 'Europe/London' })
      .where('tenant_id', '=', b.tenantId)
      .execute();

    const res = await call('GET', '/calendar', { cookie: await sessionOf(a.tenantAdmin) });

    expect(res.status).toBe(200);
    expect(res.body.timezone).toBe('Asia/Riyadh');
    await t.deps.db
      .updateTable('working_calendars')
      .set({ time_zone: 'Asia/Riyadh' })
      .where('tenant_id', '=', b.tenantId)
      .execute();
  },

  async updateCalendar() {
    const read = (tenantId: string) =>
      t.deps.db
        .selectFrom('working_calendars')
        .select(['time_zone', 'work_days', 'working_start', 'working_end'])
        .where('tenant_id', '=', tenantId)
        .executeTakeFirstOrThrow();
    const theirs = await read(b.tenantId);
    const events = () =>
      t.deps.db
        .selectFrom('audit_events')
        .select('id')
        .where('tenant_id', '=', b.tenantId)
        .where('action', '=', 'calendar.updated')
        .execute();
    const theirEvents = await events();
    const mine = await read(a.tenantId);

    const res = await call('PUT', '/calendar', {
      cookie: await sessionOf(a.tenantAdmin),
      json: {
        timezone: 'Asia/Riyadh',
        workDays: ['sunday'],
        workingHours: { start: '08:00', end: '17:00' },
      },
    });

    expect(res.status).toBe(200);
    expect(await read(b.tenantId)).toEqual(theirs);
    expect(await events()).toEqual(theirEvents);
    expect((await read(a.tenantId)).work_days).toEqual(['sunday']);
    // Put A's week back: the other cases of this file read A's deadlines.
    await t.deps.db
      .updateTable('working_calendars')
      .set({ work_days: mine.work_days })
      .where('tenant_id', '=', a.tenantId)
      .execute();
  },

  // A's GC lists and changes a policy with B's table in reach: the list is A's own ten rows, the
  // write touches A's row only, and B's table and record of changes stay as they were.
  async listSlaPolicies() {
    const theirRows = () =>
      t.deps.db
        .selectFrom('sla_policies')
        .select(['sla_working_days', 'notice_working_hours'])
        .where('tenant_id', '=', b.tenantId)
        .where('service_type', '=', 'investigation')
        .where('priority', '=', 'normal')
        .executeTakeFirstOrThrow();
    const original = await theirRows();
    await t.deps.db
      .updateTable('sla_policies')
      .set({ sla_working_days: 99 })
      .where('tenant_id', '=', b.tenantId)
      .where('service_type', '=', 'investigation')
      .where('priority', '=', 'normal')
      .execute();

    const res = await call('GET', '/sla-policies', { cookie: await sessionOf(a.gc) });

    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(10);
    expect(
      res.body.items.map((item: { slaWorkingDays: number }) => item.slaWorkingDays),
    ).not.toContain(99);
    // Put B's row back to what it was before this case changed it.
    await t.deps.db
      .updateTable('sla_policies')
      .set(original)
      .where('tenant_id', '=', b.tenantId)
      .where('service_type', '=', 'investigation')
      .where('priority', '=', 'normal')
      .execute();
  },

  async updateSlaPolicy() {
    const read = (tenantId: string) =>
      t.deps.db
        .selectFrom('sla_policies')
        .select(['service_type', 'priority', 'sla_working_days', 'notice_working_hours'])
        .where('tenant_id', '=', tenantId)
        .orderBy('service_type')
        .orderBy('priority')
        .execute();
    const events = () =>
      t.deps.db
        .selectFrom('audit_events')
        .select('id')
        .where('tenant_id', '=', b.tenantId)
        .where('action', '=', 'sla_policy.updated')
        .execute();
    const theirs = await read(b.tenantId);
    const theirEvents = await events();
    const mine = await read(a.tenantId);

    const res = await call('PUT', '/sla-policies/litigation_case/normal', {
      cookie: await sessionOf(a.gc),
      json: { slaWorkingDays: 4, noticeWorkingHours: 4 },
    });

    expect(res.status).toBe(200);
    expect(await read(b.tenantId)).toEqual(theirs);
    expect(await events()).toEqual(theirEvents);
    expect(
      (await read(a.tenantId)).find(
        (r) => r.service_type === 'litigation_case' && r.priority === 'normal',
      )?.sla_working_days,
    ).toBe(4);
    // Put A's table back: the other cases of this file read A's deadlines.
    const original = mine.find(
      (r) => r.service_type === 'litigation_case' && r.priority === 'normal',
    );
    await t.deps.db
      .updateTable('sla_policies')
      .set({
        sla_working_days: original?.sla_working_days,
        notice_working_hours: original?.notice_working_hours,
      })
      .where('tenant_id', '=', a.tenantId)
      .where('service_type', '=', 'litigation_case')
      .where('priority', '=', 'normal')
      .execute();
  },

  // A's Tenant-Admin lists, changes, and removes days with B's day in reach: the list shows only
  // A's days, and B's day ID is 404 on update and remove and stays exactly as it was.
  async listCalendarDays() {
    const theirs = await addDayOf(b);
    const own = await addDayOf(a);

    const res = await call('GET', '/calendar/days?year=2031', {
      cookie: await sessionOf(a.tenantAdmin),
    });

    expect(res.status).toBe(200);
    const ids = res.body.items.map((item: { id: string }) => item.id);
    // A's own day is there, so an empty list cannot pass; B's is not.
    expect(ids).toContain(own);
    expect(ids).not.toContain(theirs);
  },

  async addCalendarDay() {
    const events = () =>
      t.deps.db
        .selectFrom('audit_events')
        .select('id')
        .where('tenant_id', '=', b.tenantId)
        .where('action', '=', 'calendar_day.added')
        .execute();
    const theirEvents = await events();

    const res = await call('POST', '/calendar/days', {
      cookie: await sessionOf(a.tenantAdmin),
      json: DAY,
    });

    expect(res.status).toBe(201);
    const rows = await t.deps.db
      .selectFrom('calendar_days')
      .select('tenant_id')
      .where('id', '=', res.body.id)
      .execute();
    expect(rows).toEqual([{ tenant_id: a.tenantId }]);
    expect(await events()).toEqual(theirEvents);
  },

  async updateCalendarDay() {
    const theirs = await addDayOf(b);
    const before = await dayRow(theirs);

    const res = await call('PUT', `/calendar/days/${theirs}`, {
      cookie: await sessionOf(a.tenantAdmin),
      json: companyHoliday('2031-05-05'),
    });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('not_found');
    expect(await dayRow(theirs)).toEqual(before);
  },

  async removeCalendarDay() {
    const theirs = await addDayOf(b);
    const before = await dayRow(theirs);

    const res = await call('DELETE', `/calendar/days/${theirs}`, {
      cookie: await sessionOf(a.tenantAdmin),
    });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('not_found');
    expect(await dayRow(theirs)).toEqual(before);
  },

  async changeCalendarDayYear() {
    await refusedOnTheirYear('PUT', { startDate: '2032-05-06', lengthDays: 1 });
  },

  async resetCalendarDayYear() {
    await refusedOnTheirYear('DELETE');
  },

  // A has every built-in entry but Founding Day, which B holds: A is still offered it. Once A
  // holds it and B does not, A is offered nothing of it.
  async listCalendarSuggestions() {
    const offered = async () => {
      const res = await call('GET', '/calendar/suggestions', {
        cookie: await sessionOf(a.tenantAdmin),
      });
      expect(res.status).toBe(200);
      return res.body.items.map((item: { builtIn: string }) => item.builtIn);
    };
    const drop = async (of: Side, dayId: string) => {
      const actor = testActor(of.tenantId, of.tenantAdmin.id, ['tenant_admin']);
      await removeCalendarDay(t.deps, actor, { dayId });
    };
    const mine: string[] = [];
    for (const builtIn of ['ramadan', 'eid_al_fitr', 'eid_al_adha', 'national_day'] as const) {
      mine.push(await builtInDay(t.deps, a, builtIn));
    }
    const theirs = await builtInDay(t.deps, b, 'founding_day');
    expect(await offered()).toEqual(['founding_day']);

    mine.push(await builtInDay(t.deps, a, 'founding_day'));
    await drop(b, theirs);
    expect(await offered()).toEqual([]);
    // Leave A with no built-in entry, as the next case needs.
    for (const dayId of mine) await drop(a, dayId);
  },

  // B holds National Day and A does not: A's pick makes A's row and leaves B's rows and events.
  async acceptCalendarSuggestion() {
    await builtInDay(t.deps, b, 'national_day');
    const theirs = async () => ({
      days: await t.deps.db
        .selectFrom('calendar_days')
        .selectAll()
        .where('tenant_id', '=', b.tenantId)
        .orderBy('id')
        .execute(),
      events: await t.deps.db
        .selectFrom('audit_events')
        .select('id')
        .where('tenant_id', '=', b.tenantId)
        .orderBy('id')
        .execute(),
    });
    const before = await theirs();

    const res = await call('POST', '/calendar/suggestions/national_day/accept', {
      cookie: await sessionOf(a.tenantAdmin),
    });

    expect(res.status).toBe(201);
    const rows = await t.deps.db
      .selectFrom('calendar_days')
      .select('tenant_id')
      .where('id', '=', res.body.id)
      .execute();
    expect(rows).toEqual([{ tenant_id: a.tenantId }]);
    expect(await theirs()).toEqual(before);
  },

  async withdrawRequest() {
    const before = await t.deps.db
      .selectFrom('requests')
      .selectAll()
      .where('id', '=', b.requestId)
      .executeTakeFirstOrThrow();

    const res = await call('POST', `/requests/${b.requestId}/withdraw`, {
      cookie: await sessionOf(a.gc),
    });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('not_found');
    const after = await t.deps.db
      .selectFrom('requests')
      .selectAll()
      .where('id', '=', b.requestId)
      .executeTakeFirstOrThrow();
    expect(after).toEqual(before);
  },

  async closeRequest() {
    const before = await t.deps.db
      .selectFrom('requests')
      .selectAll()
      .where('id', '=', b.requestId)
      .executeTakeFirstOrThrow();

    const res = await call('POST', `/requests/${b.requestId}/close`, {
      cookie: await sessionOf(a.gc),
      json: { outcome: 'withdrawn' },
    });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('not_found');
    const after = await t.deps.db
      .selectFrom('requests')
      .selectAll()
      .where('id', '=', b.requestId)
      .executeTakeFirstOrThrow();
    expect(after).toEqual(before);
  },

  async startCourtWait() {
    const before = await t.deps.db
      .selectFrom('clock_pauses')
      .select('id')
      .where('request_id', '=', b.requestId)
      .execute();

    const res = await call('POST', `/requests/${b.requestId}/court-wait`, {
      cookie: await sessionOf(a.handlerOne),
      json: { nextHearingDate: '2099-01-01' },
    });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('not_found');
    const after = await t.deps.db
      .selectFrom('clock_pauses')
      .select('id')
      .where('request_id', '=', b.requestId)
      .execute();
    expect(after).toEqual(before);
  },

  async endCourtWait() {
    const before = await t.deps.db
      .selectFrom('clock_pauses')
      .select('id')
      .where('request_id', '=', b.requestId)
      .execute();

    const res = await call('POST', `/requests/${b.requestId}/court-resume`, {
      cookie: await sessionOf(a.handlerOne),
    });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('not_found');
    const after = await t.deps.db
      .selectFrom('clock_pauses')
      .select('id')
      .where('request_id', '=', b.requestId)
      .execute();
    expect(after).toEqual(before);
  },

  async approveRequest() {
    const before = await t.deps.db
      .selectFrom('requests')
      .selectAll()
      .where('id', '=', b.requestId)
      .executeTakeFirstOrThrow();

    const res = await call('POST', `/requests/${b.requestId}/approve`, {
      cookie: await sessionOf(a.gc),
    });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('not_found');
    const after = await t.deps.db
      .selectFrom('requests')
      .selectAll()
      .where('id', '=', b.requestId)
      .executeTakeFirstOrThrow();
    expect(after).toEqual(before);
  },

  async sendBackRequest() {
    const before = await t.deps.db
      .selectFrom('requests')
      .selectAll()
      .where('id', '=', b.requestId)
      .executeTakeFirstOrThrow();
    const messagesBefore = await t.deps.db
      .selectFrom('messages')
      .select('id')
      .where('request_id', '=', b.requestId)
      .execute();

    const res = await call('POST', `/requests/${b.requestId}/send-back`, {
      cookie: await sessionOf(a.gc),
      json: { reason: 'The liability clause still needs a cap.' },
    });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('not_found');
    const after = await t.deps.db
      .selectFrom('requests')
      .selectAll()
      .where('id', '=', b.requestId)
      .executeTakeFirstOrThrow();
    expect(after).toEqual(before);
    const messagesAfter = await t.deps.db
      .selectFrom('messages')
      .select('id')
      .where('request_id', '=', b.requestId)
      .execute();
    expect(messagesAfter).toEqual(messagesBefore);
  },

  async listMessages() {
    const res = await call('GET', `/requests/${b.requestId}/messages`, {
      cookie: await sessionOf(a.gc),
    });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('not_found');
  },

  // Two tenants of their own (an end date is a read-only tenant, which would stop the other cases)
  // end on the same day; only B has a ready export. A's GC is told "not ready", never given B's
  // file, and once A's own export exists the link is A's.
  async getTenantExport() {
    const own = async (label: string) =>
      makeTenant(t.deps, { domain: `iso-export-${label}-${randomUUID()}.sa` });
    const [one, two] = [await own('a'), await own('b')];
    const endsOn = riyadhDate(t.deps.now());
    for (const tenant of [one, two]) {
      await t.ownerDb
        .updateTable('tenants')
        .set({ ends_on: endsOn })
        .where('id', '=', tenant.tenantId)
        .execute();
    }
    await buildTenantExport(t.deps, { tenantId: two.tenantId, endsOn });

    const early = await call('GET', '/tenant-export', { cookie: await sessionOf(one.gc) });

    expect(early.status).toBe(409);
    expect(early.body.code).toBe('export_not_ready');

    await buildTenantExport(t.deps, { tenantId: one.tenantId, endsOn });
    const mine = await call('GET', '/tenant-export', { cookie: await sessionOf(one.gc) });

    expect(mine.status).toBe(200);
    expect(new URL(mine.body.url).pathname).toContain(`/exports/${one.tenantId}/`);
    expect(mine.body.url).not.toContain(two.tenantId);
  },

  // A's Tenant-Admin lists the record while B holds an event of its own, and a request event
  // of B's: only A's tenant-level events come back.
  async listAuditEvents() {
    const mine = await call('POST', '/email-domains', {
      cookie: await sessionOf(a.tenantAdmin),
      json: { domain: `audit-a-${randomUUID()}.sa` },
    });
    expect(mine.status).toBe(201);
    // B's event is a system one (no actor, no person in its data), so a leak shows as B's row in a
    // 200 and not as a failed person lookup (an event of B's with an actor would answer 500
    // without the filter, which also fails the test, but for the wrong reason).
    await t.deps.db.transaction().execute((trx) =>
      recordAuditEvent(
        { db: trx, now: t.deps.now },
        {
          tenantId: b.tenantId,
          actorId: null,
          action: 'calendar.updated',
          targetType: 'calendar',
          targetId: b.tenantId,
          data: {},
        },
      ),
    );

    const res = await call('GET', '/audit-events?limit=100', {
      cookie: await sessionOf(a.tenantAdmin),
    });

    expect(res.status).toBe(200);
    const stored = await t.deps.db
      .selectFrom('audit_events')
      .select('id')
      .where('tenant_id', '=', a.tenantId)
      .where('target_type', '<>', 'request')
      .execute();
    expect(stored.length).toBeGreaterThan(0);
    expect(res.body.items.map((item: { id: string }) => item.id).sort()).toEqual(
      stored.map((row) => row.id).sort(),
    );
    const theirs = await t.deps.db
      .selectFrom('audit_events')
      .select('id')
      .where('tenant_id', '=', b.tenantId)
      .execute();
    const shown = new Set(res.body.items.map((item: { id: string }) => item.id));
    expect(theirs.length).toBeGreaterThan(0);
    expect(theirs.some((row) => shown.has(row.id))).toBe(false);
  },

  async getRequestHistory() {
    const res = await call('GET', `/requests/${b.requestId}/history`, {
      cookie: await sessionOf(a.gc),
    });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('not_found');
  },

  async postMessage() {
    const res = await call('POST', `/requests/${b.requestId}/messages`, {
      cookie: await sessionOf(a.gc),
      json: { kind: 'thread', body: 'Hello', attachmentIds: [], answersMessageId: null },
    });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('not_found');
    const rows = await t.deps.db
      .selectFrom('messages')
      .select('id')
      .where('request_id', '=', b.requestId)
      .execute();
    expect(rows).toEqual([]);
  },

  async listRequests() {
    const cookie = await sessionOf(a.gc);
    const ids = async (query: string) => {
      const res = await call('GET', `/requests?${query}`, { cookie });
      expect(res.status).toBe(200);
      return res.body.items.map((item: { id: string }) => item.id);
    };

    expect(await ids('queue=triage')).toEqual([a.requestId]);
    expect(await ids(`queue=triage&handlerId=${b.handlerOne.id}`)).toEqual([]);
  },

  async getOversight() {
    const res = await call('GET', '/oversight', { cookie: await sessionOf(a.gc) });
    const stored = async (tenantId: string, state: 'waiting_triage' | 'open') =>
      Number(
        (
          await t.deps.db
            .selectFrom('requests')
            .select((eb) => eb.fn.countAll().as('n'))
            .where('tenant_id', '=', tenantId)
            .where('state', '=', state)
            .executeTakeFirstOrThrow()
        ).n,
      );

    // The figures equal what A's own tenant holds, and B holds requests of its own that none of
    // them add up, so the counts would differ if B's rows were read.
    expect(res.status).toBe(200);
    expect(await stored(b.tenantId, 'waiting_triage')).toBeGreaterThan(0);
    expect(res.body.counts.waitingTriage).toBe(await stored(a.tenantId, 'waiting_triage'));
    expect(res.body.counts.open).toBe(await stored(a.tenantId, 'open'));
    const handlers = res.body.workload.map((row: { handler: { id: string } }) => row.handler.id);
    expect(handlers).not.toContain(b.handlerOne.id);
    expect(handlers).not.toContain(b.handlerTwo.id);
    await expectPeriodFiguresIsolated();
  },

  async listUsers() {
    const cookie = await sessionOf(a.gc);
    const ids = async (query: string) => {
      const res = await call('GET', `/users?${query}`, { cookie });
      expect(res.status).toBe(200);
      return res.body.items.map((item: { id: string }) => item.id);
    };

    // Only tenant A's five people who can work; the order is not what this test is about.
    expect((await ids('assignable=true')).toSorted()).toEqual(
      [
        a.commercialHandler.id,
        a.gc.id,
        a.handlerOne.id,
        a.handlerTwo.id,
        a.sectionManager.id,
      ].toSorted(),
    );
    expect(await ids(`q=${encodeURIComponent(b.domain)}`)).toEqual([]);
  },

  async getUser() {
    const cookie = await sessionOf(a.gc);

    const theirs = await call('GET', `/users/${b.handlerOne.id}`, { cookie });
    const mine = await call('GET', `/users/${a.handlerOne.id}`, { cookie });

    expect(theirs.status).toBe(404);
    expect(theirs.body.code).toBe('not_found');
    expect(mine.status).toBe(200);
    expect(mine.body.id).toBe(a.handlerOne.id);
  },

  async inviteUser() {
    const cookie = await sessionOf(a.tenantAdmin);

    const theirDomain = await call('POST', '/users/invitations', {
      cookie,
      json: { email: `new-${randomUUID()}@${b.domain}`, name: 'Omar', roles: [] },
    });
    const theirUser = await call('POST', '/users/invitations', {
      cookie,
      json: { email: b.handlerOne.email, name: 'Omar', roles: [] },
    });

    // Tenant B's domain is refused, and the same address is no less refused when it is B's user.
    expect(theirDomain.status).toBe(422);
    expect(theirDomain.body.errors).toEqual([{ field: 'email', code: 'domain_not_registered' }]);
    expect(theirUser.status).toBe(422);
    expect(theirUser.body.errors).toEqual([{ field: 'email', code: 'domain_not_registered' }]);
  },

  async grantRole() {
    const cookie = await sessionOf(a.gc);

    const theirs = await call('POST', `/users/${b.handlerOne.id}/roles`, {
      cookie,
      json: { role: 'requester' },
    });
    const mine = await call('POST', `/users/${a.handlerOne.id}/roles`, {
      cookie,
      json: { role: 'section_manager' },
    });

    // Another tenant's user is 404, and nothing was written for them.
    expect(theirs.status).toBe(404);
    expect(theirs.body.code).toBe('not_found');
    const events = await t.deps.db
      .selectFrom('audit_events')
      .select('id')
      .where('target_id', '=', b.handlerOne.id)
      .where('action', '=', 'role.granted')
      .execute();
    expect(events).toEqual([]);
    expect(mine.status).toBe(200);
  },

  // A's GC names B's people as manager and handler: unknown to A, so refused as ineligible, and
  // nothing is written in either tenant. The list holds only A's sections.
  async createSection() {
    const cookie = await sessionOf(a.gc);
    const rowsOf = (tenantId: string) =>
      t.deps.db.selectFrom('sections').select('id').where('tenant_id', '=', tenantId).execute();
    const bBefore = await rowsOf(b.tenantId);
    const aBefore = await rowsOf(a.tenantId);

    const theirs = await call('POST', '/sections', {
      cookie,
      json: {
        name: 'Crossing',
        managerId: b.handlerOne.id,
        handlerIds: [b.handlerTwo.id],
      },
    });

    expect(theirs.status).toBe(422);
    expect(theirs.body.errors).toEqual([
      { field: 'managerId', code: 'handler_not_eligible' },
      { field: 'handlerIds.0', code: 'handler_not_eligible' },
    ]);
    expect(await rowsOf(a.tenantId)).toEqual(aBefore);
    expect(await rowsOf(b.tenantId)).toEqual(bBefore);
    const members = await t.deps.db
      .selectFrom('section_members')
      .select('user_id')
      .where('user_id', 'in', [b.handlerOne.id, b.handlerTwo.id])
      .execute();
    expect(members).toEqual([]);
  },

  async listSections() {
    const theirs = await t.deps.db
      .insertInto('sections')
      .values({ tenant_id: b.tenantId, name: 'Only in B', created_at: t.deps.now() })
      .returning('id')
      .executeTakeFirstOrThrow();

    const res = await call('GET', '/sections', { cookie: await sessionOf(a.gc) });

    expect(res.status).toBe(200);
    expect(res.body.items.map((s: { id: string }) => s.id)).not.toContain(theirs.id);
    expect(res.body.items.map((s: { name: string }) => s.name)).not.toContain('Only in B');
  },

  // A's GC updates and deletes B's section by ID: 404, B's section, members, and record unchanged.
  async updateSection() {
    const theirs = await seedSection(t.deps, b.tenantId, 'B update target', {
      managerId: b.handlerOne.id,
    });
    const stateOfB = () =>
      Promise.all([
        t.deps.db.selectFrom('sections').select(['id', 'name']).where('id', '=', theirs).execute(),
        t.deps.db
          .selectFrom('section_members')
          .select(['user_id', 'is_manager'])
          .where('section_id', '=', theirs)
          .execute(),
        t.deps.db.selectFrom('audit_events').select('id').where('target_id', '=', theirs).execute(),
      ]);
    const before = await stateOfB();

    const res = await call('PUT', `/sections/${theirs}`, {
      cookie: await sessionOf(a.gc),
      json: { name: 'Hijacked', managerId: a.handlerOne.id, handlerIds: [] },
    });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('not_found');
    expect(await stateOfB()).toEqual(before);
    const mine = await t.deps.db
      .selectFrom('section_members')
      .select('user_id')
      .where('user_id', '=', a.handlerOne.id)
      .execute();
    expect(mine).toEqual([]);
  },

  async deleteSection() {
    const theirs = await seedSection(t.deps, b.tenantId, 'B delete target', {
      managerId: b.handlerTwo.id,
    });

    const res = await call('DELETE', `/sections/${theirs}`, { cookie: await sessionOf(a.gc) });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('not_found');
    const left = await t.deps.db
      .selectFrom('sections')
      .select('name')
      .where('id', '=', theirs)
      .execute();
    expect(left).toEqual([{ name: 'B delete target' }]);
    const members = await t.deps.db
      .selectFrom('section_members')
      .select('user_id')
      .where('section_id', '=', theirs)
      .execute();
    expect(members).toEqual([{ user_id: b.handlerTwo.id }]);
    const events = await t.deps.db
      .selectFrom('audit_events')
      .select('id')
      .where('target_id', '=', theirs)
      .execute();
    expect(events).toEqual([]);
  },

  async removeRole() {
    const cookie = await sessionOf(a.gc);

    const theirs = await call('DELETE', `/users/${b.handlerOne.id}/roles/handler`, { cookie });
    const mine = await call('DELETE', `/users/${a.handlerOne.id}/roles/requester`, { cookie });

    // Another tenant's user is 404, and their role and record are untouched.
    expect(theirs.status).toBe(404);
    expect(theirs.body.code).toBe('not_found');
    const grants = await t.deps.db
      .selectFrom('role_grants')
      .select('role')
      .where('user_id', '=', b.handlerOne.id)
      .execute();
    expect(grants.map((g) => g.role)).toEqual(['handler']);
    const events = await t.deps.db
      .selectFrom('audit_events')
      .select('id')
      .where('target_id', '=', b.handlerOne.id)
      .where('action', '=', 'role.removed')
      .execute();
    expect(events).toEqual([]);
    expect(mine.status).toBe(200);
  },

  async deactivateUser() {
    const cookie = await sessionOf(a.tenantAdmin);

    const theirs = await call('POST', `/users/${b.handlerOne.id}/deactivate`, { cookie });

    // Another tenant's user is 404, and nothing of theirs changes.
    expect(theirs.status).toBe(404);
    expect(theirs.body.code).toBe('not_found');
    const row = await userRow(b.handlerOne.id);
    expect(row).toMatchObject({ tenant_id: b.tenantId, status: 'active' });
    const events = await t.deps.db
      .selectFrom('audit_events')
      .select('id')
      .where('target_id', '=', b.handlerOne.id)
      .where('action', '=', 'user.deactivated')
      .execute();
    expect(events).toEqual([]);
  },

  async reactivateUser() {
    const cookie = await sessionOf(a.tenantAdmin);

    const theirs = await call('POST', `/users/${b.handlerOne.id}/reactivate`, { cookie });

    // Another tenant's user is 404, and nothing is written for them.
    expect(theirs.status).toBe(404);
    expect(theirs.body.code).toBe('not_found');
    const events = await t.deps.db
      .selectFrom('audit_events')
      .select('id')
      .where('target_id', '=', b.handlerOne.id)
      .where('action', '=', 'user.reactivated')
      .execute();
    expect(events).toEqual([]);
  },

  async resendInvitation() {
    const invited = await call('POST', '/users/invitations', {
      cookie: await sessionOf(b.tenantAdmin),
      json: { email: `invited-${randomUUID()}@${b.domain}`, name: 'Omar', roles: [] },
    });
    expect(invited.status).toBe(201);
    const written = async () => ({
      invitations: await t.deps.db
        .selectFrom('invitations')
        .select('token_hash')
        .where('user_id', '=', invited.body.id)
        .execute(),
      events: await t.deps.db
        .selectFrom('audit_events')
        .select('id')
        .where('target_id', '=', invited.body.id)
        .orderBy('id')
        .execute(),
      emails: await t.deps.db
        .selectFrom('outbox_emails')
        .select('id')
        .where('user_id', '=', invited.body.id)
        .orderBy('id')
        .execute(),
    });
    const before = await written();
    expect([before.invitations.length, before.events.length, before.emails.length]).toEqual([
      1, 1, 1,
    ]);
    const cookie = await sessionOf(a.tenantAdmin);

    const theirs = await call('POST', `/users/${invited.body.id}/invitation/resend`, { cookie });

    // Another tenant's user is 404, and their link, record, and emails are untouched.
    expect(theirs.status).toBe(404);
    expect(theirs.body.code).toBe('not_found');
    expect(await written()).toEqual(before);
  },

  async appointGc() {
    const cookie = await sessionOf(a.tenantAdmin);

    const theirs = await call('POST', '/gc-appointment', {
      cookie,
      json: { userId: b.handlerOne.id },
    });

    // Another tenant's user is 404 (not 409, though A has a GC), and nothing was written for them.
    expect(theirs.status).toBe(404);
    expect(theirs.body.code).toBe('not_found');
    const grants = await t.deps.db
      .selectFrom('role_grants')
      .select('role')
      .where('user_id', '=', b.handlerOne.id)
      .execute();
    expect(grants.map((g) => g.role)).toEqual(['handler']);
    const events = await t.deps.db
      .selectFrom('audit_events')
      .select('id')
      .where('target_id', '=', b.handlerOne.id)
      .where('action', '=', 'gc.appointed')
      .execute();
    expect(events).toEqual([]);
  },

  async listErasureRequests() {
    // B's GC refuses someone; A's GC lists and sees none of it, and the reason never reaches A.
    await decideErasureRequest(t.deps, testActor(b.tenantId, b.gc.id, ['gc']), {
      userId: b.handlerOne.id,
      decision: 'refuse',
      reason: 'iso-secret-reason',
    });

    const res = await call('GET', '/erasure-requests', { cookie: await sessionOf(a.gc) });

    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain('iso-secret-reason');
    expect(JSON.stringify(res.body)).not.toContain(b.handlerOne.id);
  },

  async decideErasureRequest() {
    const res = await call('POST', '/erasure-requests', {
      cookie: await sessionOf(a.gc),
      json: { userId: b.handlerTwo.id, decision: 'refuse', reason: 'Not yours.' },
    });

    // Another tenant's user is 404, and nothing is written for them.
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('not_found');
    const rows = await t.deps.db
      .selectFrom('erasure_decisions')
      .select('id')
      .where('user_id', '=', b.handlerTwo.id)
      .execute();
    expect(rows).toEqual([]);
    const events = await t.deps.db
      .selectFrom('audit_events')
      .select('id')
      .where('action', '=', 'privacy.erasure_refused')
      .where('tenant_id', '=', a.tenantId)
      .execute();
    expect(events).toEqual([]);
  },

  async endOutgoingGc() {
    // Another tenant has an outgoing GC (its own, so no other case sees the handover); A has
    // none. A's Tenant-Admin ends nothing of theirs: 409, and their grant and record stay.
    const theirs = await makeTenant(t.deps, { domain: `iso-outgoing-${randomUUID()}.sa` });
    const khalid = await addRequester(t.deps, theirs, 'Khalid');
    await appointGc(
      t.deps,
      testActor(theirs.tenantId, theirs.tenantAdmin.id, ['tenant_admin']),
      khalid.id,
    );

    const res = await call('POST', '/outgoing-gc/end', {
      cookie: await sessionOf(a.tenantAdmin),
    });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('invalid_transition');
    const grants = await t.deps.db
      .selectFrom('role_grants')
      .select('user_id')
      .where('tenant_id', '=', theirs.tenantId)
      .where('role', '=', 'outgoing_gc')
      .execute();
    expect(grants.map((g) => g.user_id)).toEqual([theirs.gc.id]);
    const events = await t.deps.db
      .selectFrom('audit_events')
      .select('id')
      .where('tenant_id', '=', theirs.tenantId)
      .where('action', '=', 'gc.outgoing_ended')
      .execute();
    expect(events).toEqual([]);
  },

  async listNotifications() {
    const theirs = await notificationOf(b, b.handlerOne.id);
    const mine = await notificationOf(a, a.handlerOne.id);

    const res = await call('GET', '/notifications', { cookie: await sessionOf(a.handlerOne) });

    expect(res.status).toBe(200);
    const ids = res.body.items.map((item: { id: string }) => item.id);
    expect(ids).toContain(mine);
    expect(ids).not.toContain(theirs);
  },

  async markNotificationRead() {
    const theirs = await notificationOf(b, b.handlerOne.id);

    const res = await call('POST', `/notifications/${theirs}/read`, {
      cookie: await sessionOf(a.handlerOne),
    });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('not_found');
    const row = await t.deps.db
      .selectFrom('notifications')
      .select('read_at')
      .where('id', '=', theirs)
      .executeTakeFirstOrThrow();
    expect(row.read_at).toBeNull();
  },
};

// The four period figures too. `theirs` holds an acceptance, a completed and a withdrawn
// closing, and a request logged on behalf, all inside the default period; `mine` holds nothing,
// so every figure of `mine` must be empty, and the control reads `theirs` to prove they exist.
async function expectPeriodFiguresIsolated() {
  const mine = await makeTenant(t.deps, { domain: `iso-mine-${randomUUID()}.sa` });
  const theirs = await makeTenant(t.deps, { domain: `iso-theirs-${randomUUID()}.sa` });
  const now = t.deps.now();
  const earlier = { ...t.deps, now: () => new Date(now.getTime() - 5 * 60_000) };
  const gcOf = (tenant: Tenant) => ({
    tenantId: tenant.tenantId,
    userId: tenant.gc.id,
    roles: ['gc' as const],
    permissions: permissionsOf(['gc']),
  });

  const accepted = await submitRequest(earlier, theirs, 'Accepted');
  await acceptRequest(t.deps, gcOf(theirs), accepted.id, { handlerId: theirs.handlerOne.id });
  const closed = await submitRequest(earlier, theirs, 'Closed');
  await acceptRequest(t.deps, gcOf(theirs), closed.id, { handlerId: theirs.handlerOne.id });
  await t.deps.db
    .updateTable('requests')
    .set({ state: 'closed', stage_key: 'closed', outcome: 'completed', closed_at: now })
    .where('id', '=', closed.id)
    .execute();
  const withdrawn = await submitRequest(earlier, theirs, 'Withdrawn');
  await withdrawRequest(
    t.deps,
    {
      tenantId: theirs.tenantId,
      userId: withdrawn.requester.id,
      roles: ['requester'],
      permissions: permissionsOf(['requester']),
    },
    withdrawn.id,
  );
  await createRequest(t.deps, gcOf(theirs), {
    serviceType: 'legal_opinion',
    priority: 'normal',
    urgentReason: null,
    subject: 'Lease renewal',
    description: 'Logged on a call.',
    attachmentIds: [],
    onBehalfOf: { email: `new-${randomUUID()}@${theirs.domain}`, name: 'Khalid', channel: 'call' },
    acceptNow: null,
  });

  const theirFigures = await call('GET', '/oversight', { cookie: await sessionOf(theirs.gc) });
  expect(theirFigures.status).toBe(200);
  expect(theirFigures.body.counts).toMatchObject({ closedCompleted: 1, closedWithdrawn: 1 });
  expect(theirFigures.body.loggedOnBehalf.total).toBe(1);
  expect(
    theirFigures.body.timeToAccept.reduce(
      (sum: number, row: { count: number }) => sum + row.count,
      0,
    ),
  ).toBeGreaterThan(0);

  const res = await call('GET', '/oversight', { cookie: await sessionOf(mine.gc) });
  expect(res.status).toBe(200);
  expect(res.body.counts).toMatchObject({
    waitingTriage: 0,
    open: 0,
    closedCompleted: 0,
    closedWithdrawn: 0,
  });
  expect(res.body.workload).toEqual([]);
  expect(res.body.loggedOnBehalf).toEqual({ total: 0, fromActiveAccounts: 0 });
  expect(
    res.body.timeToAccept.every(
      (row: { count: number; medianMinutes: number | null }) =>
        row.count === 0 && row.medianMinutes === null,
    ),
  ).toBe(true);
}

/** A new unread `assigned` notification for this person about their tenant's request; its ID. */
async function notificationOf(side: Side, userId: string): Promise<string> {
  const row = await t.deps.db
    .insertInto('notifications')
    .values({
      tenant_id: side.tenantId,
      user_id: userId,
      kind: 'assigned',
      request_id: side.requestId,
      created_at: t.deps.now(),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

beforeAll(async () => {
  app = buildApp(t.deps);
  await app.listen({ host: '127.0.0.1', port: 0 });
  base = `http://localhost:${(app.server.address() as AddressInfo).port}`;
  a = await side('a');
  b = await side('b');
});
afterAll(() => app.close());

describe('NFR-3: every built operation keeps tenants apart', () => {
  const operationIds = loadContract().operationIds;

  for (const operationId of operationIds.filter((id) => !NOT_BUILT.has(id))) {
    it(`${operationId} never reaches another tenant`, async () => {
      const proveIsolation = CASES[operationId];
      if (!proveIsolation) throw new Error(`${operationId} is built but has no cross-tenant case`);
      await proveIsolation();
    });
  }

  it('has cases only for built contract operations', () => {
    const stale = Object.keys(CASES).filter(
      (id) => !operationIds.includes(id) || NOT_BUILT.has(id),
    );
    expect(stale).toEqual([]);
  });
});
